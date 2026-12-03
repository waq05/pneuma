"""SWE-bench 那类评测的适配层：给它一个仓库和一段 issue，拿回一个 patch。

契约很简单——评测框架要的是「patch」，不是「agent 怎么跑的」。所以 numa 在哪个平台
上跑都行：在宿主上跑、改完仓库，这里把 `git diff` 抓出来就是 patch，评测框架再拿去
容器里应用与跑测试。这也绕开了「numa 必须在 Linux 容器里跑」这个不确定性。

用法：

    python solve_patch.py --repo /path/to/checkout --issue-file issue.txt \\
        --provider deepseek --model deepseek-chat \\
        --base-url https://api.deepseek.com --api-key-env DEEPSEEK_API_KEY \\
        --out /tmp/pred.patch

环境变量里有 `DEEPSEEK_API_KEY` 就直接用；没有会明确报错，不会静默跑一个空 patch。
"""

from __future__ import annotations

import argparse
import fnmatch
import os
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any

from numa_client import NumaClient, NumaError, NumaTimeout, numa_args

CONFIG = """default:
  provider: {provider}
  model: {model}
providers:
  {provider}:
    displayName: {provider}
    baseURL: {base_url}
    apiKeyEnv: {key_env}
    models:
      - id: {model}
        name: {model}
        contextWindow: 64000
        maxTokens: 8000
"""


# 「解题产出」与「跑测试留下的垃圾」要分开：这些模式只用来过滤**新增文件**，
# 已跟踪文件的改动一律保留——模型改错了也得如实交上去，判分才知道它改错了。
#
# 为什么要管：在 django 那边实测过一次，模型把 `apps.tests` 整个模块跑了一遍，
# 运行器在仓库根目录留下 `default_1.sqlite3`、`other_2.sqlite3` 这类空文件，
# 全被当成「agent 新建的文件」写进了 patch。评测框架拿到这种 patch 会看到
# 与题目无关的新增文件；碰上二进制或非空的，`git apply` 还可能直接失败。
ARTIFACT_FILE_PATTERNS = (
    '*.pyc', '*.pyo', '*.pyd', '*.so.*', '*.dll',
    '*.sqlite3', '*.sqlite', '*.db', '*.db3',
    '*.log', '*.tmp', '*.swp', '*.orig', '*.rej',
    '.coverage', '.coverage.*', 'coverage.xml', 'nosetests.xml',
)

ARTIFACT_DIR_NAMES = frozenset({
    '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.hypothesis',
    '.tox', '.nox', '.eggs', 'htmlcov', '.nyc_output',
    'node_modules', '.venv', 'venv', 'dist', 'build',
})


def is_artifact(path: str) -> bool:
    """判断一个**新增**路径是不是跑测试留下的垃圾。

    只看文件名与目录名，不看内容：判据要能一句话解释，错了也容易改。路径分隔符
    统一成 `/` 再判断，Windows 上 `git` 输出可能两种都有。
    """
    normalized = path.replace('\\', '/')
    parts = normalized.split('/')
    if any(part in ARTIFACT_DIR_NAMES for part in parts[:-1]):
        return True
    name = parts[-1]
    return any(fnmatch.fnmatch(name, pattern) for pattern in ARTIFACT_FILE_PATTERNS)


def git(repo: str, *args: str) -> subprocess.CompletedProcess[str]:
    """跑一条 git 命令（统一 utf-8 与超时）。"""
    return subprocess.run(
        ["git", *args],
        cwd=repo,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
        check=False,
    )


def repo_patch(repo: str, dropped: list[str] | None = None) -> str:
    """把工作区相对 HEAD 的全部改动抓成一个 patch（含新增文件，但不含跑测试的垃圾）。

    形状选「先 `add -A` 再 `diff --cached`」而不是 `diff`：`git diff` 看不到未跟踪的
    新文件，而 agent 干活最常见的产出恰恰就是新建文件。抓完把索引 `reset` 回去，工作区
    一个字节不动，调用方后续还能自己 commit。

    新增文件里会剔掉 `is_artifact` 认出来的垃圾（测试留下的 sqlite、日志、缓存目录），
    剔除清单写进 `dropped`（如果调用方给了列表）——该交的改动一个不少，多余的要说出来。
    """
    if git(repo, "rev-parse", "--git-dir").returncode != 0:
        raise SystemExit(f"{repo} 不是 git 仓库")
    if git(repo, "rev-parse", "HEAD").returncode != 0:
        raise SystemExit(f"{repo} 还没有任何提交：patch 需要一个基线 commit")
    if git(repo, "add", "-A").returncode != 0:
        raise SystemExit("git add -A 失败")
    try:
        listing = git(repo, "diff", "--cached", "--name-status")
        if listing.returncode != 0:
            raise SystemExit(f"git diff --cached --name-status 失败：{listing.stderr.strip()}")
        keep: list[str] = []
        for line in listing.stdout.splitlines():
            fields = line.split("\t")
            if len(fields) < 2:
                continue
            status_code, path = fields[0], fields[-1]
            # 只看新增（A）与复制（C）：已跟踪文件的改动一律保留。
            if status_code[:1] in ("A", "C") and is_artifact(path):
                if dropped is not None:
                    dropped.append(path)
                continue
            keep.append(path)
        if not keep:
            return ""
        diff = git(repo, "diff", "--cached", "--", *keep)
    finally:
        git(repo, "reset", "-q")
    if diff.returncode != 0:
        raise SystemExit(f"git diff --cached 失败：{diff.stderr.strip()}")
    return diff.stdout


def clean_env(home: str, dsc_home: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    """一份隔离的子进程环境：临时 HOME 三件套 + 需要透传的 key。

    numa 读写配置与凭据都看 `HOME` / `USERPROFILE` / `DSC_HOME`，三个一起给才真正隔离；
    只给一个的话另一条回退路径仍会摸到真实用户目录。
    """
    env = dict(os.environ)
    env["HOME"] = home
    env["USERPROFILE"] = home
    env["DSC_HOME"] = dsc_home
    if extra:
        env.update(extra)
    return env


def prepare_home(*, provider: str, model: str, base_url: str, key_env: str) -> tuple[str, str]:
    """建一个只给本次评测用的 numa 配置目录。返回 `(临时根, DSC_HOME)`。

    权限档写 `full-access`：官方 JS 客户端不答反向请求，而本客户端虽然会答，评测场景
    里「每道题都弹一次卡」也没有意义（容器/临时目录本来就是一次性沙箱）。要验审批链路
    本身，用 `approval-e2e.mjs` 或自己的 `on_approval`。
    """
    root = tempfile.mkdtemp(prefix="numa-solve-")
    dsc = os.path.join(root, ".dsc")
    os.makedirs(dsc, exist_ok=True)
    with open(os.path.join(dsc, "config.yaml"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(CONFIG.format(provider=provider, model=model, base_url=base_url, key_env=key_env))
    with open(os.path.join(dsc, "settings.json"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write('{"defaultPolicy":"full-access"}\n')
    return root, dsc


def solve(
    *,
    repo: str,
    issue: str,
    provider: str,
    model: str,
    base_url: str,
    key_env: str,
    repo_root: str,
    session_id: str = "eval-1",
    timeout: float = 1800.0,
    keep_home: bool = False,
    extra_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """跑一道题：投 issue、等收口、抓 patch。返回现场信息（patch 与统计）。

    `extra_env` 里的东西会盖到 numa 子进程的环境上（比如把某个 venv 放到 PATH 前面、
    把 `PYTHONPATH` 指向本题仓库）。批量跑时每个题各给一份，不要改 `os.environ`。
    """
    key = os.environ.get(key_env, "")
    if key == "":
        raise SystemExit(f"环境变量 {key_env} 是空的：没有 key 就别指望能改出 patch")
    temp_root, dsc = prepare_home(provider=provider, model=model, base_url=base_url, key_env=key_env)
    client = NumaClient(
        numa_args(repo_root),
        cwd=repo,
        env=clean_env(temp_root, dsc, {key_env: key, **(extra_env or {})}),
        request_timeout=timeout,
    )
    started = time.monotonic()
    try:
        client.start()
        handshake = client.initialize(cwd=repo, provider=provider, model=model)
        client.query(session_id, issue)
        client.wait_idle(session_id, timeout=timeout)
        dropped: list[str] = []
        patch = repo_patch(repo, dropped)
        return {
            "server_name": (handshake.get("serverInfo") or {}).get("name", ""),
            "final_response": client.final_response(),
            "patch": patch,
            "dropped_artifacts": dropped,
            "notifications": len(client.notifications()),
            "tool_calls": sum(
                1
                for item in client.notifications()
                if item.method == "session.event"
                and isinstance(item.params.get("event"), dict)
                and item.params["event"].get("entryKind") == "tool"
            ),
            "elapsed_seconds": round(time.monotonic() - started, 1),
            "exit_code": client.close(),
        }
    finally:
        if client.exit_code is None:
            client.close()
        if not keep_home:
            shutil.rmtree(temp_root, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="用 numa 解一道题，产出 patch")
    parser.add_argument("--repo", required=True, help="题目仓库（已 checkout 到基线，有至少一次提交）")
    parser.add_argument("--issue", default="", help="题目正文（与 --issue-file 二选一）")
    parser.add_argument("--issue-file", default="", help="从文件读题目正文")
    parser.add_argument("--provider", default="deepseek", help="numa 配置里的端点名")
    parser.add_argument("--model", default="deepseek-chat", help="端点下的模型名")
    parser.add_argument("--base-url", default="https://api.deepseek.com", help="OpenAI 兼容端点")
    parser.add_argument("--api-key-env", default="DEEPSEEK_API_KEY", help="放 key 的环境变量名")
    parser.add_argument("--session-id", default="eval-1", help="会话 id（一进程一会话）")
    parser.add_argument("--timeout", type=float, default=1800.0, help="单条请求与整题的超时秒数")
    parser.add_argument("--out", default="", help="patch 写到这个文件；缺省写 stdout")
    parser.add_argument("--repo-root", default="", help="numa 仓库根；缺省由本文件位置推")
    parser.add_argument("--keep-home", action="store_true", help="保留临时配置目录（排障用）")
    args = parser.parse_args(argv)

    issue = args.issue
    if args.issue_file:
        with open(args.issue_file, encoding="utf-8") as handle:
            issue = handle.read()
    if issue.strip() == "":
        parser.error("题目是空的：给 --issue 或 --issue-file")

    repo_root = args.repo_root or os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
    try:
        outcome = solve(
            repo=os.path.abspath(args.repo),
            issue=issue,
            provider=args.provider,
            model=args.model,
            base_url=args.base_url,
            key_env=args.api_key_env,
            repo_root=repo_root,
            session_id=args.session_id,
            timeout=args.timeout,
            keep_home=args.keep_home,
        )
    except NumaError as error:
        print(f"numa 回了错误：{error}", file=sys.stderr)
        return 1
    except NumaTimeout as error:
        print(f"超时：{error}", file=sys.stderr)
        return 1

    print(
        f"[solve] {outcome['server_name']} · {outcome['elapsed_seconds']}s · "
        f"{outcome['notifications']} 条通知 · {outcome['tool_calls']} 次工具调用 · 退出码 {outcome['exit_code']}",
        file=sys.stderr,
    )
    if outcome["dropped_artifacts"]:
        print(
            f"[solve] 剔掉 {len(outcome['dropped_artifacts'])} 个跑测试留下的文件（不算解题产出）："
            + ", ".join(outcome["dropped_artifacts"][:6])
            + ("…" if len(outcome["dropped_artifacts"]) > 6 else ""),
            file=sys.stderr,
        )
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(outcome["patch"])
        print(f"[solve] patch 写到 {args.out}（{len(outcome['patch'])} 字节）", file=sys.stderr)
    else:
        sys.stdout.write(outcome["patch"])
    return 0


if __name__ == "__main__":
    # Windows 控制台默认 cp936，中文提示会乱码；统一成 UTF-8。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
        except Exception:
            pass
    raise SystemExit(main())

