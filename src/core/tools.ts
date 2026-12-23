/**
 * 工具契约：与 dsh 工具行同构（name/description/JSONSchema/run），外加
 * 个人版的风险分级 `risk`——read 自动放行，write/exec 必须过审批卡。
 *
 * @module dsc/core/tools
 */
import { isAbsolute, resolve } from 'node:path'
import type { DiffHunk } from './diff-text.js'

export type ToolRisk = 'read' | 'write' | 'exec'

/** 一次成功的落盘类调用（write / edit）对单个文件造成的实际改动。 */
export interface FileChangeSummary {
  /** 文件绝对路径。 */
  path: string
  /** 新增行数。 */
  added: number
  /** 删除行数。 */
  removed: number
  /** 算好的 unified 差异段（diff-text 的产物，逐行带新旧行号）。 */
  hunks: DiffHunk[]
  /** true = hunks 超出行数上限被砍过（界面据此提示「只显示前一部分」）。 */
  truncated?: boolean
  /** `added` = 新建文件（改前不存在）；`modified` = 改已有文件。 */
  status: 'added' | 'modified'
  /**
   * 改之前的全文，**只活在内存**：循环拿它给回合基线记账（见 Session.recordTurnChange），
   * 落盘与 `tool/changes` 事件都会剥掉——jsonl 和快照里只留 hunks。
   */
  baseline?: string
}

/**
 * 剥掉 `baseline` 内存字段，得到可落盘 / 可进事件的干净摘要。
 * 事件与 jsonl 里只该有 hunks（改前全文是回合基线记账专用的，带着走会把快照撑爆）。
 */
export function stripBaseline(change: FileChangeSummary): FileChangeSummary {
  const { baseline: _baseline, ...rest } = change
  return rest
}

export interface ToolContext {
  cwd: string
  signal: AbortSignal
  /**
   * 发起这次调用的会话身份（meta.id / jsonl 路径）。工具生成的后续产物——后台作业
   * 完成通知这类——按它归属投递（0.6.48 常驻多 agent：不能再看「当前查看的会话」）。
   */
  sessionId: string
  sessionPath: string
  /**
   * 发起这次调用的队友身份。子智能体插件替队友转发团队类工具（team_task）时塞进来，
   * 工具按它署名（任务板认领人、信箱回信）；主会话的调用没有这一项，按「lead」对待。
   * `sessionId` 是这次调用归属的会话（队友 = 派它的那个会话），任务板按它分块，
   * 不看「当前查看的会话」——后台队友跑着的时候用户可能已经切走了。
   */
  caller?: { name: string; depth: number; background: boolean; sessionId?: string }
  /**
   * 这次顶层调用自己的 callId。
   *
   * 谁用：会「在内部再调工具」的工具（如今只有 PTC 的 run_code）。它把这个 id 当父指针，
   * 让界面把脚本里的每次 sdk.xxx() 收进这张卡里，而不是平铺成十几行独立的工具卡
   * （dsh 的 run_code 卡就是这么画嵌套调用的）。
   */
  callId?: string
  /**
   * 本次请求实际路由的模型上下文窗口（token；来自 `LlmRoute.contextWindow`）。
   * 工具结果预算按它收紧——必须跟本次真实路由走，不能拿当前查看会话的模型，
   * 否则队友工牌指定小窗口模型时会被按父会话的大窗口放行。缺省 = 未知。
   */
  contextWindow?: number
}

/**
 * 一次工具调用的呈现数据（可选）。
 *
 * 谁写：① dsh 兼容层——它把 dsh 工具的 presentCall / presentResult / presentationMeta
 * 的产物塞进来（形状见 `core/dsh-compat/presentation.ts`）；② Pneuma 自己的工具也开始写
 * （`web_search` 交 `card: 'web'` 的来源清单）。后者不是「借 dsh 的词汇」，而是这条槽在宿主里
 * 已经通到底了：落盘、刷新会话后的重放、按 callId 缝回工具卡都是现成的。
 * 谁读：适配层把它缝到工具卡上（`ToolCallView.presentation`），界面按 `card` 标签
 * 挑渲染形态；没认出来的卡片不至于丢数据，界面回落通用工具卡。
 *
 * 为什么放在核心契约而不是兼容层：它是「工具能对界面说什么」的一个槽；词汇（六种卡片）
 * 属于 dsh 兼容层，槽本身不属于。
 *
 * **脱敏**：这个槽里的字符串不经过工具结果那条观察者链（`session-core/loop.ts` 的
 * `guards.observe`），却照样落进会话日志——写它的工具要自己保证不带凭据
 * （`web-search` 每个字段都过了 `core/secrets.ts` 的 `redact`）。
 */
export interface ToolPresentation {
  /** 调用阶段的卡片（还没跑完时长什么样）。 */
  call?: unknown
  /** 完成阶段的卡片（跑完长什么样）。 */
  result?: unknown
  /** 可重放的展示投影（dsh 用它重建卡片，故必须是与值无关的纯数据）。 */
  meta?: unknown
}

/** 工具输出：纯文本，或文本 + 附带图像（data URL；需端点支持视觉）。 */
export interface ToolOutput {
  text: string
  images?: string[]
  /** 给界面的卡片数据（dsh 插件才有；见 {@link ToolPresentation}）。 */
  presentation?: ToolPresentation
  /**
   * 落盘类工具（write / edit）附带的真实改动：循环会把它发成 `tool/changes` 事件、
   * 随工具记录落盘（会话恢复时轮尾「文件已更改」卡据此还原）。执行失败时没有这一项。
   */
  changes?: FileChangeSummary
  /**
   * **一次调用动了多个文件**时的改动清单（PTC 的 `run_code` 就是这种：一段脚本里
   * 可能调了五次 `sdk.write`）。
   *
   * 为什么不能只靠上面那个单值（2026-10-30 报障）：PTC 以前只取工具返回的 `text`，
   * 把 `changes` 连同回合基线一起丢了——用户在那个会话里改了十几个文件，会话底部
   * 一张「文件已更改」卡都没有，非 git 工作区更是完全看不见。
   */
  changesList?: FileChangeSummary[]
}

export interface ToolEntry {
  name: string
  description: string
  /** JSON Schema（OpenAI 协议的 function 参数）。 */
  parameters: Record<string, unknown>
  risk: ToolRisk
  /**
   * 这个工具属于哪些模式（模式名清单）。不写 = 所有模式都能看见它。
   *
   * 用途：模式专属的工具不该在标准模式里冒出来——`run_code` 只属于 PTC 模式，
   * `runtime_api` 只属于创造模式。它不是权限声明：模式白名单里显式写了这个工具名
   * 也能看见它；真正的安全边界在守卫链与审批卡，跟这个字段无关。
   */
  presets?: readonly string[]
  /**
   * 这次调用的超时预算（毫秒）。dsh 插件声明了 `timeoutMs` 时由兼容层填进来；
   * 真正的到点放弃在兼容层的 `run` 里做（协作式：工具自己看 signal 才是真取消）。
   */
  timeoutMs?: number
  /**
   * 这个工具跑起来是在**等人**（提问卡、审批卡这类，人答完才返回）。
   *
   * 只有 PTC 的脚本时限认这一位：等人的时间不算脚本的时间。不声明的话，用户在卡上
   * 想了三分钟，120 秒的脚本时限先把脚本掐死，答案再交回来也没有人接了
   * （2026-10-29 报障：提问卡超时后答了，对话不动）。它不是权限声明，也不影响
   * 单次调用本身的行为——工具自己怎么等、等多久，仍由工具决定。
   */
  waitsForHuman?: boolean
  /**
   * 这次调用能不能与同轮别的工具并行（dsh 的 `isConcurrencySafe(args)`）。
   *
   * 只认明确的 `true`：缺省、抛错、返回非 true 一律当独占（与 dsh 同一口径）。
   * 现在只是把这个事实记下来，循环还没有并行调度器。
   */
  isConcurrencySafe?(args: Record<string, unknown>): boolean
  /**
   * 这个工具是「转调别人」的桥：真名、真实风险与真实参数由它自己报上来。
   *
   * 为什么要有这一位（2026-10-30 用户报障）：`tool_call` 这类桥接工具如果按自己的名字过
   * 守卫链，审批卡上写的是「调用 tool_call」，用户看不出到底要动哪条工具；桥在内部再判一次，
   * 同一个动作就要点两张卡。让桥提前交出目标身份，循环就能**只问一遍**，而模式闸门、安全钩子、
   * 沙箱与审批卡看到的是被调的那条工具的真名、真实风险与真实写目标。
   *
   * 返回 undefined = 认不出目标（名字拼错、参数坏掉）：这时按桥自己判定，一次调用照旧只问一遍。
   * 它只影响「问谁」与「按什么风险排并发」，不改变 `run` 的执行权——桥仍负责真正执行。
   */
  gateAs?(args: Record<string, unknown>, cwd: string): { name: string; risk: ToolRisk; args: Record<string, unknown> } | undefined
  /** 执行并返回给模型的结果；失败时抛错（loop 转成 error 结果）。 */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string | ToolOutput>
}

/**
 * 会把 `command` / `cmd` 参数真正交给 shell 执行的工具名（小写）。
 *
 * 只有这些工具的 `command` 才该进命令策略。别的工具（电脑操作、写文件、MCP 工具……）
 * 多塞一个 `command` 不是「要跑的命令」——按命令判等于让模型用 `ls` 换一次自动放行。
 */
const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set(['bash', 'shell', 'pwsh', 'powershell', 'cmd'])

/**
 * 工具真名 → 真正承载文件目标的参数名。
 *
 * 必须按工具写死，不能按 `file_path / path / target / file` 的通用顺序猜：给 `write`
 * 多塞一个 `file_path` 就能让守卫看到工作区内的假目标，而工具实际写的仍是 `path`。
 */
const TARGET_ARG_NAMES: Readonly<Record<string, string>> = {
  write: 'path',
  edit: 'path',
  read: 'path',
  read_image: 'path',
  glob: 'path',
  grep: 'path',
  ocr_image: 'path',
  lsp: 'file_path',
  ops_inspect_local_file: 'path',
  ops_stat: 'path',
  ops_diff: 'path',
  ops_read_table: 'path',
  ops_read_docx: 'path',
  ops_read_pdf: 'path',
  ops_write_file: 'path',
  ops_edit_file: 'path',
  // 复制 / 移动写的是 to（path 只是源）；守卫链会同时检查源与目标（见 callFacts 的 targets）。
  ops_copy: 'to',
  ops_move: 'to',
  ops_remove: 'path',
  ops_replace: 'path',
  office_create_docx: 'path',
  office_create_xlsx: 'path',
  office_create_pptx: 'path',
  office_edit_docx: 'path',
  office_edit_xlsx: 'path',
  office_edit_pptx: 'path',
}

/**
 * 已知不把参数当文件目标的工具（小写）：模型多塞的 `path` / `file` 不能被当成写目标。
 * 不在两张表里的未知工具（MCP / dsh 外部插件）仍走目标兜底，但目标不参与模式自动放行
 * （见 `hasKnownTargetArg`），免得外部工具被一个多塞的 `path` 骗过计划/免打扰闸门。
 */
const NO_TARGET_TOOL_NAMES: ReadonlySet<string> = new Set([
  'computer',
  'computer_look',
  'terminal',
  'run_code',
  'tool_call',
  'tool_search',
  'tool_describe',
  'browser',
  'browser_look',
  'browser_dock',
  'browser_dock_look',
  // 网络审批的动作载荷是 HTTP 请求，不是文件目标；path/requestPath 不参与写目标推断。
  'network_access',
  'network-access',
  'ask_user',
  'exit_plan_mode',
  'todo_write',
  // 写 ~/.dsc 内部状态或目标不是文件路径的工具：不能按工作区路径判「工作区内写」。
  'skill_write',
  'memory',
  'memory_recall',
  'wiki',
  'learning',
  'plugin_manager',
  'schedule',
  'generate_image',
  'generate_video',
  // 参数是 files 数组，不是单个路径。
  'ops_read_files',
])

/**
 * 这个工具的文件目标参数是不是已知映射（不是未知工具的通用兜底）。
 * 模式闸门的「工作区内写 / 写计划文件」自动放行只认它，避免未知工具靠多塞字段蒙混过关。
 */
export function hasKnownTargetArg(toolName: string): boolean {
  return Object.hasOwn(TARGET_ARG_NAMES, toolName.trim().toLowerCase())
}

/** 从 args 里按指定键取非空字符串路径并绝对化；与 ops/office 工具一致先 trim，避免空白绕过工作区判断。 */
function targetFrom(args: Record<string, unknown>, key: string, cwd: string): string | undefined {
  const value = args[key]
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '') return undefined
  return isAbsolute(text) ? resolve(text) : resolve(cwd, text)
}

/**
 * 从工具参数里认出「这次调用要动哪个目标 / 跑哪条命令」。
 *
 * 必须带上工具真名：各工具用的参数名不一样（write/edit 是 `path`，lsp 是 `file_path`，
 * 命令类是 `command` / `cmd`），按名字取才不会把模型多塞的字段当成事实。
 * 不传工具名的旧调用点（循环与 PTC 把参数递给守卫链）不再猜参数——链上 `gate()`
 * 会按 `toolName` 重算；新代码一律传第三个参数。
 *
 * @param args - 模型给的参数（已 JSON.parse）。
 * @param cwd - 会话工作目录（相对路径按它展开）。
 * @param toolName - 工具真名；缺省时不猜（返回空事实，交给守卫链补齐）。
 * @returns 认出来的绝对写目标、多目标列表与命令原文。`target` 是主目标（复制/移动为 `to`）；
 *   `targets` 只在需要同时检查多个路径时出现：`ops_copy` / `ops_move` 的源与目标，以及
 *   未知工具多候选键冲突时列出的全部候选（此时 `target` 缺省，审批层不得当作「无目标」跳过）。
 */
export function callFacts(
  args: Record<string, unknown>,
  cwd: string,
  toolName?: string,
): { target?: string; targets?: string[]; command?: string } {
  const out: { target?: string; targets?: string[]; command?: string } = {}
  if (toolName === undefined) return out
  const name = toolName.trim().toLowerCase()
  if (name === '') return out
  if (COMMAND_TOOL_NAMES.has(name)) {
    const command = args.command ?? args.cmd
    if (typeof command === 'string' && command.trim() !== '') out.command = command
    return out
  }
  const targetKey = Object.hasOwn(TARGET_ARG_NAMES, name) ? TARGET_ARG_NAMES[name] : undefined
  if (targetKey !== undefined) {
    const target = targetFrom(args, targetKey, cwd)
    if (target !== undefined) out.target = target
    if (name === 'ops_copy' || name === 'ops_move') {
      const source = targetFrom(args, 'path', cwd)
      const all = [...new Set([source, target].filter((item): item is string => item !== undefined))]
      if (all.length > 0) out.targets = all
    }
    return out
  }
  if (NO_TARGET_TOOL_NAMES.has(name)) return out
  // 未知工具（MCP / dsh 外部插件）：保留目标兜底，但 command 一律不猜；
  // 多个候选键同时出现时判不出真实目标（模型多塞一个就能顶掉），此时不猜主目标，
  // 但把所有候选交给下游逐一检查，不能因为「不确定」就让硬地板 / 说明书 / 沙箱全部跳过。
  const candidates = new Set<string>()
  for (const key of ['file_path', 'path', 'target', 'file']) {
    const target = targetFrom(args, key, cwd)
    if (target !== undefined) candidates.add(target)
  }
  if (candidates.size === 1) out.target = [...candidates][0]
  else if (candidates.size > 1) out.targets = [...candidates]
  return out
}

/**
 * 这次调用该按谁的身份过守卫链（{@link ToolEntry.gateAs} 的唯一实现处）。
 *
 * 桥接工具（`tool_call`）报出被调工具的真名、真实风险与真实参数，循环与 PTC 都拿这一份去问；
 * 两种退回情况按桥自己判定，保证一次调用**恰好问一遍**：桥不认（返回 undefined）、桥抛错。
 *
 * @param tool - 模型点名的那个工具（可能是桥）。
 * @param args - 模型给它的参数。
 * @param cwd - 会话工作目录。
 */
export function gateIdentity(
  tool: ToolEntry,
  args: Record<string, unknown>,
  cwd: string,
): { name: string; risk: ToolRisk; args: Record<string, unknown> } {
  try {
    const delegate = tool.gateAs?.(args, cwd)
    if (delegate !== undefined) return delegate
  } catch {
    // 桥自己报不出目标：退回按桥的名字问一遍，不让一个坏钩子断掉整轮
  }
  return { name: tool.name, risk: tool.risk, args }
}

/** 卡片上那行参数摘要的最长字符数（再长就是把整篇正文塞进按钮旁边）。 */
const ARGS_SUMMARY_MAX = 160

/**
 * 把一次工具调用的参数压成一行文字，给审批卡、审计日志这类给人看的地方用。
 *
 * 参数是 JSON.parse 出来的，不会带循环引用，所以这里不需要兜底。
 *
 * @param args - 模型给的参数（已 JSON.parse）。
 * @returns 扁平 JSON 文本，超过 160 字符截断并补省略号
 */
export function argsSummary(args: Record<string, unknown>): string {
  const text = JSON.stringify(args)
  return text.length > ARGS_SUMMARY_MAX ? `${text.slice(0, ARGS_SUMMARY_MAX)}…` : text
}
