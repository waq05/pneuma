/**
 * core 事件流：MiniAgent 对外发布的唯一通道，adapter 消费它折叠成
 * contract 快照（对应 dsh 的 session/event + agent/assistant-stream 合体，
 * 但形状自定、零宿主依赖）。
 *
 * @module dsc/core/events
 */
import type { FileChangeSummary, ToolPresentation } from './tools.js'
import type { RequestSegments } from './token-estimate.js'
import type { ContextInjectionView, SubagentCardView, SystemPromptView } from '../contract.js'
import type { WorldStateEntryView } from './world-state.js'

/** MiniAgent 事件。 */
export type CoreEvent =
  /**
   * 用户输入已入会话（回显）；images 是随消息发出去的图片（引用或老式 data URL），
   * files 是视频 / 通用文件的落盘元数据（界面据此画文件卡；模型侧只看到路径句柄）。
   *
   * `steering` = 这条是在助手回合**还没跑完**时插进来的（对照 dsh 的 steering 节点）。
   * 它同样会被并进这一轮的下一次模型请求（messages 是同一份），区别只在界面上：
   * 轮中途插过话的那一轮不再提供整轮折叠（对照 dsh 的 `hasInterleavedInput`）。
   *
   * `origin: 'notice'` = 机器投递的唤醒（后台作业完成、定时补投、目标续跑……），不是人打的字：
   * 界面据此画成一行内部触发行。它与日志里那条 user 记录的 `origin` 同源，重放走的是
   * 同一个字段（见 core/session 的 InboxOrigin）。
   */
  | {
      type: 'user'
      text: string
      images?: string[]
      files?: import('./attachments.js').UserFileAttachment[]
      steering?: boolean
      origin?: 'user' | 'notice'
    }
  /**
   * 收件箱变了（入箱 / 编辑 / 删除 / 提前），本身不产生条目：界面照快照里的
   * `queued` 画输入框下方的队列条。发这条是为了让快照失效重画——排队的消息
   * 不再是「入箱即画的气泡」（0.6.67 起改由 drainInbox 出账时才发 `user`）。
   */
  | { type: 'inbox' }
  /**
   * 一次模型请求的定稿（直播尾此刻应折叠为定稿条目）。
   *
   * `finishReason` 是协议给的收尾原因；`'length'` 表示这次输出撞上了长度上限
   * （对照 dsh 的 `turn-max-tokens` 节点）。拿不到时传 null。
   */
  | {
      type: 'message'
      text: string
      reasoning: string
      finishReason?: string | null
      /**
       * 这一步模型吐出的工具调用（原样，参数是未解析的 JSON 字符串）。
       *
       * 为什么要带出来：dsh 的 `assistant/message` 把「说了什么」和「要调什么」放在同一条
       * 消息里（工具调用是消息的内容块），只听 `tool/call` 事件重建不出那条消息。
       * 我们的转录不用它（它按 `tool/call` 画卡），所以是可选的旁路字段。
       */
      toolCalls?: { id: string; name: string; arguments: string }[]
    }
  /** 流式增量（直播尾）。 */
  | { type: 'delta'; kind: 'text' | 'reasoning'; text: string }
  /**
   * 一次工具调用开始。
   *
   * \`parentCallId\` 只在「这次调用发生在另一个工具内部」时出现（PTC 的 run_code：脚本里
   * 每调一次 sdk.xxx() 就是一次带父指针的调用）。界面据此把它收进父卡，而不是平铺成一行。
   */
  | { type: 'tool/call'; callId: string; name: string; args: string; parentCallId?: string }
  /**
   * 模型开始吐某个工具调用的名字，参数还没到齐（对照 dsh 的 `preparing` 节点）。
   * 它计一次调用、不解析参数，界面上只渲染成不可展开的一行。
   *
   * `args` 是**已经收到的参数原文**（多半是半截 JSON）：模型边吐参数、这里边更新，
   * 界面据此把「准备运行命令 · pnpm bu」这种半截详情也报出来（对照 dsh 的 ToolArgs
   * 实时视图，process-activity.ts:65-86）。没有字节时字段缺席，不报空串。
   * `index` 是这条调用在本次消息里的序号（OpenAI 的 tool_calls[].index）：同一条调用的
   * 多次更新靠它认人——同名工具并行两条时，只按名字认会串。
   */
  | { type: 'tool/prepare'; name: string; args?: string; index?: number }
  /**
   * 这条工具调用的结果；`ms` 是「发起 → 结果」的墙钟耗时（毫秒）。
   *
   * 只有真的发过 `tool/call` 的调用才有这个数：被打断时给没开始的调用补的合成结果
   * （协议要求成对）没有起点，就不报——用量日志里同一口径（宁缺不假）。
   */
  | { type: 'tool/result'; callId: string; text: string; error?: string; ms?: number }
  /**
   * 一次成功的 write / edit 落盘后的实际改动（紧跟在同 callId 的 `tool/result` 之后）。
   * adapter 折成 `kind: 'changes'` 条目，界面聚合成轮尾「文件已更改」卡。
   */
  | { type: 'tool/changes'; callId: string; change: FileChangeSummary }
  /**
   * 这次调用带给界面的卡片数据（dsh 插件的 presentCall / presentResult /
   * presentationMeta 产物）。紧跟同 callId 的 `tool/result`；adapter 缝到工具卡上
   * （`ToolCallView.presentation`），界面按 `card` 标签挑形态。
   */
  | { type: 'tool/presentation'; callId: string; presentation: ToolPresentation }
  /**
   * 回合收尾的聚合改动（codex TurnDiffUpdatedNotification 的同位事件）：本回合动过的
   * 每个文件出一份「回合基线 vs 盘上终态」的差异，同文件多刀合并成一条。紧跟在
   * `turn/end` 之后发；adapter 折成 `kind: 'turnDiff'` 条目，界面优先拿它画轮尾卡。
   * 不落盘——重启恢复后界面回退逐刀合并显示。
   */
  | { type: 'turn/diff'; files: FileChangeSummary[] }
  /**
   * 这次模型请求失败、正要重试（对照 dsh 的 `model-retry` 节点）。
   *
   * `attempt` 是第几次重试（1 起）；`maxRetries` 是这条请求最多重试几次，
   * `delayMs` 是这次退避等了多少——界面上那行「已重试模型请求（3/5） · 2s」三个数全部
   * 读这三个字段，界面不再自己猜预算。
   *
   * 这条事件同时落进会话日志（见 Session.appendNotice）：刷新或重开这一轮时，
   * 用户还能看见「刚才重试过、为什么重试」，而不是一段凭空冒出来的答案。
   */
  | { type: 'model/retry'; attempt: number; maxRetries: number; delayMs: number; reason: string }
  /**
   * 一次请求的用量。cacheHit/cacheMiss 是输入里的前缀缓存明细（端点上报时才有）：
   * 命中率是「请求前缀有没有被改写」的直接读数——改一个字节就会让整段历史全价重读，
   * 用量统计页把它展示出来（2026-10-03 起）。
   *
   * `model` 是这次请求实际用的模型 id（0.6.60 起）：费用估算按笔归属到模型价目，
   * 会话中途换模型不会把 A 模型的用量算到 B 的单价上。
   *
   * 0.6.67 起随带这一步的三个墙钟读数（毫秒，口径见 packages/session-core/loop.ts 的 stepTiming）：
   * `llmMs` 发出→定稿、`ttftMs` 发出→第一口输出、`decodeMs` 第一口输出→定稿。
   * 拿不到第一口时后两项不报（没有分母就不报数，不编 0）。
   */
  | {
      type: 'usage'
      inputTokens: number
      outputTokens: number
      cacheHitTokens?: number
      cacheMissTokens?: number
      model?: string
      llmMs?: number
      ttftMs?: number
      decodeMs?: number
    }
  /**
   * 一次请求组装完成、马上要发出去：附带这份请求按内容类型的 token 估算分段。
   * 发在流式**之前**，context 条在模型还没吐字时就能画出当前的上下文组成。
   */
  | { type: 'context'; segments: RequestSegments }
  /**
   * 这一轮请求实际用的系统提示（摘要 + 段清单，正文不随事件带——见 contract 的
   * {@link SystemPromptView}）。与 `context` 同一时刻发：请求组装完、流还没开。
   *
   * 同时落进会话日志（`state('system-prompt')` 条目，带 `after` 落位锚点）：刷新或重开
   * 这一轮时，卡片要能回到原来的位置，而不是每次开会话都堆到轮首。
   */
  | { type: 'prompt/used'; prompt: SystemPromptView }
  /**
   * 这次请求额外注进上下文的内容（环境快照、模式条款、沙箱档位、待办提醒）。
   *
   * 一条请求发一次、空清单不发。同样落盘（`state('context-injected')`，同样带
   * `after`）：投影注入是每轮现算的，不记下来重放就再也说不清「模型当时多看到了什么」。
   */
  | { type: 'context/injected'; parts: ContextInjectionView[] }
  /**
   * 一批 world-state 状态更新已写进会话历史（模型可见）。界面折成独立折叠卡
   * （段 id、全量/替换/撤销、字数），不再用一条系统通知糊过去。
   */
  | { type: 'world-state'; state: WorldStateEntryView }
  /**
   * 子代理活动快照（subagent 插件转发，仅当队友的父会话正被查看）：adapter 按
   * 队友名原位更新内联卡。每次都是全量行，没有增量语义。
   */
  | { type: 'subagent'; row: SubagentCardView }
  | { type: 'error'; message: string }
  | { type: 'turn/start' }
  | { type: 'turn/end'; reason: 'completed' | 'aborted' | 'error' }
