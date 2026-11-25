"""对照实验：证明判分不是「来者不拒」。

两道对照，都跑在同一道题上（django__django-15731，已确认真题有效）：
1. 官方 gold patch → 必须 RESOLVED。它判不过，说明我们这关设错了，不是模型的问题。
2. 无关改动（往一个不相干的文件里加一行注释）→ 必须 NOT RESOLVED。它判过了，
   说明判分在盖章。

用法：
    python control.py <题目目录>
"""

from __future__ import annotations

import json
import os
import subprocess
import sys

import grading

HERE = os.path.dirname(os.path.abspath(__file__))
DATASET = os.path.join(HERE, "data", "verified.jsonl")


def load_row(instance_id: str) -> dict:
    with open(DATASET, encoding="utf-8") as handle:
        for line in handle:
            row = json.loads(line)
            if row["instance_id"] == instance_id:
                return row
    raise SystemExit(f"数据集里没有 {instance_id}")


def main(instance_dir: str) -> int:
    instance_id = os.path.basename(os.path.normpath(instance_dir))
    row = load_row(instance_id)
    grade = os.path.join(instance_dir, "grade")
    # 测试命令直接从 harness 里取，避免这里再写一遍翻译逻辑。
    sys.path.insert(0, HERE)
    import harness  # noqa: PLC0415 - 这里才需要

    argv = harness.test_argv(row["eval_script"])
    profile = harness.PROFILES.get(row["repo"])
    # 解释器必须跟 harness 用同一个：用 sys.executable 会拿到跑本脚本的那个 Python，
    # 多半没装 asgiref 之类的运行依赖，测试在 import 阶段就崩，对照组会全是假结果。
    python = harness.shared_env_for(row["repo"])[0] if profile is not None else sys.executable
    env = harness.test_env(grade, profile)
    test_patch = os.path.join(instance_dir, "test_patch.diff")
    baseline_failures = grading.failing_ids(
        open(os.path.join(instance_dir, "baseline-output.log"), encoding="utf-8").read()
    )

    work = os.path.join(instance_dir, "work")
    failures = 0

    # 对照 1：官方补丁。
    gold = os.path.join(instance_dir, "gold.patch")
    open(gold, "w", encoding="utf-8", newline="\n").write(row["patch"])
    gold_verdict = grading.evaluate(
        grade_dir=grade, python=python, test_command=argv, env=env,
        numa_patch=gold, test_patch=test_patch,
        fail_to_pass=row["FAIL_TO_PASS"], pass_to_pass=row["PASS_TO_PASS"],
        baseline_failures=baseline_failures,
        log_path=os.path.join(instance_dir, "control-gold.log"),
    )
    print(f"[对照1] 官方补丁 → {'RESOLVED' if gold_verdict['resolved'] else 'NOT RESOLVED'}"
          f"（目标没过 {gold_verdict.get('fail_to_pass_not_ok')}）")
    if not gold_verdict["resolved"]:
        failures += 1
        print("  这条不过，说明判分这关设错了：官方修复都过不了")

    # 对照 2：无关改动。往 django/apps/registry.py 的模块顶层加一行注释——文件对，
    # 位置不对，行为一点没变。要求它判挂。
    #
    # 先把工作区还原：模型刚才在这里改过，不还原的话 `git diff HEAD` 会把它的真修复
    # 一起带进这个「无关改动」里，对照就变成了「模型补丁 + 一行注释」。
    subprocess.run(["git", "checkout", "--", "."], cwd=work, check=False)
    subprocess.run(["git", "clean", "-qfd"], cwd=work, check=False)
    if subprocess.run(["git", "status", "--porcelain"], cwd=work, capture_output=True,
                      text=True).stdout.strip() != "":
        raise SystemExit("工作区没还原干净，对照 2 会失去意义")
    with open(os.path.join(work, "django", "apps", "registry.py"), encoding="utf-8") as handle:
        original = handle.read()
    with open(os.path.join(work, "django", "apps", "registry.py"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write(original.rstrip("\n") + "\n# 无关改动：这一行什么都不做。\n")
    bogus = os.path.join(instance_dir, "bogus.patch")
    diff = subprocess.run(
        ["git", "diff", "HEAD"], cwd=work, capture_output=True, text=True,
        encoding="utf-8", errors="replace", check=False,
    )
    open(bogus, "w", encoding="utf-8", newline="\n").write(diff.stdout)
    subprocess.run(["git", "checkout", "--", "."], cwd=work, check=False)
    bogus_verdict = grading.evaluate(
        grade_dir=grade, python=python, test_command=argv, env=env,
        numa_patch=bogus, test_patch=test_patch,
        fail_to_pass=row["FAIL_TO_PASS"], pass_to_pass=row["PASS_TO_PASS"],
        baseline_failures=baseline_failures,
        log_path=os.path.join(instance_dir, "control-bogus.log"),
    )
    print(f"[对照2] 无关改动 → {'RESOLVED' if bogus_verdict['resolved'] else 'NOT RESOLVED'}"
          f"（目标没过 {bogus_verdict.get('fail_to_pass_not_ok')}）")
    if bogus_verdict["resolved"]:
        failures += 1
        print("  这个都判过，说明判分在盖章")

    print(f"对照结果：{'两个都对' if failures == 0 else f'{failures} 个不对'}")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main(sys.argv[1]))
