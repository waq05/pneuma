# 任务矩阵与完成状态

## 研究单元（12 个，全部完成）

| # | harness | 维度 | 文档 | 负责人 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | codex | 1 测试与基准 | `codex/01-test-bench.md` | codex-test | ✅ |
| 2 | codex | 2 规范/质量/CI-CD | `codex/02-quality-cicd.md` | codex-cicd | ✅ |
| 3 | codex | 3 SPEC | `codex/03-spec.md` | codex-spec | ✅ |
| 4 | codex | 4 追踪日志指标 | `codex/04-observability.md` | codex-obs | ✅ |
| 5 | ZCode | 1 测试与基准 | `zcode/01-test-bench.md` | zcode-test | ✅ |
| 6 | ZCode | 2 规范/质量/CI-CD | `zcode/02-quality-cicd.md` | zcode-cicd | ✅ |
| 7 | ZCode | 3 SPEC | `zcode/03-spec.md` | zcode-spec | ✅ |
| 8 | ZCode | 4 追踪日志指标 | `zcode/04-observability.md` | zcode-obs | ✅ |
| 9 | DSH | 1 测试与基准 | `dsh/01-test-bench.md` | dsh-test | ✅ |
| 10 | DSH | 2 规范/质量/CI-CD | `dsh/02-quality-cicd.md` | dsh-cicd | ✅ |
| 11 | DSH | 3 SPEC | `dsh/03-spec.md` | dsh-spec | ✅（结构补齐） |
| 12 | DSH | 4 追踪日志指标 | `dsh/04-observability.md` | dsh-obs | ✅ |

## 横向综合（2 个）

| 文档 | 负责人 | 状态 |
| --- | --- | --- |
| `00-对比-1-2.md`（维度 1-2 矩阵 + 24 条抽检） | matrix-eng | ✅ |
| `00-对比-3-4.md`（维度 3-4 矩阵 + AI 闭环分级） | matrix-spec-obs | ✅ |

## 验证与修正闭环

| 环节 | 代理 | 产出 | 结论 |
| --- | --- | --- | --- |
| 交叉验证 codex | codex-check | `verification/codex-check.md` | 20 抽检 17P/3F，有条件放行 |
| 交叉验证 ZCode | zcode-check | `verification/zcode-check.md` | 18 抽检 16P/2F，修 2 数字 + 5 限定 |
| 交叉验证 DSH | dsh-check | `verification/dsh-check.md` | 18 抽检 16P/1F/1 无法判定 |
| 抽检 3-4 | matrix-spec-obs | 见 `00-对比-3-4.md` §0 | 8 抽检 6P/2F |
| 修正 codex | codex-fixer | `verification/codex-fix-log.md` | 35 处 |
| 修正 ZCode | zcode-fixer | `verification/zcode-fix-log.md` | 29 处 |
| 修正 DSH | dsh-fixer | `verification/dsh-fix-log.md` | 24 处 |
| 结构修正 DSH | dsh-struct-fixer | `verification/dsh-struct-fix-log.md` | 03 补 3 节 + 02 残留 |
| 复验 codex | codex-recheck | `verification/codex-fix-recheck.md` | 10 抽检 9P/1F（542 条已改） |
| 复验 ZCode | zcode-recheck | `verification/zcode-fix-recheck.md` | 8/8 PASS，F5 已补 |
| 复验 DSH | dsh-recheck | `verification/dsh-fix-recheck.md` | 10/10 PASS，结构问题转结构代理 |
| numa 基线 | numa-baseline | `numa/00-baseline.md` | ✅ |
| numa 改进 | numa-improve | `numa/improvements.md` | 19 条 |
| numa 验证 | numa-check | `verification/numa-check.md` | 10 抽检 8P/2F，有条件交付 |
| numa 修正 | numa-fixer | `verification/numa-fix-log.md` | ✅ |

## 收尾检查（我方执行）

- 12 篇研究文档 + 2 篇对比 + 2 篇 numa + 8 份验证/修正/复验记录，全部存在。
- 12 篇研究文档均 7 个 H2；证据表数据行最少 41 行（要求 ≥15）。
- README 内 15 条相对链接全部可解析。
- 抽检总量 126 条，命中 11 处错误，全部修正并复验（明细见 `README.md` §6）。
