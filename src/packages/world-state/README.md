# 会话状态（@pneuma/world-state）

把低/中频变化的模型可见状态做成可比较的会话状态分段：首轮（或基线缺失时）发全量，之后只把变化作为 `context` 记录追加进会话历史；基线从当前可见的 context 记录派生，compact / rewind 截掉记录后自动重发全量。

内置 4 段（instructions / skills / model / environment）；插件可再注册，当前仓库共 9 段：内置 + mode（140）/ sandbox（150）/ permissions（160）/ goal（170）/ persona（180）。`registerFilter`（presets 等）可把指定段从本批摘掉；被摘掉但基线已送达的段由 `sync()` 调 `renderChange(null, prev)` 发一条撤销并清空快照，下次重新允许自动全量。`disableFor(sessionId)` 让 superagent 这类会话按会话 opt-out（不写状态，prompt / memory / env-facts 回落旧通道）。

## Model Experience

- 会话历史里会多出 `context` 记录（发给模型时是一条带「不是用户发言」说明的 user 消息）；它不冒充用户原话，按重放与压缩规则保留或丢弃。
- 指令文件、技能目录、模型、环境事实、模式、沙箱、权限、目标、角色设定不再拼在系统提示词里；改 AGENTS.md、装技能、切模式/权限不再改写 system 前缀。
- 模型始终看到一份「当前生效」的状态：变化时追加明确标注「替换/撤销」的新条款；被过滤摘掉的段也会收到撤销说明。
- 重放会话时状态上下文折成**独立折叠卡**（`world-state` 条目：段清单、全量/替换/撤销、字数）；实时同步走同一视图对象，不画成用户气泡、不计用户轮次。旧日志没有新字段时按 `contextStates` 兜底。
- 用户停止 / 插话打断回合后，循环在收尾前追加一条 `turn-aborted` 上下文提醒（`contextKind: 'turn-aborted'`，模型可见、不计用户轮次；界面不另起一行），提醒模型后台进程与已发出的工具可能只执行了一部分。

## Known Limitations

- 状态更新靠追加历史实现，频繁改动指令文件或技能会线性增长历史（等待压缩回收）。
- 同一次 sync 的所有段合并进同一条 user 消息。**放置策略 A/B 已评估不实现**：`standalone` 只会把同一批更新拆成更多消息、增加消息封装开销；`prefix`（窗口前缀）在 Pneuma 的压缩会重写历史头（摘要替换）时保不住前缀缓存，且现有 9 段都是低中频状态，统一合并更省。
- 比较快照（`contextStates`）随每条 context 记录落日志，只应放小型状态/指纹（sandbox、persona 等已改为存正文指纹），正文由段自己现渲染。
- 转录卡的 `contextView` 摘要随消息只在内存里（由 `items` 派生），不上 wire、不重复落盘；重放时由 `context` 记录重新派生。日志只存每段的 `text`，重放时用当前 `formatContextBatch` 重拼批次正文——以后若改批次抬头/尾注措辞，旧日志重放文本会随新格式变化（没有格式版本字段）。
- 队友会话把 world-state 记录写进自己的历史，但 mode / sandbox / permissions / goal / persona 等会话级状态按派它的 owner 会话读（`sync` 的 `stateSession`），与实际守卫归属一致。
- 段版本升级后状态消失、或提供该段的插件被注销时，同步仍会补一条撤销（无旧段 `renderChange` 可用时发通用撤销 `## <id>（撤销）`）并清空基线快照。
- superagent 的会话（orchestrator / worker）默认 opt-out，继续沿用其自带完整提示词契约。
