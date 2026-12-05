# flywheel（数据飞轮）

一句话：把每一轮对话派生成一行**结构化账**（工具成败、时长、改动、技能、token），存在本地，用来出周报、逐轮打标、并给验证闸攒证据；一个字节都不上传。

## Model Experience（模型体验）

- 本插件**不注册任何工具、不往提示词里加一个字**。模型看不见它，也用不到它——飞轮是给人做决策用的，不是给模型多一个玩具。
- 它注册两条命令：`/flywheel index|status|report [天数]` 与 `/fb up|down <原因> [备注]`。
- 每轮结束（`dsc/turn-end`）在事件循环下一拍增量记这一轮，不占回合的响应时间。
- 停用之后：不再产生新的回合账，已有分片、打标与周报原样留在 `~/.dsc/flywheel/` 里，不删也不改。

## 报告里报什么（M2）

`/flywheel report [天数]` 默认看最近 7 天，把回合流水挖成六类问题签名，写一份 markdown 到
`~/.dsc/flywheel/reports/<日期>.md`：

| 签名 | 判据 |
|---|---|
| `tool-fail` | 某个工具调用 ≥5 次且失败率 ≥15%（≥25% 算高置信） |
| `tool-streak` | 同一会话里同一个工具连续 3 轮都以失败收场 |
| `error-turn` | 以 `error` 收场的回合 ≥10%（样本 ≥20 轮） |
| `slow-turn` | 活跃时长（相邻记录间隔累加、单段封顶 5 分钟）超过「中位数 ×3」且不短于 5 分钟的回合 ≥3 个 |
| `skill-unhelpful` | 某技能命中 ≥5 次，之后 3 轮内的踩率比**其余回合**高 ≥20 个百分点 |
| `down-cluster` | ≥5 踩，且单一原因占到一半 |
| `plan-rejected` | ≥5 次计划裁决，打回率 ≥30% |

三条硬规矩：

1. **样本不够不硬下结论**：窗口内少于 20 轮只列数字，明写「不能当结论用」。
2. **一条高置信都没有时，报表明说「本周无高置信项」**，不许拿「待观察」凑数。
3. **只读回合流水，不回读会话原文**——所以「同一句纠正重复三次」这类要读文本的判据，这里不做。

## 验证闸（M3）

`scripts/flywheel-bench/run.mjs` 跑一份小任务集，按四态判分，出基线对比；结果写到
`~/.dsc/flywheel/bench/latest.json`，`self-improve` 的 promote 前置会读它（见
`src/packages/self-improve/bench-gate.ts`）。任务集与用法在
[scripts/flywheel-bench/README.md](../../../scripts/flywheel-bench/README.md)。

## Known Limitations（已知限制）

- **默认开，但它只写自己的目录**：`~/.dsc/flywheel/` 下的 `turns/<日期>.jsonl`、`feedback.jsonl`、`index.json`、`reports/`、`exports/`、`install-id`、`bench/`。不碰会话日志、不碰记忆、不碰技能。
- 取不到 `aborted`：会话日志里没有「用户中断」这种记录，所以 `end` 只有 `completed` / `error` 两态（`core/flywheel.ts` 文件头）。
- `dur` 是**活跃时长**，不是墙钟：相邻记录间隔逐段累加，单段超过 5 分钟按 5 分钟算。会话隔夜续跑时那段「人走开了」不该算成跑了一整天（真数据上曾把一轮算成 46 天）。
- 取不到单个工具的耗时：`tool` 记录只带结果写入时刻。
- 取不到记忆注入条数：那是 memory 包自己的账（`.usage.json`），不在这里重复一套口径。
- **死重记忆不做**：`memory-eval.ts` 已有一份更细的口径（带覆盖率与错记率），飞轮再算一遍就是两套口径，看 `/memory eval` 更对。
- **重复纠正不做**：判据要读记忆正文做近似去重，飞轮不碰正文。
- **计划拒因拿不到**：`PlanView` 只存 file / title / text / decision，用户当年写的那句拒因没有落盘，所以 `plan-rejected` 只能报比例，指不到原因。
- token 与模型是按**时间窗 join** 用量流得到的（会话 id 相同且请求完成时刻落在回合区间内），换模型或多请求并发时可能多算或漏算一轮（`core/flywheel-index.ts` 的 `usageOf`）。模型的取数顺序是「这一轮最后一笔请求用的 > 会话日志里 `state(model)` 记的」——后者只在换模型时才写，老会话一半的回合没有它（实测 693 轮里 274 轮至今没有模型名，那些轮连用量行也没有）。
- 增量靠 `size + mtime` 判断「这个文件变没变」，外加一条「上次是不是故意裁了尾」——两者都相同才跳过。文件变了就整份重读重派生；长会话（几 MB）在轮尾会花几十毫秒，目前可接受，要省可以在 index.json 里记字节偏移。
- `rewind`（编辑并重发）靠「版本号 + 墓碑」处理：每条回合行带 `rev`，作废声明说「这个会话里 `turn >= from` 且 `rev` 更旧的行不算」。**判作废不看落片顺序**——分片按天排，墓碑与重发的行可能落在不同日子，按顺序应用会漏删（实测踩过）。
- 归档会话（`sessions/.archived`）与队友日志（`sessions/.teammates`）不入账：前者是收起来的历史，后者是同一份工作的另一份抄本。
- 打标只打「上一个回合」，不支持挑轮次。
- 周报的签名阈值是**拍出来的**（见 `core/flywheel-mine.ts` 的常量），没有拿真实数据校准过。等跑满几周再看要不要调。

## 数据长什么样

一行一个回合，字段是计数与枚举：

```json
{"v":1,"sid":"74d2ae14-…","turn":7,"ts":1791983227819,"cwd":"3f9a2c9d1e04",
 "app":"0.9.4","prov":"opencode","model":"deepseek-v4.1-flash","dur":41233,
 "tc":7,"tf":1,"tools":[{"n":"bash","ok":true},{"n":"edit","ok":false}],
 "end":"completed","err":0,"retry":0,"i":18342,"o":921,"ch":16000,"cm":2342,
 "df":3,"dl":[120,40],"sk":["diagnose-windows-sandbox-acl"]}
```

不进 L1 的：用户输入原文、模型回复原文、工具参数与结果原文、文件路径原文（`cwd` 是哈希）、错误堆栈。要看内容回 `~/.dsc/sessions/` 看。

## 命令

| 命令 | 干什么 |
|---|---|
| `/flywheel index` | 全量回填：扫一遍会话库，新闭合的回合入账 |
| `/flywheel status` | 账面：几个分片、多少轮、覆盖几天、打标几轮 |
| `/flywheel report [天数]` | 出周报（默认 7 天），写到 `~/.dsc/flywheel/reports/<日期>.md` |
| `/flywheel export [天数]` | 导出计数表（默认 7 天），写到 `~/.dsc/flywheel/exports/`，用户自己决定发给谁 |
| `/flywheel export reset` | 删掉安装标识，下一次导出换一个身份 |
| `/fb up` | 上一轮干得好 |
| `/fb down <原因> [备注]` | 上一轮不行，原因取 `wrong` / `incomplete` / `overreach` / `slow` / `other` |
| `/fb list` | 最近十条打标 |

验证闸不在命令里（跑题要拉进程、每题几分钟），入口是 `scripts/flywheel-bench/run.mjs`。

## 导出（M4a）

`/flywheel export [天数]` 产出两份文件：`<起>_<止>.json`（机器读）与 `.md`（人读）。

**只发计数**：没有会话 id、没有文件路径、没有用户原话、没有模型回复、没有错误堆栈。唯一的稳定标识是
`install`——`~/.dsc/flywheel/install-id` 里的 8 位随机十六进制，`/flywheel export reset` 删掉就换一个。
用它而不是机器指纹（MAC / 硬盘序列号），理由很简单：**文件用户看得见、删得掉；指纹他既看不见也改不了**。

一天的计数长这样（`DailyStat`）：

```json
{"day":"2026-12-05","turns":37,"sessions":6,
 "ends":{"completed":34,"error":3},
 "tools":{"bash":{"calls":120,"fails":3},"edit":{"calls":88,"fails":7}},
 "models":{"deepseek-v4.1-flash":30},
 "tokens":{"input":120000,"output":8000,"cacheHit":90000,"cacheMiss":30000,"turnsWithUsage":31},
 "feedback":{"up":4,"down":2,"reasons":{"wrong":2}},
 "skills":{"diagnose-windows-sandbox-acl":2}}
```

数据缺口会写进 `notes`：没打标、没有 token 账、认不出模型——**不许把「没记」显示成「0」**。

这一版没有自动上报。要不要接端点、发原始轨迹还是只发计数，是产品信任问题，不在这版里。

## 行与开关

- 行 id `flywheel`，包名 `@pneuma/flywheel`，order 3790。
- resolution 是 overridable（package.json 的 `pneuma.resolution`）。
- 默认开：`cordis.patch.yml` 没有 `disabled` 行。
- inject 两个服务：`commands`、`session`。
- 没有设置分区：目前没有可调项，加一个空分区只会多一处让人以为能调的地方。
