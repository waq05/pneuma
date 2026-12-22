/**
 * 阶段分组的纯函数层（对照 dsh 的 process-groups.ts + process-activity.ts + step-process.ts）。
 *
 * 为什么需要这一层：整轮折叠（见 ChatView 的 roundFold）只给一轮一个开关，且固定画在轮首。
 * 长程任务一轮里会跑出十几个阶段（分析 → 查代码 → 改文件 → 再查 → 再改 → 收尾），用户一旦
 * 展开整轮，几十条过程条目就一起摊开，**中途没有第二个能收起来的地方**——这就是「只在最开始
 * 能折叠」。dsh 的解法是在轮内再切一层「过程组」：
 * - 切分规则 conversation-nodes/process-groups.ts:146-164；
 * - 组头（一行可点的小字）chat/ChatGroupSeat.tsx:91-128；
 * - 组头文案由这一组的工具类别聚合而成，conversation-nodes/step-process.ts:11-27。
 *
 * 本模块只做纯计算，不碰 React：分组口径与文案拼法都能脱离界面直接核对。
 *
 * 切分规则（与 dsh 一一对应）：
 * - **定稿正文是一段阶段的收尾**：遇到它就封组，正文自己不进组（dsh 的 reply 分支，
 *   process-groups.ts:159-162）——一条正文就是「上一阶段干完了」的信号。dsc 的 transcript
 *   里思考与正文本来就是两条独立条目（adapter/transcript.ts:284-298 的 message 分支），
 *   所以这条规则不用解析 assistant-step 就能照搬；
 * - **思考与工具都进组**（2026-11-07 改回 dsh 口径）：思考是这一段过程的一部分，
 *   与它后面的工具调用同属一个阶段。10-30 到 11-06 这段时间里思考行不进组、且遇思考即封组，
 *   于是模型最常见的「想一句、调一次」被切成一条一组的碎片——组头退化成「已读取文件 ·
 *   某个路径」，和单条工具行没有区别，读者看不出层级（用户报障原话：「没有『运行了代码』
 *   这一个层级」）。dsh 的分组器一直把推理放进 step run（process-groups.ts:157-158）。
 *   代价：思考摘要随组体一起收起，紧凑档不再单独露出思考预览——与 dsh 同口径；
 * - **计划卡单独成界**：封掉前面的组，自己也不进组。它是审批流的一部分（「等你点批准」），
 *   跟过程内容不是一回事；dsh 里 exit_plan_mode 走审批，同属过程之外的一类；
 * - **system 提示封组、自己不进组**（2026-11-07 改）：dsc 的 system 混了错误提示、宿主通知、
 *   「已恢复会话」三种东西，它们既不是过程内容，也不该被组体藏起来。原来这里既不进组也不封组，
 *   组员一旦按 entries 区间取，夹在中间的那条 system 就被算进组体、跟着组头一起收起。
 *   空组不会因此产生：flush 在 pending 为空时直接返回。
 * - **系统提示卡 / 上下文注入卡同 system**（2026-11-10 加）：请求侧的两张账单不是执行步骤，
 *   进了组会让「这一阶段干了什么」串味；但必须封组，否则组员连续摆放的规则会把它们挤到
 *   整组之后（见 `groupSteps` 里那个分支的注释）。
 * - **尾组在轮收尾前不算「已结束」**：跑动中它 closed=false（组头报「正在…」+ 实时详情，
 *   标准档才显示详情），收尾后再收口成 closed=true（组头改报聚合类别）。收尾前它一直在长
 *   （新工具会并进来），组序号不变，用户已经展开的那一组不会被直播新增的内容重置。
 *
 * 实时详情（对照 dsh 的 process-activity.ts:23-171）有两条来源，按「有没有跑着的工具」二选一：
 * - **有运行中的工具**：取它的参数（`liveToolDetail`，键序照抄 dsh：命令 → 路径 → 查询 → …），
 *   一个都取不到才退回工具名；
 * - **没有运行中的工具**：取组里最后一段还在流式的思考（`liveReasoningDetail`），也就是
 *   「正在分析请求 · 我先把直播尾读一遍……」。2026-10-30 到 2026-11-18 这段把它删掉了，
 *   理由是「组头的扫光已经说明在动」——实测下来那段时间屏幕上只有一句光秃秃的
 *   「正在分析请求」，思考正文全在收起的组体里，等于什么都没直播（用户报障）。
 *   dsh 的 `processActivity` 一直有这条兜底（process-activity.ts:164）。
 * 工具还在准备中（参数在流里）时走 {@link preparingToolDetail}：从半截 JSON 里读已经收到的
 * 字符串前缀，读到了就地显示「正在准备运行命令 · pnpm bu」。
 *
 * 有一处**有意保留的差异**（评审会问，先写在这里）：读不到前缀时，numa 只给「通用类别」
 * 补工具名（「准备调用工具 · some_tool」），别的类别留空；dsh 是**所有类别**都留空，
 * 直到参数视图闭合才回退工具名（conversation-nodes/README.zh.md:318）。保留旧口径是因为
 * 那句话在 numa 里已经用了很久、也确实说明「要调哪个工具」；代价是通用类别会先显示工具名、
 * 参数到了再跳成参数，读者可能看到一次换字。
 *
 * @module dsc-ui-shell/plugins/transcript/process-groups
 */
import { createT, type TranscriptEntry } from '@dsc/ui'
import type { RoundInfo } from './timing'
import { cleanSummaryLine } from './rows/think-summary.js'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/**
 * 过程类别：把工具名归成十七个行为类（对照 dsh 的 process-activity.ts:7-21）。
 *
 * 为什么要归类而不是按工具名分组：一次「查代码」可能同时用了 grep 和 glob，一次「改文件」
 * 可能 write 完又 edit。用户关心的是「这一阶段干了哪类事」，不是每个工具各算一次。
 *
 * `media`（2026-11-22 加）：`generate_image` / `generate_video` 是「生成媒体」这一类活，
 * 归进 `tools` 组头只会说「已调用工具」，读者看不出这一段在生图还是生视频。
 * `display`（2026-11-23 加）：`display_media` 是把**已有**的图片 / 视频放进会话区，不是生成；
 * 归进 `media` 会让组头说「已生成媒体」，与实际干的事不符，所以单独一类。
 * `watch`（2026-11-23 加）：`view_video` 是**看**视频画面（抽帧喂视觉模型），既不是生成也不是
 * 显示给用户看；归 `display` 会让组头说「已显示媒体」，读者会以为会话里多了一张视频卡。
 * `ocr_image` 不在这里——它是**读**图（把图里的字读成文本），归 `readImage`。
 */
export type ProcessActivity =
  | 'read' | 'readImage' | 'search' | 'write' | 'edit'
  | 'commands' | 'code' | 'webSearch' | 'webFetch' | 'browser'
  | 'subagents' | 'plan' | 'questions' | 'tools' | 'media' | 'display' | 'watch'

/** 一个类别在这一组里出现了几次。 */
export interface ActivityCount {
  kind: ProcessActivity
  count: number
}

/**
 * 一个阶段组：一轮里相邻的**过程内容**（思考 + 工具调用），被一条定稿正文
 * （或计划卡、轮末、插话）收口。
 *
 * 思考行与工具行都在组里（2026-11-07 起，理由见模块头）：一个阶段本来就是「想了什么、
 * 干了什么」两件事交替，组头说的是这一阶段整体干了哪类活。
 * 同一天又补了第三类成员：**过程正文**（`entry.process`，调工具之前那句前言）也进组，
 * 且不封组——它和思考是同一个位置的东西，只是模型把它写在了正文通道。
 * 中间那些「阶段性正文」不进组，但仍属于整轮过程范围（整轮收起时它们一起消失）。
 */
export interface StepGroup {
  /** 属于哪一轮（与 RoundInfo.index 同源）。 */
  roundIndex: number
  /**
   * 轮内组序号（0 基）。
   *
   * 为什么要它而不是 entries 下标：直播中尾组会不断吸收新工具，组内第一条的下标不变、成员
   * 却在长；而正文封组后新组的序号是确定的。展开态的存档键用它，直播时反复重算也不会把用户
   * 已经点开的那一组算丢（对照 dsh 保组身份的 extendedGroup，process-groups.ts:173-190）。
   */
  seq: number
  /** 组内第一条可折叠条目在 entries 里的下标（组头就画在这里）。 */
  startIndex: number
  /** 组内最后一条可折叠条目在 entries 里的下标（含）。 */
  endIndex: number
  /**
   * 这一组的**成员条数**（思考行与工具行都算一条）。
   *
   * 为什么单独给一个字段而不是让界面自己减下标：组里可能夹着不进组的 system 行，
   * 下标之差会把它们也算进来（见 {@link StepGroup.members}）。
   * 组头不再显示这个读数（2026-11-07，与 dsh 一致），它留着给自检断言与提示语用。
   */
  size: number
  /**
   * 组员的 entries 下标，按出现顺序。
   *
   * 为什么不直接用 `[startIndex, endIndex]` 这个区间：区间会把中间那条 **system**
   * 行（错误提示、宿主通知、「已恢复会话」）一起算成组员，结果是被收进组体、随组体一起
   * 藏起来——而 system 恰恰是不该被折叠藏掉的那类（见 round-fold.tsx 的 `TURN_INDEPENDENT`）。
   * 现在由分组时实际收进组的条目决定，区间只作为读位置用。
   */
  members: readonly number[]
  /** 这一组的工具调用按类别计数，按次数降序、同数按首次出现顺序。 */
  counts: ActivityCount[]
  /**
   * 这一组里失败的调用有几条（对照 codex 的「· N failed」挂在活动组头上，
   * exec_cell/render.rs:244-259）。
   *
   * 为什么要单独给一个字：组体默认收起，组头是唯一看得见的一行。只报「N 项」，用户
   * 得逐组点开才知道这一段有没有踩过坑；把失败数提上来之后，长会话里扫一眼组头就能
   * 定位到出错的那一段。口径只算 status === 'failed'：'rejected' 是用户自己拒绝了
   * 审批，不是这一组跑挂了，不该混进同一个读数。
   */
  failures: number
  /**
   * 这一组里被中止的调用有几条（F-48 B2-3）。
   *
   * 为什么不并进 failures 也不并进 counts：aborted 是用户按了停止 / 这一轮被放弃，
   * 工具根本没跑完，不是「已执行命令」那一档，也不该染成失败红。单列一档让组头
   * 既能说出「有过中断」，又不会把 aborted 冒充成完成的活动类别。
   */
  aborted?: number
  /**
   * 组里最后一个还在跑的工具属于哪一类；没有运行中的工具就是 undefined。
   *
   * 未结束的组头只报它，不报 counts（对照 dsh 的 ProcessActivitySummary.running，
   * contract/process-groups.ts:8 与 conversation-nodes/README.zh.md:158-159）。
   */
  running?: ProcessActivity
  /**
   * 此刻在跑的那个工具还在**准备中**（模型刚吐了名字、参数没到齐，见 contract 的
   * `ToolStatus`）。组头据此在「正在读取文件」与「准备读取文件」之间切。
   *
   * 对照 dsh 的 `ProcessActivitySummary.preparing`（contract/process-groups.ts）。
   */
  preparing?: boolean
  /**
   * 未结束组的实时任务详情（「pnpm build」这种），已结束的组不带。
   *
   * 来源有两条（按「有没有跑着的工具」二选一，见 `groupSteps` 的未收口分支）：
   * 组里最后一个运行中 / 准备中的工具的某个参数字段；没有这样的工具时，取组里最后一段
   * **还在流式**的思考的末段（`liveReasoningDetail`）。都取不到就是 undefined——组头只显示
   * 类别，不显示空的分隔点。
   */
  runningDetail?: string
  /**
   * 这一组是不是「已经结束」：后面还有内容，或者这一轮已经收尾。
   *
   * 口径照 dsh 的 GroupSnapshot.data.closed（contract/process-groups.ts:15-19）：它说的是
   * 「这段内容结束了」，不是「界面上收起来了」。组头据此在「正在…」与「已…」两套文案之间切。
   */
  closed: boolean
}

/** 一次分组的结果：组本身，加两张给渲染层用的查找表。 */
export interface StepGrouping {
  /** 所有阶段组，按出现顺序。 */
  readonly groups: readonly StepGroup[]
  /** entries 下标 → 组头画在这一条上的那个组（只有组内第一条有这个表项）。 */
  readonly headAt: ReadonlyMap<number, StepGroup>
  /** entries 下标 → 它属于哪个组（组头与组员都有）。 */
  readonly at: ReadonlyMap<number, StepGroup>
}

/**
 * 一轮的渲染计划里的一项：**要么一个阶段组的座位，要么一条单独的行**。
 *
 * 组这一项带着它的全部组员（渲染层照 `members` 铺组体），所以「组员又被单独铺一遍」
 * 这种错在设计上不可能发生——组员只出现在组的 `members` 里。
 */
export type SeatPlanItem =
  | { kind: 'group'; group: StepGroup; members: readonly number[] }
  | { kind: 'row'; at: number }

/**
 * 把一轮的行排成渲染计划：组在组头的位置出一次，其余行各出一次，顺序即渲染顺序。
 *
 * 为什么要有这个纯函数（0.6.67 报障「一条思考栏出现两次」）：排布规则原来写在渲染体里，
 * 靠 `headAt` 找组头、组员**没有**被排除，于是「已写入文件 2 项」这种两员的组会在组体里
 * 铺一遍、又在外面单独铺一遍——用户看到两条一模一样的思考栏。规则一旦离开渲染体，
 * 「每条行恰好出现一次」就能直接被断言（见 `scripts/ui-transcript-render-test.mjs`）。
 *
 * 口径：
 * - 组头在 `headAt` 里 → 出 `group` 项，成员按 `members` 升序（组内顺序 = 出现顺序）；
 * - 组员（在 `at` 里但不在 `headAt` 里）→ **什么都不出**（已经在组的 members 里）；
 * - 其余 → 出 `row` 项。
 *
 * @param ats 这一轮里每行的全量下标（升序；含轮首的用户消息，调用方按需切）
 * @param grouping {@link groupSteps} 的产物
 */
export function seatPlan(ats: readonly number[], grouping: StepGrouping): SeatPlanItem[] {
  const items: SeatPlanItem[] = []
  for (const at of ats) {
    const head = grouping.headAt.get(at)
    if (head !== undefined) {
      items.push({ kind: 'group', group: head, members: head.members })
      continue
    }
    if (grouping.at.has(at)) continue
    items.push({ kind: 'row', at })
  }
  return items
}

/**
 * 系统提示卡与上下文注入卡在分组器里的待遇：**不进组，但封组**。
 * 为什么不进组：它们不是执行步骤，是请求侧的两张账单（模型当时收到的提示与注入）。塞进组体
 * 等于让「这一阶段干了什么」里混进一条与动作无关的读数。
 *
 * 为什么封组（而不是当它们不存在、让组跨过去）：组员是**连续摆放**的——渲染层在组头那个位置
 * 一次铺完整个组，夹在组员中间、又不在组里的行会被挤到整组之后。这两条目恰好可能在轮中途出现
 * （一次多步轮的每一跳都会重新组装请求，注入内容一变就多一条卡），不封组的话卡片会从原来的
 * 位置跳到这一阶段所有工具调用的下面（与 system 那条同一个成因，见上面那段注释）。
 *
 * 注意别和「整轮折叠」混：这两张卡自 2026-11-17 起**跟着整轮一起收**（口径在
 * `round-fold.tsx` 的 `TURN_INDEPENDENT` / `isRoundProcessKind`）。二级分组把它们当边界、
 * 整轮折叠把它们当过程内容，两件事互不影响。
 */

/**
 * 工具名 → 过程类别。
 *
 * 匹配顺序与 dsh 的 process-activity.ts:7-21 一致（从上往下首个命中），另加 dsc 自己的几个
 * 工具名：`browser`（图二里那种 navigate / evaluate）、`search` 与 `session_search`（都归
 * 「查代码」）、`skill` 与 `plugin_manager`（归通用工具）。不认识的一律归 `tools`——不猜。
 */
export function activityOf(name: string | null | undefined): ProcessActivity {
  // 名字可能是 null：老会话日志里存过（2026-10-30 的 `未知工具：null`），
  // 进到这里就是要给「不认识的工具」一个归类，不能因为名字不在就整块渲染崩掉。
  const tool = typeof name === 'string' ? name.toLowerCase() : ''
  if (tool === 'read') return 'read'
  if (tool === 'read_image' || tool === 'ocr_image') return 'readImage'
  // 生成媒体单独一类：组头说「已生成媒体」，比「已调用工具」多回答一个问题。
  if (tool === 'generate_image' || tool === 'generate_video') return 'media'
  // 显示已有媒体也是单独一类：它不是生成，组头要说「已显示媒体」（2026-11-23）。
  if (tool === 'display_media') return 'display'
  // 看视频画面（抽帧喂视觉模型）同样不是生成、也不是显示：组头要说「已看视频画面」。
  if (tool === 'view_video') return 'watch'
  if (tool === 'grep' || tool === 'glob' || tool === 'search' || tool === 'session_search'
    || tool.endsWith('_inspect')) return 'search'
  if (tool === 'write') return 'write'
  if (tool === 'edit' || tool === 'apply_patch') return 'edit'
  if (tool === 'bash' || tool === 'shell' || tool === 'pwsh' || tool === 'powershell'
    || tool === 'exec_command' || tool === 'write_stdin' || tool.startsWith('terminal_')) return 'commands'
  if (tool === 'run_code') return 'code'
  if (tool === 'web_search') return 'webSearch'
  if (tool === 'web_fetch') return 'webFetch'
  if (tool === 'browser') return 'browser'
  if (tool === 'subagent' || tool.startsWith('subagent_')) return 'subagents'
  if (tool === 'todo_write' || tool === 'create_goal' || tool === 'update_goal'
    || tool === 'get_goal' || tool === 'exit_plan_mode') return 'plan'
  if (tool === 'ask_user' || tool === 'ask_user_question' || tool === 'request_user_input') return 'questions'
  return 'tools'
}

/**
 * 实时详情优先取哪些参数键，按顺序试，第一个取到非空值的胜出。
 *
 * 顺序照抄 dsh 的 LIVE_TOOL_DETAIL_KEYS（process-activity.ts:25-28）：先把「这件事是什么」
 * 的说明性字段（title / description / objective / task / question / prompt）试完，再试操作对象
 * （command / query / pattern / url / path / target）。为什么不按字母序或按工具自定义：
 * 这份表是跨工具共用的，顺序一变，「正在运行命令 · 删除临时目录」就可能变成「正在运行命令 · 1」。
 */
const DETAIL_KEYS = [
  'title', 'description', 'objective', 'task', 'task_name', 'name', 'question', 'questions', 'prompt', 'message',
  'command', 'cmd', 'code', 'queries', 'query', 'pattern', 'url', 'uri', 'file_path', 'path', 'target', 'action', 'status',
] as const

/** 详情一行最多几个字素簇；超出截断并补省略号（对照 dsh 的 LIVE_TOOL_DETAIL_MAX_CHARS）。 */
const DETAIL_MAX_CHARS = 160

/**
 * 按字素簇切字（不是按 UTF-16 码元，也不是按码点）。
 *
 * 为什么要这么讲究：截断点如果落在 emoji 的 ZWJ 序列或带变音符的字母中间，切出来的半个字符
 * 会变成「」，看着像界面坏了。dsh 同样用 Intl.Segmenter（process-activity.ts:24）。
 * 运行环境没有这个 API 时退回按码点切——比按码元切强，至少不会切出半个代理对。
 */
const DETAIL_SEGMENTER = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined

/** 把一个字符串切成字素簇数组。 */
function graphemes(text: string): string[] {
  if (DETAIL_SEGMENTER === undefined) return Array.from(text)
  return Array.from(DETAIL_SEGMENTER.segment(text), (part) => part.segment)
}

/**
 * 把参数值压成一行详情：只认字符串与「全是字符串的数组」，空白折成一个空格，超长截断。
 *
 * 为什么不认对象与数字：详情要挤在组头这一行里，`{"a":1}` 这种字面量对「现在在干什么」零信息量，
 * 而数字（比如超时毫秒数）脱离了键名根本读不懂。取值失败不算错误，退回工具名即可——
 * 详情是锦上添花，不该让组头变成空白。
 *
 * @param value 参数的原始值（任意类型）
 * @returns 一行详情；压不出内容时返回空字符串
 */
export function normalizeDetail(value: unknown): string {
  const text = typeof value === 'string'
    ? value
    : Array.isArray(value) && value.every((item) => typeof item === 'string')
      ? value.join(', ')
      : ''
  const normalized = text.replace(/\s+/g, ' ').trim()
  const chars = graphemes(normalized)
  if (chars.length <= DETAIL_MAX_CHARS) return normalized
  // 留一个字符的位置给省略号：160 是「含省略号」的总长上限，不是「截 160 再加省略号」。
  return `${chars.slice(0, DETAIL_MAX_CHARS - 1).join('').trimEnd()}…`
}

/**
 * `questions` 参数的详情：取第一个问题对象的 `question` 字段。
 *
 * 为什么要单独一条路：`ask_user` 的参数是「问题对象数组」，直接走 normalizeDetail 只会得到空
 * 字符串（数组元素不是字符串），于是组头退回「等待你的操作」——那一行的信息量就白丢了。
 * 对照 dsh 的 questionDetail（process-activity.ts:43-51）。
 */
function questionDetail(value: unknown): string {
  if (!Array.isArray(value)) return ''
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue
    const detail = normalizeDetail((item as Record<string, unknown>).question)
    if (detail !== '') return detail
  }
  return ''
}

/**
 * 一次工具调用的实时详情：按 {@link DETAIL_KEYS} 顺序取参数的第一个非空值。
 *
 * 三种降级（都对照 dsh 的 liveToolDetail，process-activity.ts:121-130）：参数不是完整 JSON
 * （流式途中的半截参数）→ 退回工具名；解析出来不是对象 → 退回工具名；一个键都没取到值 →
 * 退回工具名。**参数解析失败不算异常**：直播途中大半时间参数本来就不完整——准备中那段
 * 另有 {@link preparingToolDetail} 走前缀读法，这里只服务「已经派发」的调用（参数是终稿）。
 *
 * @param name 工具名（read / bash / grep …）
 * @param argsText 模型产出的原始 arguments JSON 字符串
 */
export function liveToolDetail(name: string, argsText: string): string {
  const record = parseArgs(argsText)
  if (record === undefined) return normalizeDetail(name)
  return detailOfRecord(record) || normalizeDetail(name)
}

/** 解析参数原文；不是对象（半截 JSON、数组、标量）时返回 undefined。 */
function parseArgs(argsText: string): Record<string, unknown> | undefined {
  let args: unknown
  try {
    args = JSON.parse(argsText)
  } catch {
    return undefined
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  return args as Record<string, unknown>
}

/**
 * 脚本类参数（`run_code` 的 `code`）的第一行：跳过空行、去掉行首 `//` 注释。
 *
 * 与 `ui-primitives/ui/tool-summary.ts` 的 firstCodeLine 同口径：组头显示的是
 * 「这步在干什么」，不是一整段代码；第一行通常是模型自己写的那句说明（F-48 B2-4）。
 */
function firstCodeLine(code: string): string {
  for (const raw of code.split('\n')) {
    const line = raw.trim().replace(/^\/\/\s*/, '')
    if (line !== '') return line
  }
  return ''
}

/** 一个字段值压成详情：`questions` 取第一问、`code` 取首行，其余走 normalizeDetail。 */
function detailOfField(key: string, value: unknown): string {
  if (key === 'questions') return questionDetail(value)
  if (key === 'code') return typeof value === 'string' ? normalizeDetail(firstCodeLine(value)) : ''
  return normalizeDetail(value)
}

/** 一个参数对象里第一句能当详情用的话（按 {@link DETAIL_KEYS} 的顺序）；取不到返回空串。 */
function detailOfRecord(record: Record<string, unknown>): string {
  for (const key of DETAIL_KEYS) {
    if (!(key in record)) continue
    const detail = detailOfField(key, record[key])
    if (detail !== '') return detail
  }
  return ''
}

/** JSON 字符串里能出现的单字符转义（`\uXXXX` 单独处理）。 */
const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
}

/**
 * 从一个**还没收尾**的 JSON 字符串字面量里读已经收到的内容。
 *
 * 读到闭合引号就停；读到文本末尾也停（说明值还在流里，已经收到的就是全部已知）——
 * 后者正是准备中的常态，返回半截原文比什么都不显示有用。
 *
 * 转义只吃「后面一位已经到了」的那些：`\` 单独出现、`\u12` 只有两位十六进制时就此打住，
 * 不猜它最终是什么。返回前把末尾孤立的高代理项砍掉：`\ud83d` 收到了、配对的低位还在路上时，
 * 半个字符送到界面上会渲染成 `�`（dsh 也在同一位置补了这一步，process-activity.ts:70-81）。
 *
 * @param text 参数原文
 * @param start 开引号之后的下标
 * @returns 已收到的内容、闭合引号的下标（未闭合时是文本长度）、以及这段是否已闭合
 */
function readJsonString(text: string, start: number): { text: string; end: number; closed: boolean } {
  let out = ''
  let at = start
  while (at < text.length) {
    const char = text[at] ?? ''
    if (char === '"') return { text: trimLoneSurrogate(out), end: at, closed: true }
    if (char !== '\\') {
      out += char
      at += 1
      continue
    }
    const escaped = text[at + 1]
    if (escaped === undefined) return { text: trimLoneSurrogate(out), end: text.length, closed: false }
    if (escaped === 'u') {
      const hex = text.slice(at + 2, at + 6)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { text: trimLoneSurrogate(out), end: text.length, closed: false }
      out += String.fromCharCode(Number.parseInt(hex, 16))
      at += 6
      continue
    }
    out += JSON_ESCAPES[escaped] ?? escaped
    at += 2
  }
  return { text: trimLoneSurrogate(out), end: text.length, closed: false }
}

/** 末尾是孤立的高代理项（`\ud800`-`\udbff` 后面没等到低位）时砍掉：送到界面会渲染成 `�`。 */
function trimLoneSurrogate(text: string): string {
  if (text.length === 0) return text
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

/**
 * 半截 JSON 里某个**顶层字符串字段**已经收到的内容（对照 dsh 的 `ToolArgs.textPrefix`，
 * process-activity.ts:63-84）。
 *
 * 为什么要自己扫：这些参数是模型一个字一个字吐出来的，`JSON.parse` 在半截状态一定抛错。
 * dsh 那边的参数视图能按 key 取前缀，numa 这边内核把累积原文直接给过来（见
 * `core/events.ts` 的 `tool/prepare`），于是在这里扫一遍。
 *
 * 为什么不能拿 `"键"` 直接 indexOf：值里也可能出现同样的字样（`{"description":"say
 * \"command\": \"evil\""}`），嵌套对象 / 数组里的同名字段（`{"options":{"command":"…"}}`）
 * 也会被误认成顶层字段。所以这里是个最小状态机：跟踪 `{}`/`[]` 深度与字符串态，
 * **只在深度 1 的键位**接受匹配，字符串里的内容整体跳过。
 *
 * 两条与 dsh 的差异是有意留的（写在这里免得下一个人当 bug 修）：
 * - 重复键取**最后**一个（与 `JSON.parse` 的行为一致，dsh 的 `#entries.set` 也是后写覆盖）；
 * - 只认字符串值：`"queries":["a","b"]` 这种已完成数组读不出来，等参数到齐后的完整解析。
 *
 * @param argsText 累积的参数原文（可能是半截 JSON）
 * @param key 要找的字段名
 * @returns 字段已收到的字符串内容；这个键不是「顶层键 + 字符串值」的形状时返回 undefined
 */
function topLevelStringField(argsText: string, key: string): string | undefined {
  let depth = 0
  let at = 0
  /** 顶层对象的当前位置：key = 等键、colon = 等冒号、value = 等值、none = 值已处理完。 */
  let expect: 'key' | 'colon' | 'value' | 'none' = 'none'
  let pendingKey: string | undefined
  let found: string | undefined
  while (at < argsText.length) {
    const char = argsText[at] ?? ''
    if (char === '"') {
      const parsed = readJsonString(argsText, at + 1)
      at = parsed.end + (parsed.closed ? 1 : 0)
      if (depth === 1 && expect === 'key') {
        pendingKey = parsed.text
        expect = 'colon'
      } else if (depth === 1 && expect === 'value' && pendingKey !== undefined) {
        if (pendingKey === key) found = parsed.text
        pendingKey = undefined
        expect = 'none'
      }
      continue
    }
    if (char === '{') {
      depth += 1
      if (depth === 1) expect = 'key'
      else expect = 'none'
      at += 1
      continue
    }
    if (char === '[') {
      depth += 1
      expect = 'none'
      at += 1
      continue
    }
    if (char === '}' || char === ']') {
      depth -= 1
      if (depth <= 0) return found
      expect = 'none'
      at += 1
      continue
    }
    if (char === ':') {
      if (depth === 1 && expect === 'colon') expect = 'value'
      at += 1
      continue
    }
    if (char === ',') {
      if (depth === 1) {
        expect = 'key'
        pendingKey = undefined
      }
      at += 1
      continue
    }
    // 非字符串值（数字 / true / false / null）在顶层：整个标量跳过，别把它的字符当结构
    if (depth === 1 && expect === 'value' && !/\s/.test(char)) {
      while (at < argsText.length) {
        const current = argsText[at] ?? ''
        if (current === ',' || current === '}' || current === ']') break
        at += 1
      }
      pendingKey = undefined
      expect = 'none'
      continue
    }
    at += 1
  }
  return found
}

/**
 * 准备中（参数还在流里）的实时详情：从半截 JSON 里读已经收到的字段前缀。
 *
 * 为什么要单独一条路（2026-11-18）：准备中那一行以前只有一个工具名，屏幕上那段真空
 * （长参数能空好几秒）什么内容都没有。dsh 的组头在准备阶段就能显示
 * 「准备运行命令 · pnpm bu」（process-activity.ts:121-130 的 `args.closed()` 分支），
 * 靠的正是参数视图的前缀读法。
 *
 * 两条边界都照 dsh：一个键都没读到就返回空串（**不**拿工具名顶替——名字到了、内容还没
 * 到，写出来是假信息；通用类别的工具名由调用方补）；参数已经到齐（流末尾那一拍）时
 * 走完整解析，与 {@link liveToolDetail} 同一套取法。
 *
 * @param argsText 累积的参数原文（可能是半截 JSON，也可能是已经到齐的终稿）
 * @returns 一行详情；一个字段都没读到返回空字符串
 */
export function preparingToolDetail(argsText: string): string {
  if (argsText.trim() === '') return ''
  const record = parseArgs(argsText)
  if (record !== undefined) {
    const detail = detailOfRecord(record)
    if (detail !== '') return detail
  }
  for (const key of DETAIL_KEYS) {
    // questions 是对象数组：半截状态读不出「第一个问题」，到齐那一刻走上一条
    if (key === 'questions') continue
    const text = topLevelStringField(argsText, key)
    if (text === undefined) continue
    const detail = key === 'code' ? normalizeDetail(firstCodeLine(text)) : normalizeDetail(text)
    if (detail !== '') return detail
  }
  return ''
}

/**
 * 一段思考里的实时详情：取最后一个非空段落，去掉 `**` 后压成一行。
 *
 * 口径照 dsh 的 liveReasoningDetail（process-activity.ts:98-113，从后往前扫段落，
 * 规范在 conversation-nodes/README.zh.md:306）。2026-10-30 到 2026-11-18 这段没有调用方
 * （当时判断「组头的扫光已经说明在动」），2026-11-18 起由 {@link liveReasoningDetail}
 * 接回——那段时间屏幕上只有「正在分析请求」四个字，思考正文全在收起的组体里。
 *
 * @param text 思考原文（通常是直播尾那一条）
 * @returns 一行详情；整段都是空白时返回空字符串
 */
export function reasoningDetail(text: string): string {
  const paragraphs = text.split(/\r?\n[\t ]*\r?\n/)
  for (let at = paragraphs.length - 1; at >= 0; at -= 1) {
    // 与思考行摘要同一套清理（2026-12-20）：行首 `##` / 列表符与 `**` 不带上组头，
    // 否则组头直播详情会露出「正在分析请求 · ## 先读数」这种原始 markdown。
    const detail = normalizeDetail(cleanSummaryLine(paragraphs[at] ?? ''))
    if (detail !== '') return detail
  }
  return ''
}

/**
 * 组里最近一段**还在流式**的思考：没有运行中工具时，组头拿它当实时详情。
 *
 * 两条口径都照 dsh：
 * - 只认直播尾（负 id，还没定稿的那条）。定稿的思考行说的是「刚才那段已经想完」，
 *   而组头要回答的是「此刻在想什么」；dsh 同样只从 status === 'running' 的
 *   assistant step 里取（process-activity.ts:99-101）。
 * - 从后往前找**第一个能取出一句话**的（`reasoningDetail` 内部也按段落从后往前扫），
 *   空段落跳过，不拿上一段冒充此刻。
 *
 * @param entries 当前 transcript（含直播尾）
 * @param indexes 这一组占的条目下标（按出现顺序）
 * @returns 一行详情；组里没有直播思考时返回空字符串
 */
function liveReasoningDetail(entries: readonly TranscriptEntry[], indexes: readonly number[]): string {
  for (let at = indexes.length - 1; at >= 0; at -= 1) {
    const entry = entries[indexes[at] ?? -1]
    if (entry === undefined || entry.kind !== 'thinking' || entry.id >= 0) continue
    const detail = reasoningDetail(entry.text)
    if (detail !== '') return detail
  }
  return ''
}


/** 已结束组的类别文案（对照 dsh 的中文文案表 locale.ts:35-48；译文在本包字典里）。 */
const DONE_LABEL: Record<ProcessActivity, string> = {
  read: t('transcript.group.done.read'),
  readImage: t('transcript.group.done.readImage'),
  search: t('transcript.group.done.search'),
  write: t('transcript.group.done.write'),
  edit: t('transcript.group.done.edit'),
  commands: t('transcript.group.done.commands'),
  code: t('transcript.group.done.code'),
  webSearch: t('transcript.group.done.webSearch'),
  webFetch: t('transcript.group.done.webFetch'),
  browser: t('transcript.group.done.browser'),
  subagents: t('transcript.group.done.subagents'),
  plan: t('transcript.group.done.plan'),
  questions: t('transcript.group.done.questions'),
  tools: t('transcript.group.done.tools'),
  media: t('transcript.group.done.media'),
  display: t('transcript.group.done.display'),
  watch: t('transcript.group.done.watch'),
}

/** 组头的类别与详情之间的分隔点，两边各带一个空格（逐字照抄 dsh 的 message.turnProcess.separator）。 */
export const STEP_TITLE_SEPARATOR = ' · '

/**
 * 组头的实时标题：类别 + 具体任务详情两段。
 *
 * 为什么把两段绑成一个对象而不是各传各的：它们必须同源。图标跟着 activity 取（见 StepGroupRow），
 * 文案跟着 detail 拼，两边要是分别来自不同时刻，就会出现「标题说在读文件、图标是终端」
 * （对照 dsh 把两者一起塞进 LiveProcessTitle 再一起防抖，ChatGroupSeat.tsx:31-35）。
 */
export interface LiveProcessTitle {
  /** 此刻在跑的那一类活；一类都没有就是「分析」（thinking）。 */
  activity: ProcessActivity | 'thinking'
  /** 具体任务详情（「pnpm build」）；取不到就是空字符串。 */
  detail: string
  /** 那个工具还在准备中吗（模型吐了名字、参数没到齐）。组头文案据此二选一。 */
  preparing: boolean
}

/** 未结束的组此刻「想要显示」的实时标题（值来自分组结果，不做防抖）。 */
export function liveTitleOf(group: Readonly<StepGroup>): LiveProcessTitle {
  return {
    activity: group.running ?? 'thinking',
    detail: group.runningDetail ?? '',
    preparing: group.preparing === true,
  }
}

/** 两个实时标题是不是同一件事：三项全同才算没变（准备中与正在跑是两句不同的话）。 */
export function sameLiveTitle(left: Readonly<LiveProcessTitle>, right: Readonly<LiveProcessTitle>): boolean {
  return left.activity === right.activity && left.detail === right.detail && left.preparing === right.preparing
}

/** 组头实时标题的最短保留时长（毫秒），逐字照抄 dsh 的 PROCESS_TITLE_MINIMUM_MS。 */
export const PROCESS_TITLE_MINIMUM_MS = 150

/**
 * 这一刻该不该换组头标题（对照 dsh 的 useStableLiveProcessTitle，ChatGroupSeat.tsx:58-81）。
 *
 * 为什么需要它：直播时事件密集，一次多步工具轮里 read → grep → bash 可能在一秒内换三四个标题，
 * 标题一直在跳，用户根本读不出「现在卡在哪一步」。规矩是——**一个标题至少显示 150ms**，
 * 到点再换成那时最新的那一个（中间态直接跳过，不排队，对照 dsh 的 desiredRef.current 取最新）。
 *
 * 拆成纯函数是为了能直接测：真实行为依赖时钟，断言「间隔小于 150ms 时标题不变」需要控制时间，
 * 而纯函数把时钟换成入参 `heldMs` 就能逐格核对。
 *
 * @param shown 当前显示的那个标题
 * @param desired 此刻该显示的那个标题
 * @param heldMs 当前这个标题已经显示了多久（毫秒）
 * @returns `keep` = 保持当前标题；`waitMs` > 0 表示等这么久之后该再判一次
 */
export function liveTitleDecision(
  shown: Readonly<LiveProcessTitle>,
  desired: Readonly<LiveProcessTitle>,
  heldMs: number,
): { keep: boolean; waitMs: number } {
  // 想要的跟显示的一样：没什么可换的，也不必挂定时器
  if (sameLiveTitle(shown, desired)) return { keep: true, waitMs: 0 }
  const remaining = PROCESS_TITLE_MINIMUM_MS - heldMs
  if (remaining <= 0) return { keep: false, waitMs: 0 }
  return { keep: true, waitMs: remaining }
}

/**
 * 把类别标题与实时详情拼成组头的完整一行。
 *
 * 分隔点只在真有详情时才画：取不到详情就是干净的一行类别标题，不留「正在运行命令 ·」这种半截话
 * （对照 dsh 的 `title = label + separator + detail`，ChatGroupSeat.tsx:111-112）。
 *
 * @param label 类别文案（stepGroupTitle 的输出）
 * @param detail 实时详情；空字符串表示没有
 */
export function joinLiveDetail(label: string, detail: string): string {
  return detail === '' ? label : `${label}${STEP_TITLE_SEPARATOR}${detail}`
}

/** 未结束组的类别文案（对照 dsh 的 locale.ts:8-21；译文在本包字典里）。 */
const RUNNING_LABEL: Record<ProcessActivity, string> = {
  read: t('transcript.group.running.read'),
  readImage: t('transcript.group.running.readImage'),
  search: t('transcript.group.running.search'),
  write: t('transcript.group.running.write'),
  edit: t('transcript.group.running.edit'),
  commands: t('transcript.group.running.commands'),
  code: t('transcript.group.running.code'),
  webSearch: t('transcript.group.running.webSearch'),
  webFetch: t('transcript.group.running.webFetch'),
  browser: t('transcript.group.running.browser'),
  subagents: t('transcript.group.running.subagents'),
  plan: t('transcript.group.running.plan'),
  questions: t('transcript.group.running.questions'),
  tools: t('transcript.group.running.tools'),
  media: t('transcript.group.running.media'),
  display: t('transcript.group.running.display'),
  watch: t('transcript.group.running.watch'),
}

/** 类别数为 0 时的两套兜底文案：一组只思考没调工具，就是「分析」。 */
const DONE_THINKING = t('transcript.group.doneThinking')
const RUNNING_THINKING = t('transcript.activity.analyzing')

/**
 * 准备中组的类别文案（逐项对照 dsh 的 locale.ts:22-34；译文在本包字典里）。
 *
 * 什么时候用：「模型已经吐了工具名、参数还没到齐」的那一瞬间（contract 的
 * `ToolStatus = 'preparing'`）。它与「正在…」是两件事——「正在读取文件」是工具真的在跑，
 * 「准备读取文件」是模型还在把参数往外吐。长参数（一整段补丁）时这段能持续好几秒，
 * 不给文案用户就只看到界面停着不动。
 */
const PREPARE_LABEL: Record<ProcessActivity, string> = {
  read: t('transcript.group.preparing.read'),
  readImage: t('transcript.group.preparing.readImage'),
  search: t('transcript.group.preparing.search'),
  write: t('transcript.group.preparing.write'),
  edit: t('transcript.group.preparing.edit'),
  commands: t('transcript.group.preparing.commands'),
  code: t('transcript.group.preparing.code'),
  webSearch: t('transcript.group.preparing.webSearch'),
  webFetch: t('transcript.group.preparing.webFetch'),
  browser: t('transcript.group.preparing.browser'),
  subagents: t('transcript.group.preparing.subagents'),
  plan: t('transcript.group.preparing.plan'),
  questions: t('transcript.group.preparing.questions'),
  tools: t('transcript.group.preparing.tools'),
  media: t('transcript.group.preparing.media'),
  display: t('transcript.group.preparing.display'),
  watch: t('transcript.group.preparing.watch'),
}

/**
 * 拼接用的连接符（对照 dsh 的 message.stepProcess.comma / joinTwo / more）。
 *
 * 中文靠「已…并已…」这类黏着词接句，英文的类别标签是并列短语，改用「 · 」分段；
 * SHARED_PREFIX 是「两项都以它开头就省掉第二项的它」用的前缀，英文标签不以它开头，
 * 于是那条省略在英文下自然不生效（不会出现「Read files and Searched code」）。
 */
const COMMA = t('transcript.group.join.comma')
const JOIN_TWO = t('transcript.group.join.and')
const SHARED_PREFIX = t('transcript.group.join.sharedPrefix')
const MORE = t('transcript.group.join.more')

/** 最多列几个类别：dsh 取前三类，多出来的收进「等」（step-process.ts:15,27）。 */
const TITLE_MAX_KINDS = 3

/**
 * 把一组的类别计数拼成组头文案（对照 dsh 的 processTitle + ProcessGroupHeader 的取值分支，
 * step-process.ts:11-27 与 ChatGroupSeat.tsx:108-110）。
 *
 * 已结束与未结束走的是两套完全不同的取法，这是 dsh 有意分开的：
 * - **已结束**报聚合（次数最多的前三类拼成一句话），回答「这一阶段干过哪几类活」；
 * - **未结束**只报此刻在干的那一类，回答「现在卡在哪一步」。没有运行中的工具时一律退回
 *   「正在分析请求」——**即使这一组已经调过几次工具**（README.zh.md:159）。为什么不退回聚合：
 *   那一刻用户要的是「现在在干什么」，报一串已完成的事只会让人以为活停了。
 *
 * @param counts 这一组的类别计数（已按次数降序）
 * @param closed 这一组是否已结束
 * @param running 组里最后一个运行中工具属于哪一类（未结束且没有工具在跑时传 undefined）
 * @param preparing 那个工具还在准备中吗（模型吐了名字、参数没到齐）
 */
export function stepGroupTitle(
  counts: readonly ActivityCount[],
  closed: boolean,
  running?: ProcessActivity,
  preparing?: boolean,
  aborted = 0,
): string {
  if (!closed) {
    if (running === undefined) return RUNNING_THINKING
    return preparing === true ? PREPARE_LABEL[running] : RUNNING_LABEL[running]
  }
  const labels = counts.slice(0, TITLE_MAX_KINDS).map((item) => DONE_LABEL[item.kind])
  const first = labels[0]
  // 一组只思考没调工具：类别表是空的，这时用「已完成分析」；
  // 但只有被中止的调用时不能报「已完成」，单走「已中断」那一档（F-48 B2-3）。
  if (first === undefined) return aborted > 0 ? t('transcript.group.aborted') : DONE_THINKING
  const second = labels[1]
  if (second === undefined) return first
  if (labels.length === 2) {
    // 两项都以「已」开头时省掉第二个的「已」：中文里「已读取文件并已搜索代码」读着累赘，
    // dsh 的英文版靠首字母小写表达同一件事（step-process.ts:22-25）。
    const shared = first.startsWith(SHARED_PREFIX) && second.startsWith(SHARED_PREFIX)
    const tail = shared ? second.slice(SHARED_PREFIX.length) : second
    return `${first}${JOIN_TWO}${tail}`
  }
  const title = labels.join(COMMA)
  return counts.length > TITLE_MAX_KINDS ? `${title}${MORE}` : title
}

/**
 * 组里最后一个还在跑（或正在准备）的工具：类别 + 实时详情 + 是不是准备中。
 *
 * 口径照 dsh 的 processActivity：它取「开始时间最大的运行中调用」，时间相同时后遍历的胜出
 * （process-activity.ts:97-114）。dsc 的 transcript 是 append-only 的，条目顺序就是开始顺序，
 * 所以直接取组内最后一条运行中的工具即可，不必再比 startedAt——那一位在老会话里还可能缺席。
 */
/**
 * 一张工具卡里**实际发生过的调用**：它自己，加上卡内的子调用（PTC 的 sdk.xxx()）。
 *
 * 为什么要摊平：dsh 的类别计数认的是每一次调用，不认卡片。一段 run_code 脚本里
 * read + grep + bash 各一次，组头就该报「已读取文件并搜索代码，执行了命令」；
 * 只数 run_code 本身的话，组头永远是「运行了代码」，读者看不出这一段到底干了什么
 * （dsh 的 process-activity.ts 也是把子调用各自按名字归类）。
 */
function callsOf(entry: Extract<TranscriptEntry, { kind: 'tool' }>): readonly Extract<TranscriptEntry, { kind: 'tool' }>['call'][] {
  const own = entry.call
  return own.subCalls === undefined || own.subCalls.length === 0 ? [own] : [own, ...own.subCalls]
}
function runningTool(
  entries: readonly TranscriptEntry[],
  indexes: readonly number[],
): { activity: ProcessActivity; detail: string; preparing: boolean } | undefined {
  let live: { activity: ProcessActivity; detail: string; preparing: boolean } | undefined
  for (const index of indexes) {
    const entry = entries[index]
    if (entry === undefined || entry.kind !== 'tool') continue
    // 卡片里的子调用也要看：PTC 正在跑的那一步，屏幕上在动的是脚本里那次子调用。
    for (const call of callsOf(entry)) {
      const status = call.status
      // 「准备中」与「运行中」都算「此刻在干什么」：前者是模型刚吐了名字、参数还在路上，
      // 后者是工具真的开跑了。两者都要占用组头那一行，只是文案不同。
      if (status !== 'running' && status !== 'preparing') continue
      const activity = activityOf(call.name)
      const preparing = status === 'preparing'
      live = {
        activity,
        preparing,
        // 准备阶段不解析参数（这会儿参数本来就不完整），只有通用类别才补一句工具名——
        // dsh 的原话是「只有『准备调用工具』在标准模式中追加协议工具名，其他类别不追加」，
        // 因为「准备读取文件 · read」纯属废话。
        //
        // 2026-11-18 起准备中也能显示半截参数（`preparingToolDetail`）：内核把已经收到的
        // 参数原文一起报过来，存在 `argsPreview`（不是 `argsText`——那一格是终稿参数，
        // 界面各处拿它真解析），于是「准备运行命令 · pnpm bu」在工具真的开跑之前就看得见。
        // 一个字段都没读到才退回原来的做法（通用类别补工具名，其他类别空着）。
        detail: preparing
          ? (preparingToolDetail(call.argsPreview ?? '')
            || (activity === 'tools' ? normalizeDetail(call.name) : ''))
          : liveToolDetail(call.name, call.argsText),
      }
    }
  }
  return live
}

/** 数一数这一组里的工具调用各属哪一类（对照 dsh 的 processActivity，process-activity.ts:94-128）。 */
function countActivities(
  entries: readonly TranscriptEntry[],
  indexes: readonly number[],
): ActivityCount[] {
  const counts = new Map<ProcessActivity, number>()
  for (const index of indexes) {
    const entry = entries[index]
    if (entry === undefined || entry.kind !== 'tool') continue
    for (const call of callsOf(entry)) {
      // 被中止的调用不算「已完成的活动类别」：它们单列进 StepGroup.aborted（F-48 B2-3）。
      if (call.status === 'aborted') continue
      const kind = activityOf(call.name)
      counts.set(kind, (counts.get(kind) ?? 0) + 1)
    }
  }
  // Map 保持插入顺序，sort 是稳定排序：同次数时留下的是「第一次出现」的先后，
  // 与 dsh 的类别排名口径一致（process-activity.ts:124）
  return [...counts]
    .map(([kind, count]) => ({ kind, count }))
    .sort((left, right) => right.count - left.count)
}

/**
 * 数一数这一组里失败的调用有几条（口径见 {@link StepGroup.failures}）。
 *
 * @param entries 当前 transcript
 * @param indexes 这一组占的条目下标
 */
function countFailures(
  entries: readonly TranscriptEntry[],
  indexes: readonly number[],
): number {
  let failures = 0
  for (const index of indexes) {
    const entry = entries[index]
    if (entry === undefined || entry.kind !== 'tool') continue
    // 子调用的失败也要报：脚本里一次 sdk.bash() 挂了，组头就该亮失败数。
    for (const call of callsOf(entry)) if (call.status === 'failed') failures += 1
  }
  return failures
}

/** 数一数这一组里被中止的调用有几条（口径见 {@link StepGroup.aborted}）。 */
function countAborted(
  entries: readonly TranscriptEntry[],
  indexes: readonly number[],
): number {
  let aborted = 0
  for (const index of indexes) {
    const entry = entries[index]
    if (entry === undefined || entry.kind !== 'tool') continue
    for (const call of callsOf(entry)) if (call.status === 'aborted') aborted += 1
  }
  return aborted
}

/**
 * 把一轮一轮的条目切成阶段组。
 *
 * @param entries 当前 transcript（含直播尾，负 id）
 * @param rounds 轮次划分（见 turn-timing.ts 的 roundInfos）
 * @param isRunning 这一轮还在跑吗（口径与 ChatView 的 RoundFold.running 一致）
 * @param settledOnly 只给「已收尾的轮」分组（对照 dsh 的 `stepGrouping: 'history'`，
 *   ChatGroupSeat.tsx:143-144）。详细档用它：**运行中的那轮直接摊开、历史轮才折**——
 *   那一档要的是「看细节」，而正在跑的那一轮细节本来就该摊着。
 * @returns 组列表与两张查找表；没有任何过程条目时 groups 为空
 */
export function groupSteps(
  entries: readonly TranscriptEntry[],
  rounds: readonly RoundInfo[],
  isRunning: (roundIndex: number) => boolean,
  settledOnly = false,
): StepGrouping {
  const groups: StepGroup[] = []
  for (const round of rounds) {
    // 只给历史轮分组：运行中的那一轮整轮摊开，连组头都不画
    if (settledOnly && isRunning(round.index)) continue
    /** 当前组的条目下标（收口时一次性结算成 StepGroup）。 */
    let pending: number[] = []
    let seq = 0
    /** 收口：把 pending 结算成一组，closed 说明这段内容后面还有没有东西。 */
    const flush = (closed: boolean): void => {
      const first = pending[0]
      const last = pending[pending.length - 1]
      if (first === undefined || last === undefined) return
      // 封组边界（system / plan / subagent / 正文等）撞上来时，pending 里可能还有工具在跑：
      // 这时不能把组口成「已…」并丢掉运行中详情（F-48 B2-3）——组头要留着「正在运行命令」
      // 直到工具落定（groupSteps 每帧重算，落定后同一边界自然收口成 closed）。
      const live = runningTool(entries, pending)
      const effectiveClosed = closed && live === undefined
      const group: StepGroup = {
        roundIndex: round.index,
        seq,
        startIndex: first,
        endIndex: last,
        size: pending.length,
        members: [...pending],
        counts: countActivities(entries, pending),
        failures: countFailures(entries, pending),
        aborted: countAborted(entries, pending),
        closed: effectiveClosed,
      }
      // 已结束的组不带实时类别与详情：dsh 的组收口时会把 running 与 detail 一起清空
      // （conversation-nodes/README.zh.md:310），组头随后改用聚合文案。
      if (!effectiveClosed) {
        if (live !== undefined) {
          group.running = live.activity
          if (live.preparing) group.preparing = true
          if (live.detail !== '') group.runningDetail = live.detail
        } else {
          // 组里没有跑着的工具：此刻的进展就是还在流式的思考（见 liveReasoningDetail 的注释）。
          // 这条兜底 2026-11-18 补回，之前那个 else 是空的——屏幕上一句「正在分析请求」到底了。
          const detail = liveReasoningDetail(entries, pending)
          if (detail !== '') group.runningDetail = detail
        }
      }
      groups.push(group)
      seq += 1
      pending = []
    }
    for (let at = round.startIndex + 1; at <= round.endIndex; at += 1) {
      const entry = entries[at]
      if (entry === undefined) continue
      // 思考、工具、以及「调工具之前的那句前言」都是这一阶段的内容，一起进组
      //（2026-11-07 改回 dsh 口径，见模块头）。顺序按出现顺序原样保留：模型先想、再交代、
      // 再调，组体展开时读到的也是这个顺序。
      // 过程正文（entry.process）为什么也进组：它是「接下来要干什么」，不是阶段收尾。
      // 让它封组的话，模型每调一次工具就切出一组，屏幕就成了「组头 + 大字正文」的节拍器
      // ——用户 2026-11-07 的报障就是这个。dsh 的模型把同类的话写在 reasoning 通道，
      // 所以那边天然只有「思考行 + 工具行」；这边靠这个标记把观感对齐。
      if (
        entry.kind === 'tool'
        || entry.kind === 'thinking'
        || (entry.kind === 'text' && entry.process === true)
      ) {
        pending.push(at)
        continue
      }
      // 下面这几种都是**独立节点**：封掉前面的组，自己不进组。
      // - 定稿正文：这一阶段到此收口（dsh 的 reply 分支）。直播尾的 text 同样是收口信号——
      //   模型开始写正文，就说明前一段工具活干完了；**带 process 标记的除外**，那种已经在
      //   上面那条分支里进了组（它后面紧跟工具调用，是前言不是收尾）；
      // - 计划卡：审批流的一部分（「等你点批准」）；
      // - user：轮中途插话（steering），它是这一轮里一个真实的边界；
      // - turn-end / turn-max-tokens：轮尾标记与长度上限提示，都是轮级的独立事件；
      // - model-retry：模型重试。它是二级分组的边界，但**整轮折叠仍然包含它**
      //   （dsh 的原话：「二级分组把模型重试视为分隔节点，但整轮折叠仍包含重试行」）——
      //   所以它只在这里当边界，不进 `round-fold.tsx` 的 `TURN_INDEPENDENT`。
      if (
        entry.kind === 'text'
        || entry.kind === 'plan'
        || entry.kind === 'user'
        || entry.kind === 'turn-end'
        || entry.kind === 'turn-max-tokens'
        || entry.kind === 'model-retry'
        // 子代理卡是独立条目（一行可见的队友卡）：它不进组但必须封组，否则阶段组的
        // members 会跨过它，座位按组头一次铺完时卡片会被排到其后过程行之后（F-46）。
        || entry.kind === 'subagent'
      ) {
        flush(true)
        continue
      }
      // system：**封组**，自己不进组。
      //
      // 原来这里既不进组也不封组（「拿它当边界会切出莫名其妙的空组」）——但空组本来就不会
      // 产生（flush 在 pending 为空时直接返回）。不封组的真实代价是：组员一旦按 entries 区间
      // 取，夹在中间的 system 行会被算进组体、随组头一起收起，而错误提示恰恰是最不该折的。
      // 现在组员按实际收进组的条目结算（见 StepGroup.members），封组是为了让这些独立行
      // 待在原来的位置上，不被排到整组之后。
      if (entry.kind === 'system') {
        flush(true)
        continue
      }
      // 系统提示卡与上下文注入卡：**不进组、但封组**，与 system 同一条路
      //（口径与理由见本文件上面那段「在分组器里的待遇」注释）。
      if (entry.kind === 'system-prompt' || entry.kind === 'context-injection' || entry.kind === 'world-state') {
        flush(true)
        continue
      }
    }
    // 尾组：这一轮收尾了才成「已结束」的组；还在跑的那一轮尾组照样成组，但 closed=false。
    //
    // 为什么要这个区分（2026-11-06 报障：标准档与紧凑档逐像素相同）：组头的实时详情
    // （「正在运行命令 · pnpm build」）只在 closed=false 时写进 StepGroup，也只在
    // closed=false 时被 step-group-row 画出来。以前这里一律丢弃尾组，于是「跑动中的组」
    // 根本不存在，liveDetail 这个档位开关没有任何可见效果。
    //
    // 为什么**一条也成组**（2026-11-10 对齐 dsh，原来要求两条以上）：dsh 的分组器是首条
    // 过程节点就建组（conversation-nodes/process-groups.ts:147-165 的 `pending.push` 与
    // `flush` 都没有条数门槛），组头因此从这一阶段的第一条内容出现时就在。
    // 原来「一条不成组」的理由是「只剩一句『正在分析请求』压住唯一一行内容」，但那条理由
    // 在 2026-11-10 之后站不住了：组头现在常驻实时详情与扫光，本身就是「现在在干什么」的
    // 读数；而且**组身份**改成按首行派生之后，组在这一刻出现/消失会让下面所有组的位置
    // 抖动一次——一条就成组，反而让「这一阶段」从第一眼起就是稳定的一个盒子。
    if (isRunning(round.index)) {
      flush(false)
    } else {
      // 定稿的轮：尾组照旧收口（closed=true）——组头只报聚合类别与条数，行为一个字没变。
      flush(true)
    }
  }
  const headAt = new Map<number, StepGroup>()
  const at = new Map<number, StepGroup>()
  for (const group of groups) {
    const head = group.members[0]
    if (head === undefined) continue
    headAt.set(head, group)
    for (const index of group.members) at.set(index, group)
  }
  return { groups, headAt, at }
}
