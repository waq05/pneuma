"""在 SWE-bench 真题上批量驱动 numa，按官方口径判分。

一道题一个工作区、一个判分副本：

```
data/runs/<run-id>/<instance_id>/
    work/                 numa 在这里干活（改完抓 git diff）
    grade/                判分用的干净副本
    numa.patch            模型产出
    issue.txt             投给模型的题目正文
    baseline-output.log   基线那一跑的测试输出（证明这题真坏着）
    grade-output.log      判分那一跑的测试输出
```

环境准备为什么这么便宜：Django 的 `tests/runtests.py` 只要 `import django` 能找到源码就行，
所以用 `PYTHONPATH=<仓库>` 指回源码，再配一个所有题共用的 venv（只装
asgiref/sqlparse/tzdata 这类运行时依赖），就不必每题 `pip install -e .` 一遍。实测 30 题里
这一步从「每题重装一次」的几分钟压到几秒。

仓库没有登记 profile 时退回慢路子：每题建一个 venv 并 `pip install -e .`。

用法：

    # 先抓数据（一次性，需要 pyarrow）
    python fetch_dataset.py

    # 跑指定几道题
    python harness.py --instances django__django-17029,django__django-16485

    # 从一个仓库里随机抽 30 道题
    python harness.py --repo django/django --versions 5.0,4.2 --sample 30 --seed 20261125
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import random
import re
import shlex
import shutil
import subprocess
import sys
import time
from typing import Any

import grading

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
# 数据落在仓库外面：一道题的仓库副本六七千个文件，放仓库里会把排版闸门刷成几十万条。
DATA = os.environ.get("NUMA_SWE_DATA") or os.path.join(
    os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "numa-swe-eval"
)
DATASET = os.path.join(DATA, "verified.jsonl")
TARBALLS = os.path.join(DATA, "tarballs")
ENVS = os.path.join(DATA, "envs")
TEST_BLOCK = re.compile(r": '>>>>> Start Test Output'\n(.*?)\n: '>>>>> End Test Output'", re.S)

# 每个仓库怎么把测试环境支起来。`deps` 装进共用的 venv，`pythonpath` 追加到 PYTHONPATH。
# 只登记验证过的：没登记的仓库走「每题一个 venv + pip install -e .」的慢路子。
PROFILES: dict[str, dict[str, Any]] = {
    "django/django": {"deps": ["asgiref", "sqlparse", "tzdata"], "pythonpath": ["."]},
}

# Python 版本对不上的仓库：题目的测试代码在宿主这个 Python 上跑不起来，不是模型的问题。
# 记录下来是为了让报告能说清「为什么这批题没跑」，而不是悄悄跳过。
PYTHON_SENSITIVE = (
    (("pallets/flask",), "题目测试代码用了 ast.Str（Python 3.12 已废弃），需要题目当年的 Python"),
    (("pytest-dev/pytest",), "题目测试依赖当年的 pytest 内部接口（_pytest.monkeypatch.notset）"),
)


def log(message: str) -> None:
    print(message, flush=True)


def load_dataset(path: str) -> list[dict[str, Any]]:
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def as_list(value: object) -> list[str]:
    return value if isinstance(value, list) else json.loads(str(value))


def select(
    rows: list[dict[str, Any]],
    *,
    instances: list[str],
    repo: str,
    versions: list[str],
    sample: int,
    seed: int,
) -> list[dict[str, Any]]:
    if instances:
        wanted = {name.strip() for name in instances if name.strip()}
        picked = [row for row in rows if row["instance_id"] in wanted]
        missing = wanted - {row["instance_id"] for row in picked}
        if missing:
            raise SystemExit(f"数据集里没有这些题：{sorted(missing)}")
        return picked
    pool = [row for row in rows if not repo or row["repo"] == repo]
    if versions:
        pool = [row for row in pool if row.get("version") in versions]
    if not pool:
        raise SystemExit("筛选之后一道题都没有")
    if sample and sample < len(pool):
        pool = random.Random(seed).sample(pool, sample)
    return sorted(pool, key=lambda row: row["instance_id"])


def test_argv(eval_script: str) -> list[str]:
    """从官方 eval_script 里取出真实测试命令，翻译成能在 Windows 上直接跑的 argv。"""
    match = TEST_BLOCK.search(eval_script)
    if match is None:
        raise SystemExit("eval_script 里找不到测试命令块")
    argv = shlex.split(match.group(1).strip())
    # 官方镜像里 `./tests/runtests.py` 靠 shebang 执行，Windows 上没有 shebang 这回事。
    if argv and argv[0].startswith("./"):
        argv[0] = argv[0][2:]
    if argv and argv[0] in ("python", "python3"):
        argv = argv[1:]
    # `pytest ...` 要写成 `python -m pytest ...`：直接调 `pytest` 在 Windows 上找不到。
    if argv and argv[0] == "pytest":
        argv = ["-m", "pytest", *argv[1:]]
    return argv


def tarball_ok(path: str) -> bool:
    """tarball 是不是完整可用。

    只看文件大小不够：网络好的时候 curl 也会把传输截断在 9.5MB（整个 10MB），文件大小
    看着正常、`tar -x` 只报几个无关文件失败，实际后半截根本没下下来——四个测试文件全缺，
    判分就开始胡说。所以这里让 tar 把条目清单走一遍，退出码非 0 就当坏的。
    """
    if not os.path.exists(path) or os.path.getsize(path) < 1024:
        return False
    listed = subprocess.run(
        ["tar", "-tzf", path], capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=600, check=False,
    )
    return listed.returncode == 0 and bool(listed.stdout.strip())


def ensure_tarball(repo: str, sha: str) -> str:
    os.makedirs(TARBALLS, exist_ok=True)
    dest = os.path.join(TARBALLS, f"{repo.replace('/', '__')}-{sha[:12]}.tar.gz")
    if tarball_ok(dest):
        return dest
    if os.path.exists(dest):
        log(f"    缓存的 tarball 坏了（{os.path.getsize(dest)} 字节），删掉重下")
        os.remove(dest)
    url = f"https://codeload.github.com/{repo}/tar.gz/{sha}"
    # git 协议在这台机器上会被重置（`RPC failed ... Connection was reset`），codeload 走得通。
    done = subprocess.run(
        ["curl.exe", "-sSL", "--fail", "--retry", "5", "--retry-all-errors", "-o", dest, url],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800, check=False,
    )
    if done.returncode != 0 or not tarball_ok(dest):
        size = os.path.getsize(dest) if os.path.exists(dest) else 0
        raise SystemExit(
            f"下载 {url} 不完整（curl exit {done.returncode}，{size} 字节）：{(done.stderr or '').strip()[:300]}"
        )
    return dest


def ensure_repo(dest: str, repo: str, sha: str) -> None:
    """按 commit 的 tarball 建一个基线仓库。

    没有真实历史，但判分只看内容：patch 是内容对内容的，`git apply` 不看 commit 号。
    """
    if os.path.isdir(os.path.join(dest, ".git")):
        return
    tarball = ensure_tarball(repo, sha)
    if os.path.isdir(dest):
        shutil.rmtree(dest)
    os.makedirs(dest, exist_ok=True)
    extracted = subprocess.run(
        ["tar", "-xzf", tarball, "-C", dest, "--strip-components=1"],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800, check=False,
    )
    count = sum(len(files) for _, _, files in os.walk(dest))
    # 完整性按 tarball 自己的条目数核对，别用固定阈值：flask 整个仓库才 251 个文件。
    listing = subprocess.run(
        ["tar", "-tzf", tarball], capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=600, check=False,
    )
    named = sum(1 for line in listing.stdout.splitlines() if line.strip() and not line.endswith("/"))
    if count == 0 or count < named - 20:
        raise SystemExit(f"抽出 {count} 个文件，tarball 里有 {named} 个，仓库不完整")
    for args in (
        ("init", "-q"),
        ("config", "user.name", "numa-swe-eval"),
        ("config", "user.email", "eval@example.invalid"),
        ("config", "core.autocrlf", "false"),
        ("add", "-A"),
        ("commit", "-q", "-m", f"base {sha}"),
    ):
        subprocess.run(["git", "-C", dest, *args], check=True, capture_output=True)


def shared_env_for(repo: str) -> tuple[str, dict[str, str]] | None:
    """共用 venv：按 profile 装一次依赖，之后所有同仓库的题复用。"""
    profile = PROFILES.get(repo)
    if profile is None:
        return None
    venv = os.path.join(ENVS, repo.replace("/", "__"))
    python = os.path.join(venv, "Scripts", "python.exe")
    marker = os.path.join(venv, ".deps-installed")
    if not os.path.exists(marker):
        os.makedirs(venv, exist_ok=True)
        subprocess.run([sys.executable, "-m", "venv", venv], check=True)
        done = subprocess.run(
            [python, "-m", "pip", "install", "-q", "--disable-pip-version-check", *profile["deps"]],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800, check=False,
        )
        if done.returncode != 0:
            raise SystemExit(f"装共用依赖失败：{(done.stderr or done.stdout)[-500:]}")
        open(marker, "w", encoding="utf-8").write("ok\n")
    return python, profile


def per_instance_env(venv: str, repo_dir: str) -> str:
    """没登记 profile 时的慢路子：给这个仓库单独建一个 venv 并装进去。

    venv 放在 `data/envs/` 下，**不能放仓库里**：判分前后会 `git clean -fd`，仓库里
    未跟踪的 venv 会被顺手删掉。
    """
    python = os.path.join(venv, "Scripts", "python.exe")
    marker = os.path.join(venv, ".installed")
    if os.path.exists(marker):
        return python
    os.makedirs(venv, exist_ok=True)
    subprocess.run([sys.executable, "-m", "venv", venv], check=True)
    done = subprocess.run(
        [python, "-m", "pip", "install", "-q", "--disable-pip-version-check", "-e", repo_dir],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800, check=False,
    )
    if done.returncode != 0:
        raise SystemExit(f"pip install -e 失败：{(done.stderr or done.stdout)[-500:]}")
    subprocess.run([python, "-m", "pip", "install", "-q", "pytest"], check=False, timeout=1800)
    open(marker, "w", encoding="utf-8").write("ok\n")
    return python


def test_env(repo_dir: str, profile: dict[str, Any] | None) -> dict[str, str]:
    """跑测试与跑 numa 共用的环境：PATH 前面加 venv，PYTHONPATH 指回源码。"""
    paths = [os.path.join(repo_dir, rel) for rel in (profile or {}).get("pythonpath", ["."])]
    env = {"PYTHONPATH": os.pathsep.join(paths)}
    return env


def run_instance(
    row: dict[str, Any],
    run_dir: str,
    *,
    timeout: float,
    skip_python_sensitive: bool,
    model_cfg: dict[str, str],
) -> dict[str, Any]:
    instance_id = row["instance_id"]
    repo = row["repo"]
    root = os.path.join(run_dir, instance_id)
    work = os.path.join(root, "work")
    grade = os.path.join(root, "grade")
    os.makedirs(root, exist_ok=True)
    started = time.monotonic()
    result: dict[str, Any] = {"instance_id": instance_id, "repo": repo, "version": row.get("version", "")}
    log(f"\n=== {instance_id}  {repo} v{row.get('version', '?')}  base={row['base_commit'][:12]}")

    if skip_python_sensitive:
        for prefixes, reason in PYTHON_SENSITIVE:
            if any(repo.startswith(prefix) for prefix in prefixes):
                result.update({"status": "skipped", "reason": f"宿主 Python 不兼容：{reason}"})
                log(f"    跳过：{reason}")
                return result

    profile = PROFILES.get(repo)
    if profile is not None:
        python, _ = shared_env_for(repo)  # type: ignore[misc]
    else:
        python = ""

    try:
        ensure_repo(work, repo, row["base_commit"])
        ensure_repo(grade, repo, row["base_commit"])
        if profile is None:
            # venv 建在 data/envs 下，不能建在仓库里：`grading.reset()` 会 `git clean -fd`，
            # 把仓库里未跟踪的 venv 一起删掉，紧接着就 FileNotFoundError。
            python = per_instance_env(os.path.join(ENVS, f"{repo.replace('/', '__')}-{row['base_commit'][:12]}-work"), work)
            python_grade = per_instance_env(os.path.join(ENVS, f"{repo.replace('/', '__')}-{row['base_commit'][:12]}-grade"), grade)
        else:
            python_grade = python
        argv = test_argv(row["eval_script"])
    except SystemExit as error:
        result.update({"status": "error", "reason": str(error)})
        log(f"    准备失败：{error}")
        return result

    env = test_env(work, profile)
    test_patch = os.path.join(root, "test_patch.diff")
    open(test_patch, "w", encoding="utf-8", newline="\n").write(row["test_patch"])

    # 数据先过关：目标用例必须是可识别的用例 id。数据集里确实有把 docstring 当 id 的题，
    # 那种题任何改动都会「通过」，不能判，直接跳过并说明是数据问题。
    f2p_list = as_list(row["FAIL_TO_PASS"])
    p2p_list = as_list(row["PASS_TO_PASS"])
    bad_f2p = [entry for entry in f2p_list if not grading.is_judgeable(entry)]
    if bad_f2p:
        result.update({"status": "skipped", "reason": f"FAIL_TO_PASS 里这些不是可识别的 id {bad_f2p[:2]}（数据问题，不是模型问题）"})
        log(f"    跳过：目标用例 id 无法识别（{bad_f2p[0]!r}）")
        return result

    # 基线自检：不打模型补丁时必须挂，而且得是「跑起来了、只是目标用例坏着」。
    # 全部报错说明环境不对，这时候判下去只会把环境问题算到模型头上。
    grading.reset(grade)
    apply_test = grading.git(grade, "apply", test_patch)
    if apply_test.returncode != 0:
        reason = "基线应用 test_patch 失败：" + apply_test.stderr.strip()[:200]
        result.update({"status": "error", "reason": reason})
        log(f"    {reason}")
        return result
    baseline = grading.run_tests(
        repo=grade, python=python_grade, argv=argv,
        env=test_env(grade, profile), log_path=os.path.join(root, "baseline-output.log"),
    )
    grading.reset(grade)
    baseline_invalid = grading.run_validity(baseline)
    if baseline_invalid:
        result.update({"status": "skipped", "reason": f"基线这一跑不可信：{baseline_invalid}"})
        log(f"    跳过：{baseline_invalid}")
        return result
    targets = [grading.canonical_id(entry) for entry in f2p_list]
    observed = [entry for entry in targets if baseline["statuses"].get(entry) in ("fail", "error")]
    if len(observed) != len(targets):
        # 目标用例必须**每一个**都在基线里观察到失败。被 skip 的（宿主缺依赖，例如 Jinja2）
        # 连跑都没跑，后面「修好了」就无从谈起——这种题目在宿主上判不了，如实跳过。
        detail = [f"{entry.rsplit('.', 1)[-1]}={baseline['statuses'].get(entry, '未出现')}" for entry in targets]
        result.update(
            {
                "status": "skipped",
                "reason": f"基线里目标用例没有全部观察到失败（{', '.join(detail[:3])}）：宿主环境跑不全这道题",
            }
        )
        log(f"    跳过：目标用例在基线里没全挂（{', '.join(detail[:3])}）")
        return result
    log(f"    基线：{len(baseline['failures'])} 个用例挂着（{len(observed)} 个目标用例全在其中），这道题有效")

    issue = row["problem_statement"] + (
        "\n\n---\n运行环境（评测框架已准备好，不需要你自己搭）：\n"
        f"- 当前工作目录就是 {repo} 的源码仓库，基线是一个干净的提交。\n"
        f"- 跑测试就用 `python`（已在 PATH 上，依赖已装好）；官方命令是 `{' '.join(argv)}`。\n"
        "- 改完不用提交，工作区保持改动即可。\n"
    )
    issue_path = os.path.join(root, "issue.txt")
    open(issue_path, "w", encoding="utf-8", newline="\n").write(issue)

    numa_env = dict(env)
    numa_env["PATH"] = os.path.join(os.path.dirname(python), "") + os.pathsep + os.environ.get("PATH", "")
    sys.path.insert(0, os.path.join(REPO_ROOT, "scripts", "dsh-sdk-eval", "python"))
    from solve_patch import NumaError, NumaTimeout, solve  # noqa: E402 - 路径要先准备好

    try:
        outcome = solve(
            repo=work, issue=issue,
            provider=model_cfg["provider"], model=model_cfg["model"],
            base_url=model_cfg["base_url"], key_env=model_cfg["key_env"],
            repo_root=REPO_ROOT, session_id="eval-1", timeout=timeout,
            extra_env=numa_env,
        )
    except (NumaError, NumaTimeout, SystemExit) as error:
        result.update({"status": "error", "reason": f"numa 跑不动：{error}"})
        log(f"    numa 跑不动：{error}")
        return result

    numa_patch = os.path.join(root, "numa.patch")
    open(numa_patch, "w", encoding="utf-8", newline="\n").write(outcome["patch"])
    log(f"    模型：{outcome['elapsed_seconds']}s · {outcome['tool_calls']} 次工具调用 · "
        f"patch {len(outcome['patch'])} 字节 · 剔掉 {len(outcome['dropped_artifacts'])} 个测试垃圾")
    if outcome["patch"].strip() == "":
        # 空 patch 说明模型这一轮根本没动手，通常不是「它答错了」，而是端点那边出了问题
        # （实测撞过：DeepSeek 余额用尽返回 402，numa 收到的是一段错误、没有正文，
        # 表现就是 5 秒结束、0 次工具调用）。单独归一类，别混进「修错了」里。
        reason = ("模型没有产出任何改动；最后一句话：" + (outcome["final_response"][:200] or "（空）"))
        result.update(
            {
                "status": "empty_patch",
                "reason": reason,
                "elapsed_seconds": outcome["elapsed_seconds"],
                "tool_calls": outcome["tool_calls"],
                "patch_bytes": 0,
                "final_response": outcome["final_response"][:2000],
                "notifications": outcome["notifications"],
                "wall_seconds": round(time.monotonic() - started, 1),
            }
        )
        log(f"    空 patch，不判分：{reason}")
        return result

    verdict = grading.evaluate(
        grade_dir=grade, python=python_grade, test_command=argv, env=test_env(grade, profile),
        numa_patch=numa_patch, test_patch=test_patch,
        fail_to_pass=as_list(row["FAIL_TO_PASS"]), pass_to_pass=as_list(row["PASS_TO_PASS"]),
        baseline_failures=baseline["failures"], baseline_statuses=baseline["statuses"],
        log_path=os.path.join(root, "grade-output.log"),
    )
    result.update(
        {
            "status": "resolved" if verdict["resolved"] else "unresolved",
            "elapsed_seconds": outcome["elapsed_seconds"],
            "tool_calls": outcome["tool_calls"],
            "patch_bytes": len(outcome["patch"]),
            "empty_patch": outcome["patch"].strip() == "",
            "final_response": outcome["final_response"][:2000],
            "notifications": outcome["notifications"],
            "dropped_artifacts": outcome["dropped_artifacts"],
            "grade": verdict,
            "wall_seconds": round(time.monotonic() - started, 1),
        }
    )
    log(f"    判分：目标用例 {len(verdict['fail_to_pass_still_failing'])} 个还挂着 · "
        f"回归掉了 {len(verdict['pass_to_pass_regressed'])} 个 · "
        f"平台噪声 {len(verdict['platform_noise_at_baseline'])} 个 → "
        f"{'RESOLVED' if verdict['resolved'] else 'NOT RESOLVED'}")
    return result


def write_summary(run_dir: str, results: list[dict[str, Any]]) -> None:
    resolved = [item for item in results if item["status"] == "resolved"]
    unresolved = [item for item in results if item["status"] == "unresolved"]
    empty = [item for item in results if item["status"] == "empty_patch"]
    skipped = [item for item in results if item["status"] in ("skipped", "error")]
    # 空 patch 算「没修好」：模型什么也没交，不能因为它什么都没写就把它排除在分母外。
    graded = len(resolved) + len(unresolved) + len(empty)
    lines = [
        "# SWE-bench 批量评测记录",
        "",
        f"- 跑的时间：{time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 目录：`{run_dir}`",
        f"- 判上分的题：{graded}（修对 {len(resolved)} / 修错 {len(unresolved)} / 空 patch {len(empty)}）",
        f"- 没判上分的题：{len(skipped)}（环境不支持或准备失败）",
        f"- 通过率（以判上分的题计）：{len(resolved) / graded * 100:.1f}%" if graded else "- 通过率：无",
        "",
        "| 题号 | 版本 | 状态 | 模型耗时 | 工具调用 | patch | 目标没过 | 回归掉了 |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for item in results:
        grade = item.get("grade") or {}
        lines.append(
            f"| `{item['instance_id']}` | {item.get('version', '')} | {item['status']} | "
            f"{item.get('elapsed_seconds', '')}s | {item.get('tool_calls', '')} | "
            f"{item.get('patch_bytes', '')}B | "
            f"{len(grade.get('fail_to_pass_not_ok', []))} | "
            f"{len(grade.get('pass_to_pass_not_ok', []))} |"
        )
    if skipped:
        lines += ["", "## 没判上分的题", ""]
        for item in skipped:
            lines.append(f"- `{item['instance_id']}`：{item.get('reason', '')}")
    open(os.path.join(run_dir, "summary.md"), "w", encoding="utf-8", newline="\n").write("\n".join(lines) + "\n")
    print("\n".join(lines[:8]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="在 SWE-bench 真题上批量跑 numa")
    parser.add_argument("--dataset", default=DATASET)
    parser.add_argument("--instances", default="", help="逗号分隔的题号")
    parser.add_argument("--repo", default="", help="只在某个仓库里选（如 django/django）")
    parser.add_argument("--versions", default="", help="逗号分隔的版本（如 5.0,4.2）")
    parser.add_argument("--sample", type=int, default=0, help="随机抽多少道")
    parser.add_argument("--seed", type=int, default=20261125, help="抽样种子，保证可复现")
    parser.add_argument("--jobs", type=int, default=1, help="并行跑几道（默认 1，串行）")
    parser.add_argument("--timeout", type=float, default=1800.0, help="单题超时秒数")
    parser.add_argument("--run-dir", default="", help="结果目录，缺省 data/runs/<时间戳>")
    parser.add_argument("--skip-python-sensitive", action="store_true", default=True,
                        help="跳过已知与宿主 Python 不兼容的仓库（默认跳过）")
    # 端点与模型必须能换：实测 DeepSeek 官方账户余额用尽会返回 402，numa 收到一段错误、
    # 没有正文，表现是 5 秒结束、0 次工具调用。换端点不用改代码。
    parser.add_argument("--provider", default="deepseek", help="numa 配置里的端点名")
    parser.add_argument("--model", default="deepseek-chat", help="端点下的模型名")
    parser.add_argument("--base-url", default="https://api.deepseek.com", help="OpenAI 兼容端点")
    parser.add_argument("--api-key-env", default="DEEPSEEK_API_KEY", help="放 key 的环境变量名")
    args = parser.parse_args(argv)
    model_cfg = {
        "provider": args.provider,
        "model": args.model,
        "base_url": args.base_url,
        "key_env": args.api_key_env,
    }

    if not os.path.exists(args.dataset):
        raise SystemExit(f"找不到数据集 {args.dataset}：先跑 python fetch_dataset.py")
    rows = load_dataset(args.dataset)
    picked = select(
        rows,
        instances=args.instances.split(",") if args.instances else [],
        repo=args.repo,
        versions=[v.strip() for v in args.versions.split(",") if v.strip()],
        sample=args.sample,
        seed=args.seed,
    )
    run_dir = args.run_dir or os.path.join(DATA, "runs", time.strftime("%Y%m%d-%H%M%S"))
    os.makedirs(run_dir, exist_ok=True)
    log(f"共 {len(picked)} 道题 → {run_dir}")

    # 并行时先把共用 venv 建好：几个线程同时建同一个 venv 会互相踩。
    for repo in {row["repo"] for row in picked}:
        if repo in PROFILES:
            shared_env_for(repo)
            log(f"共用环境就绪：{repo}")

    results: list[dict[str, Any]] = []
    if args.jobs <= 1:
        for row in picked:
            results.append(run_instance(row, run_dir, timeout=args.timeout, skip_python_sensitive=args.skip_python_sensitive, model_cfg=model_cfg))
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
            futures = {
                pool.submit(run_instance, row, run_dir, timeout=args.timeout, skip_python_sensitive=args.skip_python_sensitive, model_cfg=model_cfg): row
                for row in picked
            }
            for future in concurrent.futures.as_completed(futures):
                results.append(future.result())
        results.sort(key=lambda item: item["instance_id"])

    payload = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "dataset": args.dataset,
        "model": f"{model_cfg['provider']}/{model_cfg['model']}",
        "seed": args.seed,
        "results": results,
    }
    json.dump(payload, open(os.path.join(run_dir, "results.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    write_summary(run_dir, results)
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())


