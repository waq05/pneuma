# flywheel（数据飞轮）

一句话：把每一轮对话派生成一行**结构化账**（工具成败、时长、改动、技能、token），存在本地，给周报与打标用；一个字节都不上传。

## Model Experience（模型体验）

- 本插件**不注册任何工具、不往提示词里加一个字**。模型看不见它，也用不到它——飞轮是给人做决策用的，不是给模型多一个玩具。
- 它只注册两条命令：`/flywheel index|status` 与 `/fb up|down <原因> [备注]`。
- 每轮结束（`dsc/turn-end`）在事件循环下一拍增量记这一轮，不占回合的响应时间。
- 停用之后：不再产生新的回合账，已有分片与打标原样留在 `~/.dsc/flywheel/` 里，不删也不改。

## Known Limitations（已知限制）

- **默认开，但它只写自己的目录**：`~/.dsc/flywheel/turns/<日期>.jsonl`、`feedback.jsonl`、`index.json`，与查询见文件头。不碰会话日志、不碰记忆、不碰技能。
- 取不到 `aborted`：会话日志里没有「用户中断」这种记录，所以 `end` 只有 `completed` / `error` 两态（`core/flywheel.ts` 文件头）。
- 取不到单个工具的耗时：`tool` 记录只带结果写入时刻。
- 取不到记忆注入条数：那是 memory 包自己的账（`.usage.json`），不在这里重复一套口径。
- token 与模型是按**时间窗 join** 用量流得到的（会话 id 相同且请求完成时刻落在回合区间内），换模型或多请求并发时可能多算或漏算一轮（`core/flywheel-index.ts` 的 `usageOf`）。模型的取数顺序是「这一轮最后一笔请求用的 > 会话日志里 `state(model)` 记的」——后者只在换模型时才写，老会话一半的回合没有它（实测 693 轮里 274 轮至今没有模型名，那些轮连用量行也没有）。
- 增量靠 `size + mtime` 判断「这个文件变没变」，外加一条「上次是不是故意裁了尾」——两者都相同才跳过。文件变了就整份重读重派生；长会话（几 MB）在轮尾会花几十毫秒，目前可接受，要省可以在 index.json 里记字节偏移。
- `rewind`（编辑并重发）靠「版本号 + 墓碑」处理：每条回合行带 `rev`，作废声明说「这个会话里 `turn >= from` 且 `rev` 更旧的行不算」。**判作废不看落片顺序**——分片按天排，墓碑与重发的行可能落在不同日子，按顺序应用会漏删（实测踩过）。
- 归档会话（`sessions/.archived`）与队友日志（`sessions/.teammates`）不入账：前者是收起来的历史，后者是同一份工作的另一份抄本。
- 打标只打「上一个回合」，不支持挑轮次。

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
| `/fb up` | 上一轮干得好 |
| `/fb down <原因> [备注]` | 上一轮不行，原因取 `wrong` / `incomplete` / `overreach` / `slow` / `other` |
| `/fb list` | 最近十条打标 |

## 行与开关

- 行 id `flywheel`，包名 `@pneuma/flywheel`，order 3790。
- resolution 是 overridable（package.json 的 `pneuma.resolution`）。
- 默认开：`cordis.patch.yml` 没有 `disabled` 行。
- inject 两个服务：`commands`、`session`。
- 没有设置分区：目前没有可调项，加一个空分区只会多一处让人以为能调的地方。
