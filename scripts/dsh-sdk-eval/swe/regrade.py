"""不调模型，只重判一遍已有的 run 目录。

用途：判分逻辑改了之后，把之前跑出来的 patch 重新判一次。patch、基线输出、官方
`test_patch` 都在题目录里，重判不花钱、不占端口，只有跑测试那几秒。

用法：

    python regrade.py <run 目录>
"""

from __future__ import annotations

import json
import os
import sys

import grading

HERE = os.path.dirname(os.path.abspath(__file__))
DATASET = os.path.join(HERE, "data", "verified.jsonl")


def load_rows() -> dict[str, dict]:
    with open(DATASET, encoding="utf-8") as handle:
        return {row["instance_id"]: row for row in (json.loads(line) for line in handle if line.strip())}


def main(run_dir: str) -> int:
    sys.path.insert(0, HERE)
    import harness  # noqa: PLC0415 - 这里才需要

    rows = load_rows()
    before = {}
    old_path = os.path.join(run_dir, "results.json")
    if os.path.exists(old_path):
        for item in json.load(open(old_path, encoding="utf-8"))["results"]:
            before[item["instance_id"]] = item

    regraded = []
    for name in sorted(os.listdir(run_dir)):
        root = os.path.join(run_dir, name)
        patch = os.path.join(root, "numa.patch")
        baseline_log = os.path.join(root, "baseline-output.log")
        if not (os.path.isdir(root) and os.path.exists(patch) and os.path.exists(baseline_log)):
            continue
        row = rows.get(name)
        if row is None:
            continue
        profile = harness.PROFILES.get(row["repo"])
        python = harness.shared_env_for(row["repo"])[0] if profile is not None else sys.executable
        baseline_output = open(baseline_log, encoding="utf-8").read()
        baseline_failures = grading.failing_ids(baseline_output)
        verdict = grading.evaluate(
            grade_dir=os.path.join(root, "grade"), python=python,
            test_command=harness.test_argv(row["eval_script"]),
            env=harness.test_env(os.path.join(root, "grade"), profile),
            numa_patch=patch, test_patch=os.path.join(root, "test_patch.diff"),
            fail_to_pass=row["FAIL_TO_PASS"], pass_to_pass=row["PASS_TO_PASS"],
            baseline_failures=baseline_failures,
            baseline_statuses=grading.statuses_of(baseline_output),
            log_path=os.path.join(root, "regrade-output.log"),
        )
        old = before.get(name, {})
        new_state = "unjudgeable" if verdict.get("unjudgeable") else verdict.get("verdict_kind", "unresolved")
        old_state = old.get("status", "?")
        flag = "" if old_state == new_state or not old else f"  ← 原判 {old_state}"
        reason = f"  不可信：{verdict['run_invalid_reason']}" if not verdict.get("run_trustworthy", True) else ""
        if verdict.get("unjudgeable"):
            reason = f"  数据问题：{verdict.get('error', '')[:80]}"
        print(f"{name:<26} {new_state}{flag}{reason}")
        old.update(
            {
                "status": new_state,
                "grade": verdict,
                "regraded": True,
            }
        )
        regraded.append(old)

    out = os.path.join(run_dir, "regrade.json")
    json.dump({"results": regraded}, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    resolved = sum(1 for item in regraded if item["status"] == "resolved")
    model_failed = sum(1 for item in regraded if item["status"] == "model_failed")
    unverifiable = sum(1 for item in regraded if item["status"] == "unverifiable")
    untrusted = sum(1 for item in regraded if item["status"] == "untrustworthy")
    unjudgeable = sum(1 for item in regraded if item["status"] == "unjudgeable")
    print(
        f"\n重判 {len(regraded)} 道：修对 {resolved} · 改错 {model_failed} · 宿主判不了 {unverifiable} · "
        f"跑测不可信 {untrusted} · 数据不可判 {unjudgeable}"
    )
    print(f"写到 {out}")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main(sys.argv[1]))
