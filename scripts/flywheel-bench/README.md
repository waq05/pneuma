# flywheel-bench（验证闸的任务集与运行器）

一句话：给「改了技能 / 记忆 / 提示词之后到底变好没有」这个问题，提供一份能跑的答案。

## 为什么是独立的脚本，不是 TUI 命令

跑题要拉起一个代理进程、每题几分钟。塞进 TUI 的 `ctx.commands` 里会卡住界面，而且它天然是
夜间批处理，不是交互动作。所以这里的入口是 `node scripts/flywheel-bench/run.mjs`，
结果写成一份 JSON 给 `self-improve` 的 promote 前置读（见 `src/packages/self-improve/bench-gate.ts`）。

## 用法

```bash
# 验运行器自己：桩代理照着答案写文件，应该 4/4
node scripts/flywheel-bench/run.mjs --agent stub:apply

# 验失败路径：桩代理什么都不做，应该 0/4
node scripts/flywheel-bench/run.mjs --agent stub:nil

# 真跑模型：接你自己的代理（工作目录就是被改的仓库，任务原文在 $BENCH_TASK）
node scripts/flywheel-bench/run.mjs \
  --agent "cmd:python scripts/dsh-sdk-eval/python/solve_patch.py --issue-file %BENCH_TASK% ..." \
  --k 3 --compare baseline.json --latest ~/.dsc/flywheel/bench/latest.json
```

| 参数 | 含义 |
|---|---|
| `--agent stub:apply` / `stub:nil` / `cmd:<命令>` | 谁来干活。桩代理只用于验运行器 |
| `--k N` | 每题跑几次，取多数（默认 1） |
| `--suite <名>` | 只跑某套（任务文件的 `suite` 字段，默认 `smoke`） |
| `--only <id,id>` | 只跑点名的题 |
| `--compare <基线.json>` | 和基线比，输出逐题变化与回归 |
| `--write-baseline <文件>` | 把这次结果存成基线 |
| `--latest <文件>` | 结果写到哪（验证闸读这个）。不给时：非桩代理默认写 `$DSC_HOME/flywheel/bench/latest.json` |
| `--json` | 只打印 JSON |
| `--min <0..1>` | 总分低于它就退 1（给 CI 用），默认不判 |

## 判分只有四态

| 状态 | 谁判 | 含义 |
|---|---|---|
| `resolved` | 任务自己的 `check` | 目标达成，且原有行为没坏 |
| `model_failed` | 任务自己的 `check` | 跑了但没做对 |
| `unverifiable` | 任务自己的 `check` | 判不了（缺依赖等），**不能说人家没修好** |
| `untrustworthy` | 运行器 | 代理超时 / 崩溃 / `check` 自己抛错 |

把环境问题算成模型失败，是评测里最常见的脏数据。所以后两态与 `model_failed` 必须分开，
汇总里单独计数。

## 加一道题

在 `tasks/` 下放一个 `.mjs`，导出：

```js
export default {
  id: 'off-by-one',            // 必填，唯一
  suite: 'smoke',              // 可选，默认 smoke
  prompt: '要模型做什么',       // 写进工作目录的 TASK.md
  seed: { 'sum.mjs': '...' },  // 起始文件
  solution: { 'sum.mjs': '...' }, // 桩代理用的答案（真跑不用它）
  async check({ workdir, read, load }) {
    // read(相对路径) 读文件；load(相对路径) 动态 import 工作目录里的模块
    return { status: 'resolved', detail: '四个用例都对' }
  },
}
```

三条规矩：

1. **判行为不判写法**：`off-by-one` 判的是 `sum([1,2,3]) === 6`，不是「有没有那一行 `-1`」。
2. **同时判「没改坏」**：`add-export` 会回头验 `add` 与 `subtract` 还在——只加不坏才是重点。
3. **判分不许看模型回复**：只认磁盘上的结果。真实场景里最常见的失败就是「说做完了、其实没做」。

## 已知限制

- **真模型那一段本机没跑过**。运行器与判分用桩代理验到底（`scripts/flywheel-bench-test.mjs`
  10 条断言），但没有哪一次真调过模型——`cmd:` 代理怎么接，见上面用法。
- 四道题都是两三个文件的小题，覆盖不到「跨文件重构」「跑测试再改」这类长链路。加题优先补这两类。
- 每题一个临时工作目录，跑完就删：题的副作用不会互相污染，但也留不下现场。要看现场用 `cmd:`
  代理自己把它抄走（`$BENCH_WORKDIR` 就是那个目录）。
