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
UNITTEST_FAILURE = re.compile(r"^(?:FAIL|ERROR): (?P<name>\S+) \((?P<path>[^)]+)\)\s*$", re.MULTILINE)
PYTEST_FAILURE = re.compile(r"^(?:FAILED|ERROR) (?P<path>[^\s:]+::[^\s]+?)(?:\s+-\s+.*)?$", re.MULTILINE)
RAN = re.compile(r"^Ran (\d+) tests?", re.MULTILINE)
PYTEST_PASSED = re.compile(r"(\d+) passed")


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


def summary_of(output: str) -> dict[str, Any]:
    """取测试规模的粗略汇总，只用来判断「到底跑起来没有」。"""
    ran = RAN.search(output)
    passed = PYTEST_PASSED.search(output)
    return {
        "ran": int(ran.group(1)) if ran is not None else -1,
        "pytest_passed": int(passed.group(1)) if passed is not None else -1,
        "failures": len(failing_ids(output)),
        "skipped": len(re.findall(r"\bskipped\b", output)),
    }


def run_tests(*, repo: str, python: str, argv: list[str], env: dict[str, str] | None, log_path: str = "") -> dict[str, Any]:
    """跑一遍测试，返回退出码、失败集合与汇总，并（可选）落日志。"""
    merged = dict(os.environ)
    merged.update(env or {})
    done = subprocess.run(
        [python, *argv], cwd=repo, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=3600, check=False, env=merged,
    )
    output = done.stdout + done.stderr
    if log_path:
        with open(log_path, "w", encoding="utf-8") as handle:
            handle.write(f"$ {' '.join([python, *argv])}\nexit={done.returncode}\n\n{output}")
    return {
        "exit_code": done.returncode,
        "failures": failing_ids(output),
        "summary": summary_of(output),
    }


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
    log_path: str = "",
) -> dict[str, Any]:
    """判一道题。`baseline_failures` 是基线那一跑里本来就在挂的用例，用来剔平台噪声。"""
    official_tests = patch_paths(open(test_patch, encoding="utf-8").read())
    model_touched = patch_paths(open(numa_patch, encoding="utf-8").read())
    outcome: dict[str, Any] = {
        "steps": {},
        "official_test_files": official_tests,
        "model_edited_official_tests": sorted(set(model_touched) & set(official_tests)),
        "resolved": False,
    }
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
    f2p = {canonical_id(entry) for entry in fail_to_pass}
    p2p = {canonical_id(entry) for entry in pass_to_pass}
    outcome.update(
        {
            "steps": {**outcome["steps"], "run_tests": run["exit_code"]},
            "summary": run["summary"],
            "fail_to_pass_total": len(f2p),
            "fail_to_pass_still_failing": sorted(f2p & failures),
            "pass_to_pass_total": len(p2p),
            "pass_to_pass_regressed": sorted(p2p & failures),
            "platform_noise_at_baseline": sorted(baseline_failures - f2p - p2p),
            "unexpected_failures": sorted(failures - f2p - p2p - baseline_failures),
        }
    )
    outcome["resolved"] = not outcome["fail_to_pass_still_failing"] and not outcome["pass_to_pass_regressed"]
    reset(grade_dir)
    outcome["clean_after"] = git(grade_dir, "status", "--porcelain").stdout.strip() == ""
    return outcome

