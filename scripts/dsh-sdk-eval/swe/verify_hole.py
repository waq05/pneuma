"""复现「目标用例根本没执行却判过」这个洞，确认现在堵上了。

场景（验证子代理报的 C4）：给目标测试类加一个抛异常的 setUpClass。此时目标用例一条都没
执行，测试进程照样以 `FAILED (errors=2)` 收尾。

- 老判据：失败集合里没有目标用例 → 判「修好了」（假通过）。
- 新判据：没观察到目标用例 ok → 判挂。

用法：python verify_hole.py <题目目录>
"""

from __future__ import annotations

import json
import os
import subprocess
import sys

import grading

HERE = os.path.dirname(os.path.abspath(__file__))
TARGET_FILE = "tests/template_tests/filter_tests/test_floatformat.py"
TARGET_CLASS = "class FunctionTests(SimpleTestCase):"


def main(instance_dir: str) -> int:
    sys.path.insert(0, HERE)
    import harness  # noqa: PLC0415 - 这里才需要

    instance_id = os.path.basename(os.path.normpath(instance_dir))
    rows = {json.loads(line)["instance_id"]: json.loads(line)
            for line in open(os.path.join(HERE, "data", "verified.jsonl"), encoding="utf-8")}
    row = rows[instance_id]
    grade = os.path.join(instance_dir, "grade")
    python = harness.shared_env_for(row["repo"])[0]
    profile = harness.PROFILES.get(row["repo"])
    argv = harness.test_argv(row["eval_script"])

    source = os.path.join(grade, TARGET_FILE)
    text = open(source, encoding="utf-8").read()
    if TARGET_CLASS not in text:
        raise SystemExit(f"没找到目标类，脚本要跟着题目改：{TARGET_CLASS}")
    broken = text.replace(
        TARGET_CLASS,
        TARGET_CLASS + "\n    @classmethod\n    def setUpClass(cls):\n        raise RuntimeError('故意炸掉')\n",
        1,
    )
    open(source, "w", encoding="utf-8", newline="\n").write(broken)
    woven = subprocess.run(["git", "diff", "HEAD"], cwd=grade, capture_output=True, text=True,
                           encoding="utf-8", errors="replace", check=False)
    patch = os.path.join(instance_dir, "setUpClass-broken.patch")
    open(patch, "w", encoding="utf-8", newline="\n").write(woven.stdout)
    subprocess.run(["git", "checkout", "--", "."], cwd=grade, check=False)

    baseline_log = os.path.join(instance_dir, "baseline-output.log")
    baseline_failures = grading.failing_ids(open(baseline_log, encoding="utf-8").read())
    verdict = grading.evaluate(
        grade_dir=grade, python=python, test_command=argv,
        env=harness.test_env(grade, profile),
        numa_patch=patch, test_patch=os.path.join(instance_dir, "test_patch.diff"),
        fail_to_pass=row["FAIL_TO_PASS"], pass_to_pass=row["PASS_TO_PASS"],
        baseline_failures=baseline_failures,
        log_path=os.path.join(instance_dir, "hole-check.log"),
    )
    print(f"目标用例逐条状态：{verdict['fail_to_pass_state']}")
    print(f"跑测可信：{verdict['run_trustworthy']}（{verdict['run_invalid_reason']}）")
    print(f"目标没过：{verdict['fail_to_pass_not_ok']}")
    print(f"判决：{'RESOLVED' if verdict['resolved'] else 'NOT RESOLVED'}")
    ok = not verdict["resolved"]
    print(f"洞堵上了：{ok}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main(sys.argv[1]))
