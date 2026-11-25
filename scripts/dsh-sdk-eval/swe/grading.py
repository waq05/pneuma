"""SWE-bench 判分：把 patch 落到干净基线、跑官方测试、按官方口径给结论。

口径（`swebench.harness.grading`）：
1. 模型的 patch 应用到干净基线；
2. 官方 `test_patch` 要用的测试文件**还原**到基线——模型自己写的测试一律不算数；
3. 应用官方 `test_patch`；
4. 跑官方测试命令；
5. `resolved` = FAIL_TO_PASS 全过 且 PASS_TO_PASS 全过。

与官方的两处差别，都因为这里在宿主 Windows 上跑、而不是在官方镜像里跑：

- **判据用「失败用例集合」而不是「用例总数」**。宿主上可能有与题目无关的用例因为平台
  差异本来就挂（缺 Git Bash、缺某个 C 扩展、路径分隔符）。拿总数卡会把这类噪声算到
  模型头上。所以先跑一遍基线记下哪些本来就挂，判分只看目标用例与回归用例有没有挂。
- **用例 id 从 `FAIL:` / `ERROR:` 行里取**。Django 运行器把 docstring 打在状态行前面，
  docstring 自己带括号，按行正则解析状态会认错行（第一版就栽在这里）。
"""

from __future__ import annotations

import os
import re
import subprocess
from typing import Any

DIFF_HEADER = re.compile(r"^\+\+\+ b/(.+)$", re.MULTILINE)
# unittest：`FAIL: test_x (mod.Cls.test_x)` / `ERROR: test_x (mod.Cls.test_x)`
# pytest  ：`FAILED tests/x.py::test_x - AssertionError` / `ERROR tests/x.py::test_x`
UNITTEST_FAILURE = re.compile(r"^(?:FAIL|ERROR): (?P<name>\S+) \((?P<path>[^)]+)\)", re.MULTILINE)
PYTEST_FAILURE = re.compile(r"^(?:FAILED|ERROR) (?P<path>[^\s:]+::[^\s]+?)(?:\s+-\s+.*)?$", re.MULTILINE)
RAN = re.compile(r"^Ran (\d+) tests?", re.MULTILINE)
PYTEST_PASSED = re.compile(r"(\d+) passed")
# unittest 的收尾：`OK` 或 `FAILED (failures=1, errors=2, skipped=3)`
UNITTEST_FAILED_SUMMARY = re.compile(r"^FAILED \(([^)]*)\)", re.MULTILINE)
UNITTEST_OK = re.compile(r"^OK(?: \(.*\))?$", re.MULTILINE)

# 逐用例状态。Django 的运行器在 verbosity 2 下有三种打印方式：
#   单行：`test_x (mod.Cls.test_x) ... ok`
#   两行：`test_x (mod.Cls.test_x)` 换行 `docstring ... ok`
#   子测试：`test_x (mod.Cls.test_x) (params=('a', 'b')) ... FAIL`——`(path)` 后面还挂一组参数
# 两行那种最麻烦：docstring 自己可能带括号，看着像用例名。所以解析要带状态：上一行是用例名
# 时，下一行末尾的状态属于它，不管这行长什么样。子测试那种则允许 `(path)` 后面跟任意内容。
STATUS_WORD = r"ok|FAIL|ERROR|skipped.*|expected failure|unexpected success"
STATUS_TAIL = re.compile(rf"\.\.\.\s+(?P<status>{STATUS_WORD})\s*$")
LINE_WITH_STATUS = re.compile(
    rf"^(?:FAIL: |ERROR: )?(?P<name>\S+) \((?P<path>[^()]+)\)(?P<rest>.*?)\.\.\.\s+(?P<status>{STATUS_WORD})\s*$"
)
LINE_NAME_ONLY = re.compile(r"^(?P<name>\S+) \((?P<path>[^()]+)\)(?:\s*\.\.\.)?\s*$")
PYTEST_STATUS = re.compile(r"^(?P<status>PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(?P<id>[^\s:]+::\S+)", re.MULTILINE)

# 合法的用例 id：`模块.类.方法` 或 `路径::用例`。用来挡「标签其实是 docstring」的数据。
# 数据集里真有这种题（F2P 只存了一句说明），它们没法判分，只能报数据问题。
VALID_ID = re.compile(r"^(?:[\w]+(?:\.[\w]+)+|[\w./-]+::[\w\[\].:=-]+)$")


def git(repo: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args], cwd=repo, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=300, check=False,
    )


def reset(repo: str) -> None:
    """把工作区还原到基线：判分前后都调，保证上一次的残留不会污染下一次。"""
    git(repo, "checkout", "--", ".")
    git(repo, "clean", "-qfd")


def patch_paths(text: str) -> list[str]:
    return DIFF_HEADER.findall(text)


def canonical_id(entry: str) -> str:
    """把用例写法统一成 `模块.类.方法`。

    数据集里两种写法都有，同一批题里混着，必须归一才能比：
    - `test_x (mod.Cls.test_x)`——括号里已经是全路径（5.0 的那些题）；
    - `test_x (mod.Cls)`——括号里只有类名（4.2 的那些题）。
    测试输出的 `FAIL:` 行给的是全路径，所以第二种要拿方法名补上。
    pytest 的 `tests/x.py::test_x` 没有括号，原样返回。
    """
    text = entry.strip()
    match = re.match(r"^(?P<name>\S+) \((?P<path>[^)]+)\)$", text)
    if match is None:
        return text
    name, path = match.group("name"), match.group("path")
    if path == name or path.endswith("." + name):
        return path
    return f"{path}.{name}"


def failing_ids(output: str) -> set[str]:
    """从测试输出里取出「挂掉的用例 id」集合。两种运行器的写法都认。"""
    found = {
        canonical_id(f"{match.group('name')} ({match.group('path')})")
        for match in UNITTEST_FAILURE.finditer(output)
    }
    found |= {match.group("path").strip() for match in PYTEST_FAILURE.finditer(output)}
    return found


def is_judgeable(entry: str) -> bool:
    """这条数据能不能拿来判分。数据集里有些题的 FAIL_TO_PASS 存的是 docstring 标签，
    压根不是用例 id——拿它判分，任何改动都会「通过」。"""
    return VALID_ID.match(canonical_id(entry)) is not None


def _normalize_status(raw: str) -> str:
    raw = raw.strip()
    if raw.startswith("ok"):
        return "ok"
    if raw.startswith("skipped"):
        return "skipped"
    if raw == "expected failure":
        return "expected_failure"
    if raw == "unexpected success":
        return "unexpected_success"
    return raw.lower()


def statuses_of(output: str) -> dict[str, str]:
    """把「每条用例最后是什么状态」解析出来。

    为什么非要这一步：判据如果只是「失败集合里没有目标用例」，那么目标用例被 skip、
    或者所在的类 setUpClass 就抛异常导致它根本没执行，都会被判成「修好了」。要判
    「修好了」，必须**观察**到它 ok。
    """
    statuses: dict[str, str] = {}
    pending: str | None = None
    for raw in output.splitlines():
        line = raw.rstrip()
        if line.startswith(("FAIL:", "ERROR:")):
            # 失败清单里的那几行不算状态行（它们没有 `... status` 尾巴），
            # 状态统一从上面的详细输出里取，避免同一用例两条记录打架。
            pending = None
            continue
        with_status = LINE_WITH_STATUS.match(line)
        if with_status is not None:
            statuses[canonical_id(f"{with_status.group('name')} ({with_status.group('path')})")] = _normalize_status(
                with_status.group("status")
            )
            pending = None
            continue
        name_only = LINE_NAME_ONLY.match(line)
        if name_only is not None:
            pending = canonical_id(f"{name_only.group('name')} ({name_only.group('path')})")
            continue
        if pending is not None:
            tail = STATUS_TAIL.search(line)
            if tail is not None:
                statuses[pending] = _normalize_status(tail.group("status"))
                pending = None
    for match in PYTEST_STATUS.finditer(output):
        statuses[match.group("id").strip()] = _normalize_status(match.group("status"))
    return statuses


def summary_of(output: str) -> dict[str, Any]:
    """取测试规模的粗略汇总，只用来判断「到底跑起来没有」。"""
    ran = RAN.search(output)
    passed = PYTEST_PASSED.search(output)
    return {
        "ran": int(ran.group(1)) if ran is not None else -1,
        "pytest_passed": int(passed.group(1)) if passed is not None else -1,
        "failures": len(failing_ids(output)),
        "skipped": len(re.findall(r"\bskipped=", output)) + len(re.findall(r"\.\.\.\s+skipped", output)),
    }


def run_tests(
    *,
    repo: str,
    python: str,
    argv: list[str],
    env: dict[str, str] | None,
    log_path: str = "",
    timeout: float = 3600.0,
) -> dict[str, Any]:
    """跑一遍测试，返回退出码、失败集合、逐用例状态与汇总，并（可选）落日志。

    超时不再往上抛：一题跑超时应该记成「这题没结果」，不能把整批带崩。
    """
    merged = dict(os.environ)
    merged.update(env or {})
    try:
        done = subprocess.run(
            [python, *argv], cwd=repo, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout, check=False, env=merged,
        )
        exit_code: int | None = done.returncode
        output = done.stdout + done.stderr
        note = ""
    except subprocess.TimeoutExpired as expired:
        def _text(value: bytes | str | None) -> str:
            if value is None:
                return ""
            return value.decode("utf-8", "replace") if isinstance(value, bytes) else value

        exit_code = None
        output = _text(expired.stdout) + _text(expired.stderr)
        note = f"测试进程超时（{timeout:.0f} 秒）被终止"
    if log_path:
        with open(log_path, "w", encoding="utf-8") as handle:
            handle.write(f"$ {' '.join([python, *argv])}\nexit={exit_code}\n{note}\n\n{output}")
    return {
        "exit_code": exit_code,
        "failures": failing_ids(output),
        "statuses": statuses_of(output),
        "summary": summary_of(output),
        "output": output,
        "note": note,
    }


def reported_failure_count(output: str) -> int:
    """运行器自己报的「挂了多少个」。

    用来跟解析出来的一一对账。对不上说明我们漏看了失败行（输出格式变了、进程崩了），
    这时候宁可判「不可信」，也不能当全绿。
    """
    failed = UNITTEST_FAILED_SUMMARY.search(output)
    if failed is not None:
        counts = re.findall(r"(?:failures|errors)=(\d+)", failed.group(1))
        return sum(int(count) for count in counts)
    if UNITTEST_OK.search(output) is not None:
        return 0
    # pytest：`===== 1 failed, 59 passed in 0.5s =====`
    for line in output.splitlines():
        if " passed" in line or " failed" in line or " error" in line:
            counts = re.findall(r"(\d+) (failed|error|errors)", line)
            if counts:
                return sum(int(count) for count, _ in counts)
    return -1


def run_validity(run: dict[str, Any]) -> str:
    """这一跑可不可信。返回空串表示可信，否则返回不可信的原因。

    为什么需要它：判据是「失败集合里有没有目标用例」，而进程在收集测试阶段就崩掉时，
    失败集合是空的——不看这一关，一次 import 错误就会被判成「全过」。
    """
    summary = run["summary"]
    if run.get("note"):
        return run["note"]
    if summary["ran"] <= 0 and summary["pytest_passed"] <= 0 and not run["statuses"]:
        return "测试没跑起来（没有任何用例被执行）"
    reported = reported_failure_count(run["output"])
    if reported < 0:
        return "测试输出里既没有收尾汇总也没有通过计数，无法确认跑完了"
    if reported > len(run["failures"]):
        return f"运行器报 {reported} 个失败，只解析出 {len(run['failures'])} 个，输出不可信"
    return ""


def evaluate(
    *,
    grade_dir: str,
    python: str,
    test_command: list[str],
    env: dict[str, str] | None,
    numa_patch: str,
    test_patch: str,
    fail_to_pass: list[str],
    pass_to_pass: list[str],
    baseline_failures: set[str],
    baseline_statuses: dict[str, str] | None = None,
    log_path: str = "",
) -> dict[str, Any]:
    """判一道题。

    `baseline_failures` / `baseline_statuses` 是基线那一跑（没打模型补丁时）记下来的现场：
    前者用来剔平台噪声，后者用来知道「哪些回归用例本来就在正常跑」——基线里就被 skip 的
    用例，宿主缺依赖，不能拿它问责模型。
    """
    baseline_statuses = baseline_statuses or {}
    official_tests = patch_paths(open(test_patch, encoding="utf-8").read())
    model_touched = patch_paths(open(numa_patch, encoding="utf-8").read())
    outcome: dict[str, Any] = {
        "steps": {},
        "official_test_files": official_tests,
        "model_edited_official_tests": sorted(set(model_touched) & set(official_tests)),
        "resolved": False,
    }
    # 数据层要先过一遍。实测这套数据里两种脏东西都有：
    # - FAIL_TO_PASS 里存 docstring 当 id（那种题任何改动都「通过」，必须拒判）；
    # - PASS_TO_PASS 里混进 GitHub 编号（如 `#15789`）。
    # 前者没法判，后者剔掉就好——不能因为一条脏回归用例废掉整道题。
    bad_f2p = [entry for entry in fail_to_pass if not is_judgeable(entry)]
    if bad_f2p:
        outcome["error"] = f"FAIL_TO_PASS 里这些不是可识别的用例 id，无法判分：{bad_f2p[:3]}"
        outcome["unjudgeable"] = True
        return outcome
    p2p_usable = [entry for entry in pass_to_pass if is_judgeable(entry)]
    p2p_dropped = [entry for entry in pass_to_pass if not is_judgeable(entry)]
    outcome["pass_to_pass_dropped"] = p2p_dropped

    reset(grade_dir)

    check = git(grade_dir, "apply", "--check", numa_patch)
    outcome["steps"]["check"] = check.returncode
    if check.returncode != 0:
        outcome["error"] = "patch 落不上基线：" + check.stderr.strip()[:400]
        reset(grade_dir)
        return outcome

    model_apply = git(grade_dir, "apply", numa_patch)
    outcome["steps"]["apply_model"] = model_apply.returncode
    if model_apply.returncode != 0:
        outcome["error"] = "应用模型 patch 失败：" + model_apply.stderr.strip()[:400]
        reset(grade_dir)
        return outcome

    for path in official_tests:
        git(grade_dir, "checkout", "HEAD", "--", path)
    test_apply = git(grade_dir, "apply", test_patch)
    outcome["steps"]["apply_test_patch"] = test_apply.returncode
    if test_apply.returncode != 0:
        outcome["error"] = "应用官方 test_patch 失败：" + test_apply.stderr.strip()[:400]
        reset(grade_dir)
        return outcome

    run = run_tests(repo=grade_dir, python=python, argv=test_command, env=env, log_path=log_path)
    failures = run["failures"]
    statuses = run["statuses"]
    f2p = {canonical_id(entry) for entry in fail_to_pass}
    p2p = {canonical_id(entry) for entry in p2p_usable}
    invalid = run_validity(run)

    # 判「修好了」要求**观察到它是 ok**，不是「失败集合里没它」：被 skip、所在类
    # setUpClass 就炸导致根本没执行，都不会出现在失败集合里。
    def _kind(status: str | None) -> str:
        if status == "ok":
            return "ok"
        if status in ("fail", "error"):
            return "failed"
        return "unverified"  # 没出现、被 skip、expected failure……

    f2p_state = {entry: _kind(statuses.get(entry)) for entry in sorted(f2p)}
    # 回归用例只核对「基线时确实 ok」的那些：基线里就被 skip 的（宿主缺依赖，比如 Jinja2）
    # 本来就没跑过，拿它问责模型是不对的，算平台噪声。
    p2p_expected = {entry for entry in p2p if baseline_statuses.get(entry) == "ok"}
    p2p_noise = p2p - p2p_expected
    p2p_state = {entry: _kind(statuses.get(entry)) for entry in sorted(p2p_expected)}

    f2p_failed = [entry for entry, kind in f2p_state.items() if kind == "failed"]
    f2p_unverified = [entry for entry, kind in f2p_state.items() if kind == "unverified"]
    p2p_failed = [entry for entry, kind in p2p_state.items() if kind == "failed"]
    p2p_unverified = [entry for entry, kind in p2p_state.items() if kind == "unverified"]

    if invalid:
        verdict_kind = "untrustworthy"
    elif f2p_failed or p2p_failed:
        verdict_kind = "model_failed"
    elif f2p_unverified or p2p_unverified:
        verdict_kind = "unverifiable"
    else:
        verdict_kind = "resolved"

    outcome.update(
        {
            "steps": {**outcome["steps"], "run_tests": run["exit_code"]},
            "summary": run["summary"],
            "run_trustworthy": invalid == "",
            "run_invalid_reason": invalid,
            "verdict_kind": verdict_kind,
            "fail_to_pass_total": len(f2p),
            "fail_to_pass_state": f2p_state,
            "fail_to_pass_failed": f2p_failed,
            "fail_to_pass_unverified": f2p_unverified,
            # 旧字段保留：早先的报告与脚本按这几个名字读，别让它们静默变 None。
            "fail_to_pass_not_ok": sorted(set(f2p_failed) | set(f2p_unverified)),
            "fail_to_pass_still_failing": sorted(f2p & failures),
            "pass_to_pass_total": len(p2p),
            "pass_to_pass_checked": sorted(p2p_expected),
            "pass_to_pass_state": p2p_state,
            "pass_to_pass_failed": p2p_failed,
            "pass_to_pass_unverified": p2p_unverified,
            "pass_to_pass_not_ok": sorted(set(p2p_failed) | set(p2p_unverified)),
            "pass_to_pass_regressed": sorted(p2p & failures),
            "pass_to_pass_skipped_as_noise": sorted(p2p_noise),
            "platform_noise_at_baseline": sorted(baseline_failures - f2p - p2p),
            "unexpected_failures": sorted(failures - f2p - p2p - baseline_failures),
        }
    )
    outcome["resolved"] = verdict_kind == "resolved"
    reset(grade_dir)
    outcome["clean_after"] = git(grade_dir, "status", "--porcelain").stdout.strip() == ""
    return outcome

