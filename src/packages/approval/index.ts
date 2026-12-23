/**
 * approval 插件：provide `approval` 服务——工具执行的裁决引擎 + 审批卡。
 *
 * 一次判定按这个顺序走，前面的层一旦说话，后面的层不再有机会放宽：
 *   1. 硬地板   —— 灾难性命令与关键系统路径，任何权限模式都拒（含完全访问）；
 *   2. 路径护栏 —— 说明书类文件（AGENTS.md、dsc 配置）必须当面确认一次，不许任何自动档代劳；
 *   3. 命令策略 —— 用户前缀规则 + 内置危险模式（`~/.dsc/policy.rules`）；
 *   4. 已给授权 —— 本会话内的同类授权（按会话 id 键控，切会话即失效）；
 *   5. 权限模式 —— readonly / auto-edit / guarded / full-access 的自动放行集；
 *   5.5 审阅者   —— user / auto-review：要问的事先给谁看（复核跑在自动放行**之前**，
 *                   失败直接拒绝，不询问用户）；
 *   6. 人工审批卡 —— 四档决定（这次允许 / 本会话允许 / 永久允许 / 拒绝），超时按拒处理。
 *
 * 两个前置判断插在中间：命中灾难地板白名单的命令免卡放行（地板自己不 return pass，
 * 那样会跳掉 order 20 / 25 的安全钩子，所以免卡这一步落在这里）；没有人能回答审批卡时
 * 直接按拒处理，不白等一次超时——脚本与 CI 场景没人会来点那张卡。
 *
 * 顺序照两家成熟做法：Hermes 的 hardline 与用户 deny 表在 yolo 之前求值
 * （`tools/approval_floors.py:5`），Codex 的命令分段与 `PermissionGrantScope{Turn,Session}`
 * 决定授权档位（`protocol/src/request_permissions.rs:12`）。DSH 的
 * `approval/asked` + `approval/decided` 成对审计也照搬（`user-approval/src/index.ts:215-234`）。
 *
 * 这一整套裁决挂在守卫链的 order 30 上（协作模式那道闸门排在 order 10，先问模式再问审批），
 * 所以循环不必认识「审批」这件事。等卡期间这张卡登记在「正在等人」的表里。
 * 等多久没人答算超时是插件配置（`approval.approvalTimeoutMs`）。
 *
 * @module dsc/plugins/approval
 */
import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import { argsSummary, callFacts, stripBaseline, type ToolEntry } from '@pneuma/runtime/core/tools.js'
import { instructionsText } from '@pneuma/session-core/prompt.js'
import { summarizeChange } from '@pneuma/runtime/core/tools/fs-tools.js'
import { SANDBOX_PERMISSION_EFFECT, readSandboxRequest } from '@pneuma/runtime/core/tools/sandbox-args.js'
import { resolveGuardSession } from '@pneuma/runtime/core/guard-session.js'
import { REJECTED_TOOL_TEXT } from '@pneuma/runtime/core/session.js'
import type { Session } from '@pneuma/runtime/core/session.js'
import { permissionOf, storedPermissions, writePermissions } from '@pneuma/permission-core/permission-scope.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { toolApprovalGuard, type ToolObserver } from '@pneuma/runtime/core/tool-guards.js'
import type { ApprovalPolicy, ApprovalRequestView, ApprovalService } from '@pneuma/runtime/services/types.js'
import type { ApprovalAnswer, ApprovalDecision, ApprovalDiffView, ApprovalEscalationView, ApprovalRequest, ApprovalReviewer, CollaborationMode, PolicySurface, TierOption } from '@pneuma/runtime/contract.js'
import { activeRules, appendRule, classifyCommand, reloadActiveRules } from '@pneuma/runtime/core/command-policy.js'
import { commandDialectOf, guardedHit } from '@pneuma/runtime/core/guarded/index.js'
import { readShellChoice } from '@pneuma/runtime/core/terminal-env.js'
import {
  approvalAllowsCategory,
  canonicalApprovalFromLegacy,
  legacyApprovalFromCanonical,
  normalizeGranularConfig,
} from '@pneuma/runtime/core/security/approval.js'
import { loadSecurityConfig } from '@pneuma/runtime/core/security/config.js'
import {
  ApprovalCache,
  approvalCacheKey,
  approvalCategoryOfAction,
  canonicalApprovalActionOf,
  validateRequestPermissionsArgs,
} from '@pneuma/runtime/core/security/orchestrator.js'
import { PermissionGrantStore } from '@pneuma/runtime/core/security/grants.js'
import type {
  AdditionalPermissionProfile,
  ApprovalCategory,
  AskForApproval,
  FileSystemPermissions,
  GranularApprovalConfig,
  PermissionGrantScope,
  ReviewDecision,
} from '@pneuma/runtime/contract.js'
import {
  AUTO_REVIEW_POLICY,
  environmentMessage,
  parseAutoReviewOutput,
  reviewHistoryMessage,
  type AutoReviewHistoryEntry,
  type AutoReviewRole,
} from '@pneuma/runtime/core/security/auto-review.js'
import type { ToolService } from '@pneuma/runtime/services/types.js'
import { isInsideCwd, isProtectedInstruction, writeHardBlockReason, DSC_HOME } from '@pneuma/runtime/core/path-policy.js'
import { checkManagedCompliance, loadManagedSecurity } from '@pneuma/runtime/core/security/managed.js'
import { audit } from '@pneuma/runtime/core/audit.js'
import { redact } from '@pneuma/runtime/core/secrets.js'
import { callMeaning } from './call-meaning.js'
import { appendUsageRecord } from '@pneuma/runtime/core/usage-log.js'
import { SUMMARY_BANNER } from '@pneuma/runtime/core/compact-anchors.js'
import { REVIEW_FINDINGS_OPEN, TEAMMATE_REPORT_OPEN } from '@pneuma/runtime/core/team-board.js'
import { TODO_REMINDER_TEXT } from '@pneuma/runtime/core/todo-reminder.js'
import { contentText, isContextMessage, type ChatMessage } from '@pneuma/runtime/core/llm.js'

/** 配置键（`~/.dsc/plugins.json` 条目树里 `file` 等于这个名字那一项的 `config`）。 */
const CONFIG_KEY = 'approval'

/** 审批卡等多久没人答就按拒处理（抄 Hermes 的 approvals.timeout 默认 300s）；配置没给时用这个。 */
const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000

/**
 * 取审批卡的等待时限：夹在 10 秒到 1 小时之间（再短一点就来不及答，再长等于不超时）。
 * @param passed - 装配时直接传进来的配置（内核挂载时的第二参数）。
 */
function readTimeout(passed: unknown): number {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const num = Number(raw.approvalTimeoutMs)
  if (!Number.isFinite(num)) return DEFAULT_APPROVAL_TIMEOUT_MS
  return Math.min(Math.max(Math.round(num), 10_000), 3_600_000)
}

/** P3：从插件配置读 granular 开关（缺省 undefined = 未启用细粒度模式）。 */
function readGranularOverride(passed: unknown): Partial<GranularApprovalConfig> | undefined {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const value = raw.granular
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const out: Partial<GranularApprovalConfig> = {}
  for (const key of ['sandboxApproval', 'rules', 'skillApproval', 'requestPermissions', 'mcpElicitations'] as const) {
    if (typeof record[key] === 'boolean') out[key] = record[key]
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** P3：canonical 审批策略显式覆盖（`approvalPolicy`: untrusted / on-request / granular / never）。 */
function readCanonicalApprovalOverride(passed: unknown): AskForApproval | undefined {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const value = raw.approvalPolicy ?? raw.canonicalApproval
  if (value === 'untrusted' || value === 'on-request' || value === 'granular' || value === 'never') return value
  return undefined
}

/** P3：`request_permissions` 工具 / 服务的参数校验（供卡片、工具与直接调用共用）。 */
const REQUEST_PERMISSIONS_NAME = 'request_permissions'
/** 外层 PTC 传输工具名：自动审查不审它，脚本内每次工具调用在 PTC 里逐个审。 */
const RUN_CODE_NAME = 'run_code'

/** 权限模式四档的界面文案（界面画档位按钮时读这份，不再自己抄一份）。 */
const POLICY_OPTIONS: ReadonlyArray<TierOption<ApprovalPolicy>> = [
  { id: 'readonly', label: '仅查看', hint: '只读模式：读类操作放行，写/执行类一律拒绝' },
  { id: 'auto-edit', label: '自动编辑', hint: '工作区内写操作自动放行，其余需审批' },
  { id: 'guarded', label: '自主模式', hint: '普通调用直接放行；明确危险命令弹一次确认' },
  { id: 'full-access', label: '完全访问', hint: '全部工具自动放行，谨慎使用' },
]

/**
 * 审阅者两档的界面文案。这一轴与权限模式正交（参考实现的 `approvals_reviewer`）：
 * 档位决定「哪些事要问」，审阅者决定「要问的事先给谁看」。
 */
const REVIEWER_OPTIONS: ReadonlyArray<TierOption<ApprovalReviewer>> = [
  { id: 'user', label: '本人审阅', hint: '要问的事弹审批卡，等你点' },
  {
    id: 'auto-review',
    label: 'AI 复核',
    hint: '每个调用先给模型判官看：放行就直接过，拒绝时再落回你的审批卡，审查失败直接拒绝',
  },
]

/** 写类工具里「目标在工作区内就能自动放行」的那几个。 */
const PATH_WRITE_TOOLS = new Set(['write', 'edit'])

/** 有「将做的改动」可推演的工具：内置 write/edit + ops 的写类六件。 */
const DIFF_PREVIEW_TOOLS = new Set([
  'write',
  'edit',
  'ops_write_file',
  'ops_edit_file',
  'ops_replace',
  'ops_copy',
  'ops_move',
  'ops_remove',
])

/**
 * 把「改前 → 改后」折成卡片要的那份差异：走 summarizeChange 同一套算法截断，
 * hunks 的文本过一遍遮红（摊到卡上的是文件内容，可能带密钥）。
 */
function diffViewOf(
  abs: string,
  before: string,
  after: string,
  options: { status?: 'added' | 'modified' | 'deleted'; fellBack?: boolean; mismatch?: ApprovalDiffView['mismatch'] } = {},
): ApprovalDiffView {
  const changes = summarizeChange(abs, before, after)
  // 内容一致（覆盖写了个寂寞）也给一份空 diff：卡片上「不会有实际改动」比「没有信息」好。
  const clean =
    changes === undefined
      ? { path: abs, added: 0, removed: 0, hunks: [], status: options.status ?? ('modified' as const) }
      : { ...stripBaseline(changes), ...(options.status === undefined ? {} : { status: options.status }) }
  return {
    ...clean,
    // hunks 的行文本会摊到卡上：密钥形状的字符串过一遍遮红，别让审批动作本身泄密
    hunks: clean.hunks.map((hunk) => ({
      ...hunk,
      lines: hunk.lines.map((line) => ({ ...line, text: redact(line.text) })),
    })),
    ...(options.fellBack === true ? { fellBack: true } : {}),
    ...(options.mismatch === undefined ? {} : { mismatch: options.mismatch }),
  }
}

/** 参数里的路径收成绝对路径（先 trim，与工具和守卫链口径一致）；相对路径没有 cwd 就不猜（返回 null）。 */
function targetOf(raw: string, cwd: string | undefined): string | null {
  const text = raw.trim()
  if (text === '') return null
  if (isAbsolute(text)) return text
  if (cwd === undefined || cwd === '') return null
  return resolve(cwd, text)
}

/**
 * ops_edit_file 的参数推演：每处 oldText 都必须在**同一份原始内容**里恰好出现一次，
 * 且各处区间互不重叠（worker 的契约就是这么写的）。
 *
 * @returns 改后的全文；对不上时给 mismatch 与「oldText→newText」的参数差异
 */
function applyOpsEdits(
  before: string,
  edits: readonly { oldText: string; newText: string }[],
): { after: string } | { mismatch: 'missing' | 'ambiguous'; firstOld: string; firstNew: string } {
  const ranges: { start: number; end: number; newText: string }[] = []
  for (const edit of edits) {
    const at = before.indexOf(edit.oldText)
    // 报的是**出错的那一处**，不是第一处：卡片上贴别的替换会误导用户判断。
    if (at < 0) return { mismatch: 'missing', firstOld: edit.oldText, firstNew: edit.newText }
    if (before.indexOf(edit.oldText, at + 1) >= 0) {
      return { mismatch: 'ambiguous', firstOld: edit.oldText, firstNew: edit.newText }
    }
    ranges.push({ start: at, end: at + edit.oldText.length, newText: edit.newText })
  }
  ranges.sort((left, right) => left.start - right.start)
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index]!.start < ranges[index - 1]!.end) {
      const overlapped = edits[index] ?? edits[0]!
      return { mismatch: 'ambiguous', firstOld: overlapped.oldText, firstNew: overlapped.newText }
    }
  }
  let after = before
  for (const range of [...ranges].reverse()) {
    after = after.slice(0, range.start) + range.newText + after.slice(range.end)
  }
  return { after }
}

/**
 * 审批卡的「将做的改动」（codex 审批弹窗内嵌 diff 的同位能力）：读盘上现值、
 * 按工具语义推演写后的全文、走 summarizeChange 同一套算法截断。
 *
 * 覆盖内置 write/edit，以及 ops 的写类六件：
 *   - `ops_write_file` 同 write；`ops_edit_file` 把 edits 依次套到同一份原文上；
 *   - `ops_replace` 只推演「path 是文件」那种（目录要先扫盘，弹卡前不做）；
 *   - `ops_copy` / `ops_move` 推演目标是 `to`（源内容 → 空白目标，卡片按「新增」画）；
 *   - `ops_remove` 推演成整篇删除（status `deleted`）。
 *
 * 三种降级：盘上读不到（工作区外 / 文件还不存在）→ 整写从空串、编辑用参数差异，
 * 标 `fellBack`；编辑的 old 对不上盘（missing / 多处 / 重叠）→ 执行必然失败，给参数
 * 差异并标 `mismatch`；完全算不出（参数不齐、目录替换、源文件读不到）→ null，
 * 卡片回到只有参数摘要的常态。
 */
export async function approvalDiffOf(request: ApprovalRequest): Promise<ApprovalDiffView | null> {
  const name = request.gateToolName ?? request.toolName
  if (!DIFF_PREVIEW_TOOLS.has(name)) return null
  const args = request.args ?? {}
  const rawPath = typeof args.path === 'string' ? args.path : ''
  const rawTo = typeof args.to === 'string' ? args.to : ''
  const destTool = name === 'ops_copy' || name === 'ops_move'
  const target = destTool ? rawTo : rawPath
  const abs = targetOf(target, request.cwd)
  if (abs === null) return null

  // ops_copy / ops_move：写的是 to，源内容从 path 读。
  if (destTool) {
    const source = targetOf(rawPath, request.cwd)
    if (source === null) return null
    const content = await fsp.readFile(source, 'utf8').catch(() => null)
    if (content === null) return null
    const existing = await fsp.readFile(abs, 'utf8').catch(() => null)
    if (existing !== null) return null
    return diffViewOf(abs, '', content, { status: 'added' })
  }

  const read = await fsp.readFile(abs, 'utf8').catch(() => null)

  if (name === 'write' || name === 'ops_write_file') {
    const content = typeof args.content === 'string' ? args.content : null
    if (content === null) return null
    return diffViewOf(abs, read ?? '', content, { fellBack: read === null })
  }

  if (name === 'edit') {
    const oldText = typeof args.old === 'string' ? args.old : null
    const newText = typeof args.new === 'string' ? args.new : null
    if (oldText === null || newText === null) return null
    if (read === null) return diffViewOf(abs, oldText, newText, { fellBack: true })
    const at = read.indexOf(oldText)
    if (at < 0) return diffViewOf(abs, oldText, newText, { mismatch: 'missing' })
    if (read.indexOf(oldText, at + 1) >= 0) return diffViewOf(abs, oldText, newText, { mismatch: 'ambiguous' })
    return diffViewOf(abs, read, read.slice(0, at) + newText + read.slice(at + oldText.length))
  }

  if (name === 'ops_edit_file') {
    const rawEdits = Array.isArray(args.edits) ? args.edits : []
    const edits = rawEdits
      .map((entry) => (entry !== null && typeof entry === 'object' ? entry : {}))
      .map((entry) => ({
        oldText: typeof (entry as Record<string, unknown>)['oldText'] === 'string' ? String((entry as Record<string, unknown>)['oldText']) : '',
        newText: typeof (entry as Record<string, unknown>)['newText'] === 'string' ? String((entry as Record<string, unknown>)['newText']) : '',
      }))
    if (edits.length === 0 || edits.some((edit) => edit.oldText === '')) return null
    if (read === null) {
      const first = edits[0]!
      return diffViewOf(abs, first.oldText, first.newText, { fellBack: true })
    }
    const applied = applyOpsEdits(read, edits)
    if ('mismatch' in applied) {
      return diffViewOf(abs, applied.firstOld, applied.firstNew, { mismatch: applied.mismatch })
    }
    return diffViewOf(abs, read, applied.after)
  }

  if (name === 'ops_replace') {
    const pattern = typeof args.pattern === 'string' ? args.pattern : ''
    const replacement = typeof args.replacement === 'string' ? args.replacement : ''
    if (pattern === '' || read === null) return null
    const info = await fsp.stat(abs).catch(() => null)
    if (info === null || !info.isFile()) return null
    return diffViewOf(abs, read, read.split(pattern).join(replacement))
  }

  // ops_remove：整篇删除。
  if (read === null) return null
  return diffViewOf(abs, read, '', { status: 'deleted' })
}

/** 一张卡允许出现的授权档位。 */
type GrantScope = 'once' | 'session' | 'always'

/** 风险档位：给审批卡上色，也决定 AI 审查能不能替用户做主。 */
type RiskLevel = 'low' | 'medium' | 'high' | 'critical'

/** 复核请求里一条历史的来源角色（与 dsh auto-review 同一套五档）。 */
export type ReviewRole = AutoReviewRole

/** 一条历史：用户消息、历史工具调用、工具定义（dsh 同款三种形状）。 */
export type ReviewEntry = AutoReviewHistoryEntry

/**
 * 每个会话已经展示过的工具定义（会话对象 → mode+工具名 → schema）。
 *
 * 为什么要记：判官的消息要「一次评审是上一次的超集」才吃得到前缀缓存。工具定义如果
 * 每次都从注册表现算，插件热更新改了描述，前面整段历史就跟着变，缓存全断。第一眼
 * 算出来的那份固定下来，之后再评审都用它（dsh 的 `ShownSchemas` 是同一思路）。
 */
const schemaMemory = new WeakMap<object, Map<string, { description: string; parameters: Record<string, unknown> }>>()
/** 项目规则按会话首次快照固定，避免中途编辑 AGENTS.md 打断审查前缀缓存。 */
const rulesMemory = new WeakMap<object, string>()

/** 把 JSON 规范化成稳定字符串（键排序）：用来判断「是不是同一次调用」。 */
function canonJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const body = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonJson(record[key])}`)
      .join(',')
    return `{${body}}`
  }
  return JSON.stringify(value) ?? String(value)
}

/** 日志里那串参数与本次请求是不是同一次调用（解析不了就当不是）。 */
function sameArguments(raw: string, wanted: string): boolean {
  try {
    return canonJson(JSON.parse(raw)) === wanted
  } catch {
    return false
  }
}

/**
 * 这条 user 消息是谁写的：真人指令，还是程序注入的事实/摘要。
 *
 * 判据放在审批层而不是存储层，是因为存储层只关心「界面上算不算一轮」，这里关心的是
 * 「能不能拿来授权」——后者更窄。
 */
function reviewRoleOf(message: ChatMessage, childAgent: boolean): ReviewRole | null {
  const text = contentText(message.content).trim()
  if (text === '') return null
  if (isContextMessage(message)) return 'fact'
  if (message.origin === 'notice') return 'fact'
  if (text === TODO_REMINDER_TEXT) return 'fact'
  if (text.includes('（本条是程序在每次请求时自动附上的当前环境快照')) return 'fact'
  if (text.startsWith('<external_content source="hook:')) return 'fact'
  if (text.startsWith(TEAMMATE_REPORT_OPEN) || text.startsWith(REVIEW_FINDINGS_OPEN)) return 'fact'
  if (
    text.startsWith('<team-message ') ||
    text.startsWith('<message ') ||
    text.startsWith('<skill_content ') ||
    text.includes('<skill_content ')
  ) {
    return 'fact'
  }
  if (text.startsWith('后台作业 ')) return 'fact'
  if (text.startsWith('（目标自动续跑：')) return 'fact'
  if (text.startsWith(SUMMARY_BANNER)) return 'checkpoint'
  // 子代理会话里没有「面前的用户」：消息要么是派它的父代理写的，要么是程序注入的。
  return childAgent ? 'direct-parent-instruction' : 'user-instruction'
}

/** 项目规则：仓库里的 AGENTS.md / CLAUDE.md 之类；按会话首次快照缓存。 */
function projectRulesOf(session: Session, cwd: string): string {
  const cached = rulesMemory.get(session)
  if (cached !== undefined) return cached
  let text = ''
  if (cwd !== '') {
    try {
      text = instructionsText(cwd, 1_000_000).trim()
    } catch {
      text = ''
    }
  }
  rulesMemory.set(session, text)
  return text
}

/**
 * 判官看到的历史：按 dsh auto-review 的消息形状与角色映射生成。
 *
 * 不裁剪、不截断、不压缩：完整保留历史与参数，超窗由 provider 报错并按审查失败拒绝。
 */
function buildReviewHistory(
  session: Session,
  request: ApprovalRequest,
  context: {
    cwd: string
    childAgent: boolean
    schemaOf: (name: string) => { description: string; parameters: Record<string, unknown> } | null
  },
): ReviewEntry[] {
  const entries: ReviewEntry[] = []
  const rules = projectRulesOf(session, context.cwd)
  if (rules !== '') {
    entries.push({
      kind: 'user-message',
      role: 'constraint',
      source: { kind: 'project-instructions' },
      content: [{ type: 'text', text: rules }],
    })
  }

  const emittedSchemas = new Set<string>()
  const pushSchema = (name: string, mode: 'native' | 'ptc-inner'): void => {
    const key = `${mode}:${name}`
    if (emittedSchemas.has(key)) return
    const schema = context.schemaOf(name)
    if (schema === null) return
    emittedSchemas.add(key)
    entries.push({
      kind: 'tool-schema',
      role: 'fact',
      mode,
      name,
      description: schema.description,
      parameters: schema.parameters,
    })
  }

  const messages = session.messages
  // 本步刚生成的 assistant 消息里，有一个 tool_call 正是这次要审的调用。
  let lastAssistant = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) {
      lastAssistant = i
      break
    }
  }

  const ptcCalls = session.ptcCalls ?? []
  const emittedPtc = new Set<number>()
  const emitPtcAfter = (messageCount: number): void => {
    for (let index = 0; index < ptcCalls.length; index += 1) {
      if (emittedPtc.has(index)) continue
      const call = ptcCalls[index]!
      if (call.afterMessage !== messageCount) continue
      emittedPtc.add(index)
      pushSchema(call.name, 'ptc-inner')
      entries.push({
        kind: 'tool-call',
        role: 'fact',
        mode: 'ptc-inner',
        name: call.name,
        arguments: call.arguments,
      })
    }
  }

  emitPtcAfter(0)
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message.role === 'user') {
      const text = contentText(message.content).trim()
      if (text === '') continue
      const role = reviewRoleOf(message, context.childAgent)
      if (role === null) continue
      const contextMessage = isContextMessage(message)
      entries.push({
        kind: 'user-message',
        role,
        source: {
          kind: message.origin === 'notice' ? 'notice' : contextMessage ? 'context' : context.childAgent ? 'parent' : 'user',
        },
        content: [{ type: 'text', text }],
      })
    } else if (message.role === 'assistant' && message.tool_calls !== undefined) {
      const calls = message.tool_calls
      let skip = -1
      if (index === lastAssistant) {
        const want = canonJson(request.args ?? {})
        for (let i = calls.length - 1; i >= 0; i -= 1) {
          if (sameArguments(calls[i].function.arguments, want)) {
            skip = i
            break
          }
        }
        if (skip < 0) {
          for (let i = calls.length - 1; i >= 0; i -= 1) {
            if (calls[i].function.name === (request.gateToolName ?? request.toolName)) {
              skip = i
              break
            }
          }
        }
      }
      for (let i = 0; i < calls.length; i += 1) {
        if (i === skip) continue
        const call = calls[i]
        pushSchema(call.function.name, 'native')
        entries.push({
          kind: 'tool-call',
          role: 'fact',
          mode: 'native',
          name: call.function.name,
          arguments: call.function.arguments,
        })
      }
    }
    emitPtcAfter(index + 1)
  }
  const pendingMode = request.toolMode ?? 'native'
  const pendingName = request.gateToolName ?? request.toolName
  pushSchema(pendingName, pendingMode)
  entries.push({
    kind: 'tool-call',
    role: 'fact',
    mode: pendingMode,
    name: pendingName,
    arguments: JSON.stringify(request.args ?? {}),
  })
  return entries
}

/** 判官请求的消息：第一条是 ENVIRONMENT，其后每条历史一条 user 消息（dsh 同款布局）。 */
function reviewMessages(entries: readonly ReviewEntry[], cwd: string): ChatMessage[] {
  return [
    { role: 'user', content: environmentMessage(cwd) },
    ...entries.map((entry) => ({ role: 'user' as const, content: reviewHistoryMessage(entry) })),
  ]
}

export const approvalPlugin: Plugin.Object = {
  name: 'approval',
  inject: ['llm', 'session', 'guards', 'surfaces', 'waiting', 'tools'],
  provide: 'approval',
  apply(ctx, passed) {
    /**
     * 三项权限**按会话**读（2026-10-28）：这里不再是进程级变量。
     * 会话没钉过时用偏好里的默认值，并在第一次读时钉进会话（见 core/permission-scope）。
     */
    /** P7：security.json + 受管配置的默认审批轴（旧三旋钮兼容投影）。 */
    const securityDefaults = (): {
      policy?: ApprovalPolicy
      reviewer?: ApprovalReviewer
      approvalPolicy?: AskForApproval
      granular?: Partial<GranularApprovalConfig>
      problems: string[]
    } => {
      const loaded = loadSecurityConfig({ dscHome: DSC_HOME })
      if (loaded.exists && loaded.problems.length > 0) {
        return { policy: 'readonly', reviewer: 'user', problems: loaded.problems }
      }
      const effective = loaded.effective
      const mapped =
        effective.approvalPolicy === undefined
          ? null
          : legacyApprovalFromCanonical(
              effective.approvalPolicy,
              effective.approvalReviewer ?? 'user',
              effective.granular,
            )
      return {
        ...(mapped === null ? {} : { policy: mapped.policy }),
        ...(effective.approvalReviewer !== undefined
          ? { reviewer: effective.approvalReviewer }
          : mapped !== null
            ? { reviewer: mapped.reviewer }
            : {}),
        ...(effective.approvalPolicy === undefined ? {} : { approvalPolicy: effective.approvalPolicy }),
        ...(effective.granular === undefined ? {} : { granular: effective.granular }),
        problems: [],
      }
    }
    const defaultPolicy = (): ApprovalPolicy =>
      securityDefaults().policy ?? ctx.get('settings')?.prefs().defaultPolicy ?? 'guarded'
    /** P4：受管安全要求 + security.json 损坏 fail-closed 检查（审批轴 + 沙箱上下文）。 */
    const managedApprovalViolations = (
      session: Session,
      policy: ApprovalPolicy,
      reviewer: ApprovalReviewer,
    ): string[] => {
      const loaded = loadSecurityConfig({ dscHome: DSC_HOME })
      const violations: string[] = []
      if (loaded.exists && loaded.problems.length > 0) {
        violations.push(`security.json 无效（fail-closed）：${loaded.problems.join('；')}`)
      }
      const state = loaded.managed
      if (!state.present) return violations
      const canonical = canonicalGateOf(policy, reviewer)
      const mapped = canonicalApprovalFromLegacy({ sandbox: 'workspace-write', policy, reviewer })
      const approval: AskForApproval = canonical.enabled ? canonical.approval : mapped.approval
      const sandboxService = ctx.get('sandbox') as
        | {
            readonly mode?: string
            readonly networkAccess?: boolean
            modeForSession?: (sessionId: string) => string
            networkAccessForSession?: (sessionId: string) => boolean
          }
        | undefined
      const storedMode = storedPermissions(session).sandbox
      const sandboxMode =
        storedMode ??
        sandboxService?.modeForSession?.(session.meta.id) ??
        sandboxService?.mode ??
        'danger-full-access'
      const networkAccess =
        sandboxService?.networkAccessForSession !== undefined
          ? sandboxService.networkAccessForSession(session.meta.id)
          : sandboxService === undefined
            ? true
            : sandboxService.networkAccess
      violations.push(
        ...checkManagedCompliance(state, {
          policy,
          reviewer,
          approval,
          sandboxMode: sandboxMode as 'read-only' | 'workspace-write' | 'danger-full-access',
          ...(sandboxService === undefined ? { profile: { type: 'disabled' as const } } : {}),
          networkAccess,
        }),
      )
      return violations
    }
    /**
     * 「要问的事先给谁看」——与权限模式正交的一根轴。
     * `user` = 弹卡等用户点（出厂默认）；`auto-review` = 先给模型判官，拒绝再落人工卡。
     */
    const defaultReviewer = (): ApprovalReviewer =>
      securityDefaults().reviewer ?? ctx.get('settings')?.prefs().defaultReviewer ?? 'user'
    /**
     * 这次判定属于哪个会话：按请求自带的 id/path 找（常驻名册 → 按路径只读加载）。
     * 找不到返回 null——**不回落「用户正看着的会话」**：归属会话被收摊后，回落等于
     * 把用户眼前那条的权限档借给这次请求（P0-8 复发）。调用方按拒处理。
     */
    const ownerOfSession = (session: Session): Session => {
      // 直接由队友会话发起的工具内审批（如 skill_write）按归属会话的权限/模式判；
      // 执行者会话本身仍由 request.executorSessionId/Path 交给自动审查取历史与模型。
      const team = ctx.get('team') as
        | { ownerOfSession?: (sessionId?: string, filePath?: string) => Session | null }
        | undefined
      return team?.ownerOfSession?.(session.meta.id, session.filePath) ?? session
    }
    const sessionOf = (request: { sessionId?: string; sessionPath?: string }): Session | null => {
      const resolved = resolveGuardSession(ctx, request)
      return resolved === null ? null : ownerOfSession(resolved)
    }
    /** 某个会话现在生效的权限模式。 */
    const policyOf = (session: Session): ApprovalPolicy => permissionOf(session, 'policy', defaultPolicy())
    /** 某个会话现在生效的审阅者。 */
    const reviewerOf = (session: Session): ApprovalReviewer => permissionOf(session, 'reviewer', defaultReviewer())
    // 每次弹卡现读：改了等待时限不必重启宿主，下一张卡就用新值。
    const timeoutMs = (): number => readTimeout(passed)
    /** 这次调用是不是出自子代理会话（优先看会话 meta 的 origin，名册只作补充）。 */
    const isChildAgent = (
      request: ApprovalRequest,
      sessionPath = pathOf(request),
      session?: Session,
    ): boolean => {
      if (session?.meta.origin === 'subagent') return true
      // 只读它的 list()：队友的运行记录文件就是子会话的 jsonl 路径。
      const team = (ctx.get('team') ?? ctx.get('subagent')) as { list(): Array<{ file: string }> } | undefined
      if (team === undefined) return false
      try {
        return team.list().some((entry) => entry.file === sessionPath)
      } catch {
        return false
      }
    }
    /**
     * 当前协作模式，只进审批卡的说明文字与审计记录。
     * 听 `dsc/mode-changed` 而不是反过来依赖模式服务：mode 已经依赖 approval（审计要写当时的权限模式），
     * 两头互相依赖在依赖图上就是环。
     */
    let modeForCard: CollaborationMode = 'build'
    /** 本会话内的同类授权：sessionId → 授权键集合。 */
    const sessionGrants = new Map<string, Set<string>>()
    /** P3：增量权限（request_permissions）的 turn/session 授权仓库。 */
    const permissionGrants = new PermissionGrantStore()
    /** P3：审批结果缓存（按会话键控；request_permissions 复用一个 turn 内的批准结果）。 */
    const approvalCache = new ApprovalCache()

    /** 从插件配置推导当前会话的 canonical 审批轴；只有显式配了 granular 或 canonical 策略才启用细粒度门控。 */
    const canonicalGateOf = (
      policy: ApprovalPolicy,
      reviewer: ApprovalReviewer,
    ):
      | { enabled: false }
      | { enabled: true; approval: AskForApproval; granular?: GranularApprovalConfig } => {
      const security = loadSecurityConfig({ dscHome: DSC_HOME })
      const managedConfig =
        security.managed.present && security.managed.problems.length === 0
          ? security.managed.config
          : undefined
      const userConfig = security.config
      // 优先级：受管 > 用户 security.json > 插件配置；受管 granular 整份覆盖，不允许插件补开字段。
      const override =
        managedConfig?.approvalPolicy ?? userConfig.approvalPolicy ?? readCanonicalApprovalOverride(passed)
      const granularOverride =
        managedConfig?.granular !== undefined
          ? managedConfig.granular
          : userConfig.granular !== undefined
            ? userConfig.granular
            : readGranularOverride(passed)
      if (override === undefined && granularOverride === undefined) return { enabled: false }
      const approval = override ?? 'granular'
      const _mapped = canonicalApprovalFromLegacy({ sandbox: 'workspace-write', policy, reviewer })
      void _mapped
      return {
        enabled: true,
        approval,
        ...(granularOverride === undefined ? {} : { granular: normalizeGranularConfig(granularOverride) }),
      }
    }

    /** `request_permissions` 参数对应的缓存键（守卫批准 → 工具 run 复用同一次结论）。
     *  缓存键只含规范化后的 permissions + scope；自由文本 reason 不参与键。 */
    const permissionRequestKeyOf = (sessionId: string, args: Record<string, unknown>): string => {
      const action = canonicalApprovalActionOf({
        toolName: REQUEST_PERMISSIONS_NAME,
        argsSummary: '',
        args: { permissions: args['permissions'], scope: args['scope'] },
        sessionId,
      })
      return approvalCacheKey(sessionId, action, JSON.stringify({ p: args['permissions'], s: args['scope'] }))
    }

    /** 一张挂着等人答的审批卡。0.6.48 起多卡并存（常驻多 agent：后台会话也会弹卡）。 */
    interface PendingCard {
      view: ApprovalRequestView
      grantKey: string
      suggestedRule: string[] | null
      done: (decision: ApprovalDecision, phase?: 'decided' | 'cancelled' | 'timeout') => void
      timer: NodeJS.Timeout
      /** 这个答案是从哪儿点下来的（'app' 宿主界面 / 'web' 手机浏览器）；没人答过时 undefined。 */
      source?: 'app' | 'web'
      /** 这张卡属于哪个会话：授权记账、审计与侧栏状态点都按它归属。 */
      sessionId: string
      /** 答「本会话允许」时要并进本会话可写根的路径；null = 这张卡不带沙箱放宽。 */
      sandboxSessionRoot: string | null
      sessionPath: string
    }
    /** 卡 id → 卡。插入序 = 弹卡序；界面取最老的一张展示。 */
    const pendings = new Map<string, PendingCard>()

    /** 规则文件重新读一遍（写在永久规则之后，让下一条判定立刻看到它）。 */
    const reloadRules = (): void => {
      for (const problem of reloadActiveRules().problems) ctx.emit('dsc/notice', `规则文件：${problem}`)
    }
    reloadRules()

    /** 当前会话 id（授权键与审计都挂在它下面）。 */
    const sessionId = (): string => ctx.session.current().meta.id

    /**
 * 只取一句话（到第一个句号或换行为止）。
 *
 * 沙箱守卫的越界说明里带着「可写根：D:\dsh、D:\dsc\…\tmp\<uuid>」这一长串——那是给
 * 排查用的，摆在卡片上换来的是用户根本读不完的一行字。卡片要的是「哪个路径不在范围内」，
 * 后面那一串留在工具结果里。
 */
function firstSentence(text: string): string {
  const cut = text.search(/[。\n]/)
  return cut < 0 ? text : text.slice(0, cut)
}

/** 把一份增量权限说成卡片/工具结果上的一行中文。 */
function describeAdditionalPermissions(permissions: AdditionalPermissionProfile): string {
  const parts: string[] = []
  if (permissions.network?.enabled === true) parts.push('网络访问')
  else if (permissions.network?.enabled === false) parts.push('保持断网')
  for (const entry of permissions.fileSystem?.entries ?? []) {
    const path = entry.path.kind === 'path' ? entry.path.path : entry.path.value
    const sub = entry.path.subpath === undefined || entry.path.subpath === '' ? '' : `/${entry.path.subpath}`
    parts.push(`${entry.access === 'write' ? '写' : entry.access === 'read' ? '读' : '禁止'} ${path}${sub}`)
  }
  return parts.length === 0 ? '无具体权限' : parts.join('、')
}

/** 这次判定属于哪个会话：请求带了发起方就按发起方（0.6.48 多 agent），否则看当前查看的。 */
    const sidOf = (request: ApprovalRequest): string => request.sessionId ?? sessionId()

    /** 这次判定的会话 jsonl 路径（侧栏状态点的键口径）。 */
    const pathOf = (request: ApprovalRequest): string => request.sessionPath ?? ctx.session.current().filePath

    /**
     * 这次判定的路径基准：请求自带 `cwd` 优先（工具那条路都带着会话目录），
     * 没带就退到**当前会话的目录**。
     *
     * 为什么不再用 `process.cwd()`：目录是会话自己的数据（多工作区并用之后，进程目录
     * 已经没有用户意义）——拿它当基准既会把别的会话的合法目标判成越界，也会让卡片上
     * 那句「工作目录」说谎。
     */
    const baseCwd = (request: ApprovalRequest): string => {
      if (request.cwd !== undefined && request.cwd !== '') return request.cwd
      try {
        return ctx.session.current().meta.cwd
      } catch {
        return ''
      }
    }

    /** 当前查看会话的最老一张挂起卡；没有就 undefined（pendingView/answer 同用它定口径）。 */
    const currentForHere = (): PendingCard | undefined => {
      const here = ctx.session.current().filePath
      for (const card of pendings.values()) {
        if (card.sessionPath === here) return card
      }
      return undefined
    }

    /** 这次调用属于哪个「同类」：同一会话里再出现就不再问的粒度。 */
    function grantKeyOf(toolName: string, suggested: string[] | null, insideCwd: boolean, pathScoped = false): string {
      if (suggested !== null) return `${toolName}:${suggested.join(' ')}`
      if (PATH_WRITE_TOOLS.has(toolName) || pathScoped) return `${toolName}:${insideCwd ? 'inside-cwd' : 'outside-cwd'}`
      return toolName
    }

    /**
     * 现在有没有人能回答审批卡。
     *
     * 有界面入口登记（tui / host-stdio）就以它为准；没有登记时看这一进程是不是终端直连。
     * 两者都没有就是脚本、CI、无头调用——没人能点那张卡，等满超时只是白等 5 分钟。
     */
    const someoneCanAnswer = (): boolean => {
      const ui = ctx.get('interactive')
      if (ui !== undefined) return ui.reachable()
      return process.stdin.isTTY === true
    }

    /** 挂起人工审批卡：等到答案、等到超时、或等到本轮被打断。 */
    const askHuman = (
      request: ApprovalRequest,
      signal: AbortSignal,
      input: {
        reason: string
        risk: RiskLevel
        /** true = 这个 risk 是兜底值，不是判官判出来的；界面显示「风险待确认」。 */
        riskEstimated: boolean
        /**
         * 卡片上那行参数摘要。命令类调用传命令原文——给命令套一层 `{"command":"…"}`
         * 只增加噪音，而这一行本来就是给人读的（审计记的也是同一份）。
         */
        summary: string
        /** 这次调用「要干什么」的中文一句话；null = 认不出来，卡上不画那一行。 */
        meaning: string | null
        suggestedRule: string[] | null
        scopes: GrantScope[]
        /** 这次判定所属会话的权限模式与审阅者（卡面与审计都按它，不再读全局变量）。 */
        policy: ApprovalPolicy
        reviewer: ApprovalReviewer
        /** 这次判定所属会话的协作模式（卡面与审计按它）。 */
        mode: CollaborationMode
        grantKey: string
        hardline: boolean
        /** write/edit 的「将做的改动」；算不出来时 null，卡上就不画。 */
        diff: ApprovalDiffView | null
        /** 模型这次在请求放宽沙箱（走填参数那条路）；没请求就是 null。 */
        escalation: ApprovalEscalationView | null
        /**
         * 「本会话允许」要并进这个会话可写根的绝对路径；null = 这张卡不给 session 档。
         * 为什么只有写类工具能给：命令类调用的写目标静态界定不出来，
         * 给它 session 档等于把一个无法界定的边界永久放宽——宁可不给。
         */
        sandboxSessionRoot: string | null
      },
    ): Promise<ApprovalDecision> =>
      new Promise<ApprovalDecision>((resolveDone) => {
        // 已经中止就是「这一轮已经取消」：这时再登记卡，abort 事件不会补发（EventTarget 语义），
        // 卡要挂满超时才自解，用户看到的是一张没人管的幽灵卡。所以先看信号再决定要不要登记。
        if (signal.aborted) {
          resolveDone('reject')
          return
        }
        // 没人能回答就不弹卡：超时按拒是同一条结论，只是早 300 秒给出，并且理由说清了为什么。
        if (!someoneCanAnswer()) {
          autoLog('auto-deny', request, '当前没有界面能回答审批卡（没有终端界面，也没有桌面客户端），按拒处理')
          resolveDone('reject')
          return
        }
        const id = randomUUID()
        const sid = sidOf(request)
        // 含义与摘要一样可能带密钥形状的文本（computer type 输入、echo sk-…）：两行都要遮红。
        const summary = redact(input.summary)
        const meaning = input.meaning === null ? null : redact(input.meaning)
        const view: ApprovalRequestView = {
          id,
          toolName: request.toolName,
          argsSummary: summary,
          ...(meaning === null ? {} : { meaning }),
          reason: input.reason,
          risk: input.risk,
          ...(input.riskEstimated ? { riskEstimated: true } : {}),
          suggestedRule: input.suggestedRule,
          hardline: input.hardline,
          scopes: input.scopes,
          ...(input.escalation === null ? {} : { escalation: input.escalation }),
          policy: input.policy,
          reviewer: input.reviewer,
          mode: input.mode,
          // 发起会话归属（0.6.49）：卡片是全局渲染的，后台会话的卡弹出来时界面要标得清是谁家的
          sessionPath: pathOf(request),
          ...(input.diff === null ? {} : { diff: input.diff }),
        }
        audit({
          ts: Date.now(),
          kind: 'approval',
          id,
          phase: 'asked',
          tool: request.toolName,
          summary: view.argsSummary,
          reason: input.reason,
          policy: input.policy,
          mode: input.mode,
          sessionId: sid,
          cwd: request.cwd,
        })
        const done = (decision: ApprovalDecision, phase: 'decided' | 'cancelled' | 'timeout' = 'decided'): void => {
          const card = pendings.get(id)
          if (card === undefined) return
          pendings.delete(id)
          // 来源要在清掉挂起之前取出来：下面这行之后这个对象就没人持有了。
          // 超时与被打断没人答过，card.source 还是 undefined，审计里就不写这一栏。
          const source = card.source
          clearTimeout(card.timer)
          ctx.emit('dsc/changed')
          // 卡收了，那个会话要是还在跑回合就回到 working（转录层的状态点跟着翻回来）
          ctx.emit('dsc/agent-status', { sessionId: sid, path: card.sessionPath, state: 'working' })
          audit({
            ts: Date.now(),
            kind: 'approval',
            id,
            phase,
            tool: request.toolName,
            summary: view.argsSummary,
            decision: decision === 'reject' ? (phase === 'decided' ? 'reject' : phase) : decision,
            reason: input.reason,
            policy: input.policy,
            mode: input.mode,
            sessionId: sid,
            ...(source === undefined ? {} : { source }),
          })
          resolveDone(decision)
        }
        const timer = setTimeout(() => done('reject', 'timeout'), timeoutMs())
        pendings.set(id, {
          view,
          grantKey: input.grantKey,
          suggestedRule: input.suggestedRule,
          done,
          timer,
          sessionId: sid,
          sessionPath: pathOf(request),
          sandboxSessionRoot: input.sandboxSessionRoot,
        })
        ctx.emit('dsc/changed')
        // 后台会话的卡也要让侧栏状态点亮起来（当前查看会话的状态走 turnState，转录层会忽略同路径）
        ctx.emit('dsc/agent-status', { sessionId: sid, path: pathOf(request), state: 'awaiting-approval' })
        signal.addEventListener('abort', () => done('reject', 'cancelled'), { once: true })
      })

    /** 自动裁决落一条审计（放行的原因必须写清是谁放的）。 */
    const autoLog = (
      kind: 'auto-allow' | 'auto-deny',
      request: ApprovalRequest,
      reason: string,
      extra: { rule?: string[]; scope?: 'session' | 'always' } = {},
    ): void => {
      const owner = sessionOf(request)
      audit({
        ts: Date.now(),
        kind,
        tool: request.toolName,
        summary: redact(request.argsSummary),
        reason,
        policy: owner === null ? undefined : policyOf(owner),
        mode: ctx.get('mode')?.modeFor(sidOf(request)) ?? modeForCard,
        sessionId: sidOf(request),
        cwd: request.cwd,
        ...extra,
      })
    }

    interface AutoReviewOutcome {
      kind: 'allow' | 'deny' | 'failure' | 'abort'
      risk?: 'low' | 'medium' | 'high'
      reason?: string
      error?: string
    }

    /**
     * dsh 对齐的自动审查：每次受支持调用前用当前会话模型审查一次。
     *
     * 与旧 Guardian 的区别：无预算/无配额/无模板/无模型覆盖/无超时包装/无重试/无历史裁剪；
     * 固定策略、完整保留历史、严格闭集协议；失败直接拒绝（不询问用户、不回落权限档）。
     */
    const autoReview = async (request: ApprovalRequest, signal: AbortSignal): Promise<AutoReviewOutcome> => {
      const toolName = request.gateToolName ?? request.toolName
      try {
        const hasExecutor = request.executorSessionId !== undefined || request.executorSessionPath !== undefined
        const team = ctx.get('team') as
          | { liveSession?: (sessionId?: string, filePath?: string) => Session | null }
          | undefined
        const executor = !hasExecutor
          ? null
          : (team?.liveSession?.(request.executorSessionId, request.executorSessionPath) ??
            resolveGuardSession(ctx, {
              ...(request.executorSessionId === undefined ? {} : { sessionId: request.executorSessionId }),
              ...(request.executorSessionPath === undefined ? {} : { sessionPath: request.executorSessionPath }),
            }))
        const reviewSession = executor ?? sessionOf(request)
        if (reviewSession === null) {
          const error = 'review session is no longer available'
          autoLog('auto-deny', request, `AI 复核失败：${error}`)
          return { kind: 'failure', error }
        }
        const route = ctx.llm.routeForSession(reviewSession, { withOutputCap: false })
        const byName = new Map((ctx.get('tools')?.list() ?? []).map((tool) => [tool.name, tool]))
        let memo = schemaMemory.get(reviewSession)
        if (memo === undefined) {
          memo = new Map()
          schemaMemory.set(reviewSession, memo)
        }
        const schemaOf = (
          name: string,
        ): { description: string; parameters: Record<string, unknown> } | null => {
          const hit = memo.get(name)
          if (hit !== undefined) return hit
          const tool = byName.get(name)
          if (tool === undefined) return null
          const entry = {
            description: tool.description,
            parameters: tool.parameters as Record<string, unknown>,
          }
          memo.set(name, entry)
          return entry
        }
        const history = buildReviewHistory(reviewSession, request, {
          cwd: baseCwd(request),
          // 历史属于执行者会话（队友时是子会话）：角色判定按它的路径，不按父会话路径。
          childAgent: isChildAgent(request, reviewSession.filePath, reviewSession),
          schemaOf,
        })
        const startedAt = Date.now()
        const result = await ctx.llm.stream(
          route.api,
          {
            baseUrl: route.baseUrl,
            apiKey: route.apiKey,
            model: route.model,
            temperature: 0,
            sessionId: reviewSession.meta.id,
            purpose: 'auto-review',
            retryAttempts: 1,
            signal,
            messages: [
              { role: 'system', content: AUTO_REVIEW_POLICY },
              ...reviewMessages(history, baseCwd(request)),
            ],
          },
          { onDelta: () => {} },
        )
        const finishedAt = Date.now()
        // 成本记账（不是预算）：有 usage 就按同一本账记一笔；失败不影响裁决。
        try {
          if (result.usage) {
            appendUsageRecord({
              k: 'judge',
              provider: ctx.llm.providerOf(reviewSession),
              model: route.model,
              i: result.usage.inputTokens,
              o: result.usage.outputTokens,
              ...(result.usage.cacheHitTokens === undefined ? {} : { ch: result.usage.cacheHitTokens }),
              ...(result.usage.cacheMissTokens === undefined ? {} : { cm: result.usage.cacheMissTokens }),
              sid: reviewSession.meta.id,
              lm: finishedAt - startedAt,
            })
          }
        } catch {
          // 记账失败不打断复核
        }
        if (signal.aborted) {
          const error = 'request was aborted during review'
          autoLog('auto-deny', request, `AI 复核被中止：${error}`)
          return { kind: 'abort', error }
        }
        if (result.toolCalls.length > 0) {
          const error = 'reviewer returned tool calls'
          autoLog('auto-deny', request, `AI 复核失败：${error}`)
          return { kind: 'failure', error }
        }
        if (result.finishReason !== 'stop') {
          const error = `reviewer ended with finish reason ${String(result.finishReason)}`
          autoLog('auto-deny', request, `AI 复核失败：${error}`)
          return { kind: 'failure', error }
        }
        let verdict
        try {
          verdict = parseAutoReviewOutput(result.text)
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error)
          autoLog('auto-deny', request, `AI 复核失败：${why}`)
          return { kind: 'failure', error: why }
        }
        if (verdict.decision === 'deny') {
          const why = verdict.reason?.trim() ?? ''
          const said = why === '' ? '判官没给理由' : why
          const label = verdict.risk === 'high' ? 'AI 复核判为高风险' : 'AI 复核判不放行'
          autoLog('auto-deny', request, `${label}（${verdict.risk}）：${said}`)
          return { kind: 'deny', risk: verdict.risk, ...(why === '' ? {} : { reason: why }) }
        }
        autoLog('auto-allow', request, `AI 复核放行（${verdict.risk}）`)
        return { kind: 'allow', risk: verdict.risk }
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error)
        if (signal.aborted) {
          autoLog('auto-deny', request, `AI 复核被中止：${why}`)
          return { kind: 'abort', error: why }
        }
        autoLog('auto-deny', request, `AI 复核失败：${why}`)
        return { kind: 'failure', error: why }
      }
    }

    const service: ApprovalService = {
      get policy() {
        return policyOf(ctx.session.current())
      },

      setPolicy(next) {
        const violations = managedApprovalViolations(ctx.session.current(), next, reviewerOf(ctx.session.current()))
        if (violations.length > 0) throw new Error(`受管安全要求不允许切换权限模式：${violations.join('；')}`)
        writePermissions(ctx.session.current(), { policy: next })
        // 不往对话里写「权限模式切换为…」（2026-10-28 用户报障）：启动时 settings 与
        // permission-presets 会各自按偏好复算一遍，同一组值能被写两三行；而这些值在输入框
        // 那颗旋钮上一直看得见。要留痕的是审计（下一行），不是对话流。用户主动切换的回执
        // 由调用方给：界面走 permission-presets 的那一句，斜杠命令由 commands 自己写。
        audit({
          ts: Date.now(),
          kind: 'mode-change',
          reason: `权限模式 → ${next}`,
          policy: next,
          mode: ctx.get('mode')?.modeFor(sessionId()) ?? modeForCard,
          sessionId: sessionId(),
        })
      },

      get reviewer() {
        return reviewerOf(ctx.session.current())
      },

      reviewerFor(sessionOrId: Session | string, sessionPath?: string) {
        const session =
          typeof sessionOrId === 'string'
            ? resolveGuardSession(ctx, {
                sessionId: sessionOrId,
                ...(sessionPath === undefined ? {} : { sessionPath }),
              })
            : sessionOrId
        return session === null ? undefined : reviewerOf(ownerOfSession(session))
      },

      setReviewer(next) {
        const violations = managedApprovalViolations(ctx.session.current(), policyOf(ctx.session.current()), next)
        if (violations.length > 0) throw new Error(`受管安全要求不允许切换审阅者：${violations.join('；')}`)
        writePermissions(ctx.session.current(), { reviewer: next })
        // 与 setPolicy 同一条理由：这行曾是「新会话一进来就刷四五行」的一半噪声。
        audit({
          ts: Date.now(),
          kind: 'mode-change',
          reason: `审批审阅者 → ${next}`,
          policy: policyOf(ctx.session.current()),
          mode: ctx.get('mode')?.modeFor(sessionId()) ?? modeForCard,
          sessionId: sessionId(),
        })
      },

      async decide(request: ApprovalRequest, signal, options): Promise<ApprovalDecision> {
        const cwd = baseCwd(request)
        // 这个请求所属会话的三项权限：卡面、自动放行与审计都按它，不再读进程级变量。
        const rawSession = resolveGuardSession(ctx, request)
        const session = rawSession === null ? null : ownerOfSession(rawSession)
        // 名册里没了、日志也读不回来：判不出该按哪一档放行，按拒处理并说明会话已结束。
        // 绝不回落「用户正看着的会话」——那会把别人那条的权限档借给这次请求（P0-8 复发）。
        if (session === null) {
          const reason =
            `这次 ${request.toolName} 请求归属的会话已经结束（名册里没有、会话日志也读不回来），` +
            '判不出该按哪一档权限放行，已按拒绝处理。要重试请在还开着的会话里重新发起。'
          audit({
            ts: Date.now(),
            kind: 'auto-deny',
            tool: request.toolName,
            summary: redact(request.argsSummary),
            reason,
            // 不落 `sidOf`：它认不出归属时会退回当前查看的会话，审计就会记到别人头上。
            sessionId: request.sessionId,
            cwd: request.cwd,
          })
          ctx.emit('dsc/notice', reason, undefined, request.sessionPath)
          options?.onRejectReason?.(reason)
          return 'reject'
        }
        // 直接传队友会话 id 的工具内审批（memory / dock-browser / request_permissions 等）
        // 没有显式 executor：从解析结果推断执行者，保证自动审查取队友历史/模型并最终拒绝。
        if (rawSession !== null && rawSession.meta.id !== session.meta.id) {
          request = {
            ...request,
            sessionId: session.meta.id,
            sessionPath: session.filePath,
            ...(request.executorSessionId === undefined
              ? { executorSessionId: rawSession.meta.id, executorSessionPath: rawSession.filePath }
              : {}),
          }
        }
        const policy = permissionOf(session, 'policy', defaultPolicy())
        const reviewer = permissionOf(session, 'reviewer', defaultReviewer())
        // P4：受管安全要求（策略/审阅者不合规或受管配置损坏时 fail-closed，非只读调用直接拒）。
        const managedViolations = managedApprovalViolations(session, policy, reviewer)
        if (managedViolations.length > 0) {
          const why = `受管安全要求拒绝这次调用：${managedViolations.join('；')}`
          autoLog('auto-deny', request, why)
          return 'reject'
        }
        // 卡面写「这次属于哪个模式」：按请求会话取，后台会话的卡不会标成当前视图的模式。
        const cardMode = ctx.get('mode')?.modeFor(session.meta.id) ?? modeForCard
        // 安全钩子可以要求「这一次必须问人」：只要给了这个键（含空串）就跳过所有自动放行档。
        const forceAskPresent = options?.forceAskReason !== undefined
        let forced = options?.forceAskReason?.trim() ?? ''
        if (forceAskPresent && forced === '') forced = '调用方要求人工确认'
        // 展示名可能带前缀（队友审批卡）；认命令 / 目标参数要用真实工具名。
        const gateToolName = request.gateToolName ?? request.toolName
        const facts = callFacts(request.args ?? {}, cwd, gateToolName)
        const target = facts.target ?? null
        // 多目标（ops_copy / ops_move 的源与目标、未知工具多候选键冲突）：全部列出来逐一检查。
        const targets = facts.targets ?? (target === null ? [] : [target])
        const command = facts.command ?? null
        const insideCwd = targets.length > 0 && targets.every((item) => isInsideCwd(cwd, item))
        // 卡片上给人看的两样东西：一行「这次要干什么」，一行命令原文。
        // 命令原文直接当参数摘要用（不再套 JSON 壳），认不出命令时退回原来的摘要。
        const meaning = callMeaning({ toolName: gateToolName, command, target, args: request.args ?? {} })
        const summary = command ?? request.argsSummary
        const verdict = command === null ? null : classifyCommand(command, { rules: activeRules() })
        // P3：canonical 审批动作（审计 / 类别路由 / 缓存共用一份投影）。
        const canonicalAction = canonicalApprovalActionOf(request, {
          ...(target === null ? {} : { target }),
          targets,
          ...(command === null ? {} : { command }),
        })
        // `request_permissions` 工具：不落地执行任何文件/命令操作，只申请增量权限。
        // 必须强制走人工卡（除非 granular 明确禁止 → 自动拒），不能按权限档自动放行。
        let requestPermissionsPayload: {
          permissions: AdditionalPermissionProfile
          scope: PermissionGrantScope
          reason?: string
        } | null = null
        if (gateToolName === REQUEST_PERMISSIONS_NAME) {
          const parsed = validateRequestPermissionsArgs(request.args ?? {})
          if (!parsed.ok) {
            autoLog('auto-deny', request, `request_permissions 参数不合法：${parsed.reason}`)
            return 'reject'
          }
          requestPermissionsPayload = parsed.value
          if (forced === '') {
            const scopeText = parsed.value.scope === 'session' ? '本会话' : '本回合'
            forced =
              `模型请求追加权限（${scopeText}）：` +
              `${parsed.value.reason ?? describeAdditionalPermissions(parsed.value.permissions)}` +
              `（${describeAdditionalPermissions(parsed.value.permissions)}）`
          }
        }
        // 模型这次有没有在请求放宽沙箱（工具参数那条路）。有就摊到卡上，并据此收窄授权档位。
        const request0 = readSandboxRequest(request.args ?? {})
        const escalation: ApprovalEscalationView | null =
          request0.kind === 'ok'
            ? {
                permission: request0.permission,
                scope: request0.scope,
                justification: request0.justification,
                effect: SANDBOX_PERMISSION_EFFECT[request0.permission],
              }
            : null
        // 「本会话允许」要并进可写根的那个路径：只有「留在沙箱内放宽写边界 + 写类工具 + 认得出目标」
        // 三者同时成立才给——命令类没有能静态界定的目标，给它 session 档等于永久放宽一个说不清的边界。
        const sandboxSessionRoot =
          escalation !== null && escalation.permission === 'workspace-write' && target !== null && PATH_WRITE_TOOLS.has(gateToolName)
            ? target
            : null

        // P3：PermissionRequest 生命周期钩子。它只能加严（block → 直接拒；ask → 强制人工卡；
        // note → 写进卡片理由），永远不能替换审批层的自动拒绝或硬地板。
        let hookNote: string | null = null
        const hookService = ctx.get('hooks') as
          | {
              runPermissionRequest?: (input: {
                toolName: string
                toolInput?: Record<string, unknown>
                cwd?: string
                sessionId?: string
                sessionPath?: string
                permissionMode?: string
                signal?: AbortSignal
              }) => Promise<{ action: 'allow' | 'deny' | 'ask' | 'none'; message?: string; source?: string }>
            }
          | undefined
        if (hookService?.runPermissionRequest !== undefined) {
          try {
            const outcome = await hookService.runPermissionRequest({
              toolName: gateToolName,
              toolInput: request.args ?? {},
              cwd,
              sessionId: session.meta.id,
              sessionPath: pathOf(request),
              permissionMode: policy,
              signal,
            })
            if (outcome.action === 'deny') {
              autoLog('auto-deny', request, `PermissionRequest 钩子拒绝：${outcome.message ?? '未说明理由'}`)
              return 'reject'
            }
            if (outcome.action === 'ask' && forced === '') {
              const message = typeof outcome.message === 'string' ? outcome.message.trim() : ''
              forced = message === '' ? 'PermissionRequest 钩子要求人工确认' : message
            }
            if (typeof outcome.message === 'string' && outcome.message.trim() !== '') hookNote = outcome.message.trim()
            if (hookNote !== null && outcome.action === 'none') {
              audit({
                ts: Date.now(),
                kind: 'hook',
                tool: gateToolName,
                summary: redact(request.argsSummary),
                reason: `note｜${hookNote}`,
                rule: [outcome.source ?? 'PermissionRequest'],
                policy,
                mode: cardMode,
                sessionId: session.meta.id,
                cwd,
              })
            }
          } catch (error) {
            const why = error instanceof Error ? error.message : String(error)
            autoLog('auto-deny', request, `PermissionRequest 钩子执行失败，按拒处理：${why}`)
            return 'reject'
          }
        }

        const childCall =
          request.executorSessionId !== undefined && request.executorSessionId !== session.meta.id

        // 只读工具只在 auto-review 下进入审批：dsh 同款，读工具也逐次审查。
        if (request.risk === 'read') {
          const readGate = canonicalGateOf(policy, reviewer)
          const readCategory: ApprovalCategory =
            requestPermissionsPayload !== null
              ? 'request-permissions'
              : gateToolName.startsWith('MCP elicitation')
                ? 'mcp-elicitations'
                : canonicalAction?.kind === 'mcp-tool-call' && canonicalAction.tool === 'elicitation'
                  ? 'mcp-elicitations'
                  : gateToolName === 'skill' || gateToolName.startsWith('skill_') || gateToolName.startsWith('skills_')
                    ? 'skill-approval'
                    : escalation !== null
                      ? 'sandbox-approval'
                      : command !== null
                        ? 'rules'
                        : approvalCategoryOfAction(canonicalAction)
          if (
            readGate.enabled &&
            readGate.approval === 'granular' &&
            !approvalAllowsCategory(readGate.approval, readCategory, readGate.granular)
          ) {
            autoLog('auto-deny', request, `当前细粒度审批策略不允许「${readCategory}」类别发起审批，已自动拒绝`)
            return 'reject'
          }
          if (reviewer !== 'auto-review') {
            if (forced === '') return 'allow-once'
            return askHuman(request, signal, {
              reason: forced,
              risk: 'medium',
              riskEstimated: false,
              summary,
              meaning,
              suggestedRule: null,
              scopes: ['once'],
              policy,
              reviewer,
              mode: cardMode,
              grantKey: `read:${gateToolName}`,
              hardline: false,
              diff: null,
              escalation: null,
              sandboxSessionRoot: null,
            })
          }
          const reviewed = await autoReview(request, signal)
          if (reviewed.kind === 'failure' || reviewed.kind === 'abort') {
            const reason =
              reviewed.kind === 'abort'
                ? `Auto review cancelled: ${reviewed.error ?? 'aborted'}`
                : `Auto review of tool "${gateToolName}" failed; its body was not executed: ${reviewed.error ?? 'unknown error'}`
            options?.onRejectReason?.(reason)
            return 'reject'
          }
          let denied: { reason: string; risk: RiskLevel } | null = null
          if (reviewed.kind === 'deny') {
            const reason = `Auto review denied tool "${gateToolName}"${reviewed.reason === undefined || reviewed.reason === '' ? '' : `: ${reviewed.reason}`}`
            if (options?.reviewDenialIsFinal === true || childCall) {
              options?.onRejectReason?.(reason)
              return 'reject'
            }
            denied = { reason, risk: reviewed.risk ?? 'medium' }
          }
          // 判官放行且没有钩子/调用方要求强制确认时直接过；否则落人工卡（钩子只能加严）。
          if (denied === null && forced === '') return 'allow-once'
          const decision = await askHuman(request, signal, {
            reason: denied?.reason ?? forced,
            risk: denied?.risk ?? 'medium',
            riskEstimated: false,
            summary,
            meaning,
            suggestedRule: null,
            scopes: ['once'],
            policy,
            reviewer,
            mode: cardMode,
            grantKey: `auto-review:read:${gateToolName}`,
            hardline: false,
            diff: null,
            escalation: null,
            sandboxSessionRoot: null,
          })
          return decision
        }

        // 第 1 层：硬地板。灾难性命令与关键系统路径，任何模式都拒，连卡都不弹。
        for (const candidate of targets) {
          const hard = writeHardBlockReason(candidate)
          if (hard !== null) {
            autoLog('auto-deny', request, hard)
            return 'reject'
          }
        }
        if (verdict !== null && verdict.hardline) {
          autoLog('auto-deny', request, `硬地板拒绝：${verdict.reason}`)
          return 'reject'
        }

        // 第 2 层：说明书类文件（AGENTS.md / CLAUDE.md / .cursorrules / dsc 配置）。
        // 模型改自己的规则是最省事的作弊路径，所以这一条压过所有自动档。
        let protectedWhy: string | null = null
        for (const candidate of targets) {
          const why = isProtectedInstruction(candidate, cwd)
          if (why !== null) {
            protectedWhy = why
            break
          }
        }

        // 第 3 层：沙箱边界。沙箱守卫（order 8）对「能问的越界」只 defer，
        // 最后一道落在这里：越过沙箱的事一律跳过所有自动放行，直接弹卡（只给一次）。
        // 必须排在已给授权 / 规则 / 白名单与权限模式之前——否则「完全访问」或一次旧的
        // 会话授权会把沙箱的拒绝吃掉。多目标调用逐个过沙箱，任一目标越界就按越界处理。
        const sandbox = ctx.get('sandbox')
        let fence =
          targets.length === 0
            ? sandbox?.check(undefined, command ?? undefined, cwd, request.sessionPath)
            : undefined
        for (const candidate of targets) {
          const checked = sandbox?.check(candidate, command ?? undefined, cwd, request.sessionPath)
          if (checked === undefined) continue
          if (fence === undefined || !checked.allowed) fence = checked
          if (!checked.allowed) break
        }
        const fenced = fence !== undefined && !fence.allowed

        // 自主模式：确定性危险命令匹配（ZCode guarded 有限文法 + numa 既有危险模式合并）。
        // 命中时跳过所有自动放行/授权/规则/白名单与 AI 复核，只弹一次人工卡。
        const guarded =
          policy === 'guarded' && command !== null
            ? guardedHit(command, commandDialectOf(gateToolName, readShellChoice()))
            : null
        const guardedWhy =
          guarded === null ? null : `危险命令需确认（${guarded.ruleId}）：${guarded.reason}`

        // P3：granular 门控在任何自动审批/AI 复核之前求值，避免 auto-review 绕过类别限制。
        const canonicalGate = canonicalGateOf(policy, reviewer)
        const approvalCategory: ApprovalCategory =
          requestPermissionsPayload !== null
            ? 'request-permissions'
            : gateToolName.startsWith('MCP elicitation')
              ? 'mcp-elicitations'
              : canonicalAction?.kind === 'mcp-tool-call' && canonicalAction.tool === 'elicitation'
                ? 'mcp-elicitations'
                : gateToolName === 'skill' || gateToolName.startsWith('skill_') || gateToolName.startsWith('skills_')
                  ? 'skill-approval'
                  : escalation !== null || fenced
                    ? 'sandbox-approval'
                    : command !== null
                      ? 'rules'
                      : approvalCategoryOfAction(canonicalAction)
        const categoryAllowed =
          !canonicalGate.enabled ||
          approvalAllowsCategory(canonicalGate.approval, approvalCategory, canonicalGate.granular)

        if (reviewer === 'auto-review' && !categoryAllowed) {
          autoLog('auto-deny', request, `当前细粒度审批策略不允许「${approvalCategory}」类别发起审批，已自动拒绝`)
          return 'reject'
        }

        // auto-review：dsh 对齐，每次受支持调用（读工具/写工具/PTC inner）先审一次。
        // 硬地板拒绝在它前面；外层 run_code 不审；判官失败直接拒绝，不询问用户。
        let reviewDenied: { reason: string; risk: RiskLevel } | null = null
        let reviewAllowed = false
        if (reviewer === 'auto-review' && gateToolName !== RUN_CODE_NAME && guardedWhy === null) {
          const reviewed = await autoReview(request, signal)
          if (reviewed.kind === 'failure' || reviewed.kind === 'abort') {
            const reason =
              reviewed.kind === 'abort'
                ? `Auto review cancelled: ${reviewed.error ?? 'aborted'}`
                : `Auto review of tool "${gateToolName}" failed; its body was not executed: ${reviewed.error ?? 'unknown error'}`
            options?.onRejectReason?.(reason)
            return 'reject'
          }
          if (reviewed.kind === 'deny') {
            const reason = `Auto review denied tool "${gateToolName}"${reviewed.reason === undefined || reviewed.reason === '' ? '' : `: ${reviewed.reason}`}`
            if (options?.reviewDenialIsFinal === true || childCall) {
              options?.onRejectReason?.(reason)
              return 'reject'
            }
            reviewDenied = { reason, risk: reviewed.risk ?? 'medium' }
          } else {
            reviewAllowed = true
          }
        }

        // 判官放行即最终授权（dsh auto-review 语义）：它替代的是「要问的事」；
        // 只读档、硬约束（说明书文件、沙箱越界、钩子要求当面确认）仍优先，不能被判官放宽。
        if (
          reviewAllowed &&
          policy !== 'readonly' &&
          protectedWhy === null &&
          forced === '' &&
          !fenced &&
          guardedWhy === null
        ) {
          return 'allow-once'
        }

        // 第 4 层：已给授权。同会话同类动作不再问第二次；永久规则命中 exec 时也在此放行。
        // 0.6.48：按发起调用的会话记账（后台 agent 的授权不看当前查看的会话）。
        const suggested = guardedWhy === null && reviewDenied === null ? (verdict?.prefixRule ?? null) : null
        const grants = sessionGrants.get(sidOf(request))
        // 带文件目标的调用把「工作区内 / 外」并进授权键：对区内 ops_move 的会话授权
        // 不能顺带放行之后源或目标在工作区外的调用（未知写工具同理）。
        const pathScoped = targets.length > 0 && command === null
        const key = grantKeyOf(gateToolName, suggested, insideCwd, pathScoped)
        const grantHit = protectedWhy === null && forced === '' && !fenced && guardedWhy === null && reviewDenied === null && (grants?.has(key) ?? false)
        if (grantHit) {
          autoLog('auto-allow', request, '本会话已允许同类操作', { scope: 'session' })
          return 'allow-once'
        }
        if (
          forced === '' &&
          !fenced &&
          guardedWhy === null &&
          reviewDenied === null &&
          verdict !== null &&
          verdict.decision === 'allow' &&
          verdict.matchedRule !== null &&
          protectedWhy === null
        ) {
          autoLog('auto-allow', request, `规则允许：${verdict.reason}`, { rule: verdict.matchedRule.pattern })
          return 'allow-once'
        }

        // 灾难地板的白名单：地板判过「这条命令不需要有人回答」，但它自己不 return pass
        // （那样会把 order 20 的安全钩子与 order 25 的生命周期钩子一起跳掉），免卡这一步落在审批层。
        // 钩子要求当面看一次（forced）或目标是指明书类文件（protectedWhy）时白名单不生效。
        const floor = ctx.get('approvalFloor')
        if (forced === '' && protectedWhy === null && !fenced && guardedWhy === null && reviewDenied === null && command !== null && floor !== undefined) {
          const prefix = floor.whitelist(command)
          if (prefix !== null) {
            autoLog('auto-allow', request, `命中危险命令硬拦截白名单「${prefix.join(' ')}」，免审批卡`)
            return 'allow-once'
          }
        }

        /** 复核给出的「为什么没自动过」；null = 没跑复核，或复核放行了。要进卡片的理由。 */
        const reviewNote: string | null = reviewDenied?.reason ?? null
        /** 判官这次给的风险档：否决时卡面按它上色。 */
        const reviewRisk: RiskLevel | null = reviewDenied?.risk ?? null
        const reviewRiskEstimated = false

        // 第 4.5 层：外层 run_code 不单独审（对齐 dsh）。脚本在 vm 里拿不到 process / require /
        // 文件系统，唯一出口是 sdk；它调起的每一次工具都在 PTC 里逐个过守卫与审批。
        // 在这里再判一次只能看到整段脚本源码，判不出实际效果，还平白多一次判官请求。
        // 「仅查看」仍拒它：那个模式的字面意思就是什么都别执行。
        if (
          gateToolName === RUN_CODE_NAME &&
          escalation === null &&
          forced === '' &&
          protectedWhy === null &&
          !fenced &&
          policy !== 'readonly'
        ) {
          autoLog('auto-allow', request, '外层 run_code 不单独审：脚本里的每次工具调用在 PTC 里逐个过守卫')
          return 'allow-once'
        }

        // 第 5 层：权限模式自己的裁决（protected 文件不参与，强制走人工卡）。
        if (protectedWhy === null && forced === '' && !fenced && guardedWhy === null) {
          if (policy === 'readonly') {
            if (reviewDenied !== null) {
              autoLog('auto-deny', request, `当前是「仅查看」权限模式，且 AI 复核不放行：${reviewDenied.reason}`)
              return 'reject'
            }
            // 「仅查看」的字面意思就是只读：策略引擎判成 allow 的命令（查看目录、看 git 状态、
            // 管道里只做筛选与格式化）原样放行，只有写与执行类才一律拒。
            // 少了这一条，`Get-ChildItem | Format-Table` 这种纯查看也会被这档拒掉，用户要读代码都没法读。
            if (verdict !== null && verdict.decision === 'allow') {
              autoLog('auto-allow', request, '仅查看模式：只读命令放行')
              return 'allow-once'
            }
            autoLog('auto-deny', request, '当前是「仅查看」权限模式，写与执行类工具一律拒绝')
            return 'reject'
          }
          // 权限档自己会不会放行这一次：返回放行理由，不放行给 null。
          // 单独抽出来是为了让「复核没跑完」能走同一份判断（见下），两处不必各写一遍。
          const policyAutoReason = (): string | null => {
            if (policy === 'full-access') return '当前是「完全访问」权限模式'
            if (policy === 'guarded') return '当前是「自主模式」权限模式'
            if (policy !== 'auto-edit') return null
            // 工作区内免卡还要沙箱同意：沙箱档位是 read-only 时，同一个路径也不许写。
            // 少了这一半，只读档会先被审批放行、再被沙箱拒，模型拿到的是「自动放行失败」。
            const writable = PATH_WRITE_TOOLS.has(gateToolName) && insideCwd && (fence?.allowed ?? true)
            if (writable) return '工作区内的文件改动，按「工作区自动编辑」放行'
            if (verdict !== null && verdict.decision === 'allow') return `只读命令：${verdict.reason}`
            return null
          }
          if (reviewDenied === null) {
            const allowed = policyAutoReason()
            if (allowed !== null) {
              autoLog('auto-allow', request, allowed)
              return 'allow-once'
            }
          }
        }

        // 第 6 层：人工审批卡。钩子要求确认时卡片上的原因就用它，用户才知道这张卡为什么非弹不可。
        if (!categoryAllowed) {
          autoLog('auto-deny', request, `当前细粒度审批策略不允许「${approvalCategory}」类别发起审批，已自动拒绝`)
          return 'reject'
        }
        const baseReason =
          guardedWhy !== null
            ? guardedWhy
            : fenced
            ? `沙箱边界：${firstSentence(fence?.reason ?? '这次调用越界')}（允许这一次就破例执行，沙箱对这一次不再拦）`
            : escalation !== null
              ? `模型请求放宽沙箱（${escalation.effect}）：${escalation.justification}`
              : forced !== ''
                ? forced
                : protectedWhy !== null
                  ? protectedWhy
                  : (verdict?.reason ?? (insideCwd ? '工作区内的改动需要确认' : '工作区外的改动需要确认'))
        // 卡上写「为什么现在才问你」：复核否决或没跑完时以它为准。命令层那句「需要授权」
        // 是兜底说法，用户对着它猜不出是判官不放行还是判官挂了（0.7.1 的实况）。
        const reason =
          reviewNote ?? (hookNote !== null && reviewNote === null ? `${baseReason}（钩子：${hookNote}）` : baseReason)
        const risk: RiskLevel =
          fenced || protectedWhy !== null
            ? 'high'
            : guardedWhy !== null
              ? 'medium'
              : forced !== ''
              ? 'medium'
              : verdict?.decision === 'ask'
                ? 'medium'
                : reviewRisk ?? (insideCwd ? 'low' : 'medium')
        const scopes: GrantScope[] = ['once']
        // 沙箱越界/自主模式危险命中/AI 复核拒绝只给「这一次」：跨调用持久化没人能替用户担保。
        if (fenced || guardedWhy !== null || reviewDenied !== null) {
          // 只留 once
        } else if (escalation === null) {
          if (protectedWhy === null) scopes.push('session')
          if (suggested !== null && protectedWhy === null) scopes.push('always')
        } else if (sandboxSessionRoot !== null) {
          // 升权卡只给「这次允许 / 本会话允许」：这里没有可持久化的前缀规则（always 不适用），
          // 而「出沙箱」那一档连 session 都不给——跨调用的无围栏状态没人能替用户担保。
          scopes.push('session')
        }
        // 弹卡前把「将做的改动」算好随视图下发（write/edit 才有；一次读盘 + LCS，
        // 只有真要等人点卡的时刻才付这个成本）。
        const diff = await approvalDiffOf(request)
        const decision = await askHuman(request, signal, {
          reason,
          risk,
          riskEstimated: reviewRiskEstimated,
          summary,
          meaning,
          suggestedRule: suggested,
          scopes,
          policy,
          reviewer,
          mode: cardMode,
          grantKey: key,
          hardline: false,
          diff,
          escalation,
          sandboxSessionRoot,
        })
        if (requestPermissionsPayload !== null && decision !== 'reject') {
          // 批准后把增量权限记进 turn/session 槽，并缓存结论给紧接着的工具 run 复用（不二次弹卡）。
          const grantSession = decision === 'allow-session' && requestPermissionsPayload.scope === 'session'
          const grantScope: PermissionGrantScope = grantSession ? 'session' : 'turn'
          const ownerSession = sidOf(request)
          permissionGrants.add(ownerSession, requestPermissionsPayload.permissions, grantScope)
          const reviewDecision: ReviewDecision = grantSession ? { type: 'approved-for-session' } : { type: 'approved' }
          const cacheKey = permissionRequestKeyOf(ownerSession, request.args ?? {})
          approvalCache.set(cacheKey, 'allow', { scope: grantScope })
          return reviewDecision.type === 'approved-for-session' ? 'allow-session' : 'allow-once'
        }
        return decision
      },

      surface(): PolicySurface {
        const current = ctx.session.current()
        return {
          current: policyOf(current),
          options: [...POLICY_OPTIONS],
          reviewer: reviewerOf(current),
          reviewerOptions: [...REVIEWER_OPTIONS],
        }
      },

      pendingView() {
        // 只返回当前查看会话的卡（0.6.50 对齐 dsh 的「卡只在归属会话的视图里」）：
        // 后台会话的卡留在它自己的会话里，侧栏的橙点引导你切过去答。
        // 多卡并存时取最老的一张（插入序）：答完一张，下一张自动顶上来。
        const current = currentForHere()
        return current === undefined ? null : current.view
      },

      /** 这个会话现在有没有挂着审批卡（agent 切走时重发状态点用）。 */
      pendingFor(filePath: string) {
        for (const card of pendings.values()) {
          if (card.sessionPath === filePath) return true
        }
        return false
      },

      answer(answer: ApprovalAnswer, source: 'app' | 'web' = 'app') {
        // 与 pendingView 同口径：答的就是界面上显示的那张——当前查看会话的最老一张。
        // 以前取全局最老，答卡可能答到别的会话头上去。
        const current = currentForHere()
        if (current === undefined) return
        // 硬地板只允许拒绝：界面隐藏了放行按钮，但键盘/远程调用仍可能递 allow-* 过来，
        // 在宿主这一层再兜一道，不能靠前端守门。
        if (current.view.hardline === true && answer !== 'reject') return
        // 来源挂在挂起对象上，`done` 里落审计时取用；手机浏览器点的那一下因此查得到（source='web'）。
        current.source = source
        const finish = current.done
        if (answer === 'allow-always' && current.suggestedRule !== null) {
          appendRule({
            pattern: current.suggestedRule,
            decision: 'allow',
            justification: `用户在审批卡上选了永久允许（${current.view.toolName}）`,
          })
          reloadRules()
          audit({
            ts: Date.now(),
            kind: 'rule-added',
            tool: current.view.toolName,
            rule: current.suggestedRule,
            reason: '用户在审批卡上永久允许',
            policy: current.view.policy,
            sessionId: current.sessionId,
            source,
          })
          finish('allow-always')
          return
        }
        if (answer === 'allow-session') {
          // 授权记在卡片所属的那个会话名下（0.6.48：卡的归属不再跟着「当前查看」走）
          const grants = sessionGrants.get(current.sessionId) ?? new Set<string>()
          grants.add(current.grantKey)
          sessionGrants.set(current.sessionId, grants)
          // 这张卡带着沙箱放宽（模型走了 sandbox_permissions 那条路）时，把目标路径
          // 并进**这个会话**的可写根：不然「本会话允许」只免了问，写还是被沙箱当场拦。
          if (current.sandboxSessionRoot !== null) {
            ctx.get('sandbox')?.grantSession(current.sessionPath, [current.sandboxSessionRoot])
          }
          finish('allow-session')
          return
        }
        finish(answer === 'reject' ? 'reject' : 'allow-once')
      },

      // ── P3：增量权限（request_permissions）与 turn/session 授权 ──
      grantsFor(sessionId: string): AdditionalPermissionProfile {
        return permissionGrants.mergedFor(sessionId)
      },

      grantPermissions(sessionId: string, permissions: AdditionalPermissionProfile, scope: PermissionGrantScope): void {
        permissionGrants.add(sessionId, permissions, scope)
        audit({
          ts: Date.now(),
          kind: 'approval',
          phase: 'decided',
          tool: REQUEST_PERMISSIONS_NAME,
          summary: describeAdditionalPermissions(permissions),
          decision: scope === 'session' ? 'allow-session' : 'allow-once',
          scope: scope === 'session' ? 'session' : 'once',
          reason: '追加权限已授权',
          sessionId,
        })
      },

      async requestPermissions(input): Promise<ReviewDecision> {
        const args: Record<string, unknown> = {
          permissions: input.permissions,
          scope: input.scope,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        }
        const validated = validateRequestPermissionsArgs(args)
        if (!validated.ok) return { type: 'denied', rejection: validated.reason }
        const cacheKey = permissionRequestKeyOf(input.sessionId, args)
        const cached = approvalCache.get(cacheKey)
        if (cached !== null && cached.decision === 'allow') {
          approvalCache.delete(cacheKey)
          return cached.scope === 'session' ? { type: 'approved-for-session' } : { type: 'approved' }
        }
        const scopeText = input.scope === 'session' ? '本会话' : '本回合'
        const decision = await service.decide(
          {
            toolName: REQUEST_PERMISSIONS_NAME,
            argsSummary: `request_permissions（${scopeText}）：${describeAdditionalPermissions(input.permissions)}`,
            args,
            ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
            sessionId: input.sessionId,
            ...(input.sessionPath === undefined ? {} : { sessionPath: input.sessionPath }),
          },
          input.signal,
          { forceAskReason: input.reason ?? `模型请求追加权限（${scopeText}）` },
        )
        if (decision === 'reject') return { type: 'denied', rejection: '用户拒绝' }
        // 直接调用路径：decide 已写授权与短期缓存，这里消费掉缓存避免下一次调用误命中。
        approvalCache.delete(cacheKey)
        if (decision === 'allow-session') return { type: 'approved-for-session' }
        return { type: 'approved' }
      },
    }

    ctx.provide('approval', service)

    // P3：`request_permissions` 工具（codex 同位能力）。挂到工具表上，风险按写类走守卫链；
    // 真正的审批在 decide 的 request_permissions 分支里（强制人工卡 + 增量授权）。
    const toolsService = ctx.get('tools') as Partial<ToolService> | undefined
    if (toolsService !== undefined && typeof toolsService.register === 'function') {
      const requestPermissionsTool: ToolEntry = {
        name: REQUEST_PERMISSIONS_NAME,
        description:
          '申请追加文件系统或网络权限（仅当当前沙箱/权限确实挡住任务、且需要用户明确授权时使用）。' +
          'scope=turn 只在本回合有效；scope=session 在本会话内有效。仍会弹审批卡，用户不点同意不会生效。',
        parameters: {
          type: 'object',
          properties: {
            permissions: {
              type: 'object',
              description: '要追加的权限；至少声明一项 fileSystem.entries 或 network.enabled',
              properties: {
                network: {
                  type: 'object',
                  properties: { enabled: { type: 'boolean', description: 'true = 请求网络访问' } },
                },
                fileSystem: {
                  type: 'object',
                  properties: {
                    entries: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          path: {
                            type: 'object',
                            description: "路径：{kind:'path', path:'/abs'} 或 {kind:'special', value:':workspace_roots'}",
                            properties: {
                              kind: { type: 'string', enum: ['path', 'special'] },
                              path: { type: 'string' },
                              value: { type: 'string' },
                              subpath: { type: 'string' },
                            },
                            required: ['kind'],
                          },
                          access: { type: 'string', enum: ['read', 'write', 'deny'] },
                        },
                        required: ['path', 'access'],
                      },
                    },
                  },
                },
              },
            },
            scope: { type: 'string', enum: ['turn', 'session'], description: '授权持续范围' },
            reason: { type: 'string', description: '为什么需要这些权限（给用户看的一句话）' },
          },
          required: ['permissions', 'scope'],
        },
        risk: 'write',
        waitsForHuman: true,
        async run(args, toolCtx) {
          const validated = validateRequestPermissionsArgs(args)
          if (!validated.ok) throw new Error(`request_permissions 参数不合法：${validated.reason}`)
          const requestPermissions = service.requestPermissions
          if (requestPermissions === undefined) throw new Error('approval 服务不支持 request_permissions')
          const decision = await requestPermissions({
            sessionId: toolCtx.sessionId,
            sessionPath: toolCtx.sessionPath,
            cwd: toolCtx.cwd,
            permissions: validated.value.permissions,
            scope: validated.value.scope,
            ...(validated.value.reason === undefined ? {} : { reason: validated.value.reason }),
            signal: toolCtx.signal,
          })
          if (decision.type === 'denied') {
            const why = decision.rejection === undefined ? '' : `：${decision.rejection}`
            throw new Error(`追加权限请求被拒绝${why}`)
          }
          const grantText = decision.type === 'approved-for-session' ? '本会话' : '本回合'
          return `已获得追加权限（${grantText}）：${describeAdditionalPermissions(validated.value.permissions)}`
        },
      }
      ctx.effect(() => toolsService.register!(requestPermissionsTool), 'approval: tools.register request_permissions')
    }

    // world-state history 段：当前权限模式、审阅者、本会话已批准的同类操作（只展示内存态，
    // 不持久化——「本会话允许」跨重启展开属于安全语义变更，另行决策）。
    const wsService = (ctx as unknown as { get?: (name: string) => unknown }).get?.('worldState') as
      | { register?: (section: unknown) => () => void }
      | undefined
    if (typeof wsService?.register === 'function') {
      // world-state 的读路径不能有副作用：用 storedPermissions 只读快照，别在外层
      // 调 permissionOf 把默认档钉进会话状态（决定论/可重入约定）。
      const summary = (session: Session): { policy: ApprovalPolicy; reviewer: ApprovalReviewer; grants: string[] } => {
        const stored = storedPermissions(session)
        return {
          policy: stored.policy ?? defaultPolicy(),
          reviewer: stored.reviewer ?? defaultReviewer(),
          grants: [...(sessionGrants.get(session.meta.id) ?? new Set<string>())].sort(),
        }
      }
      const block = (value: { policy: string; reviewer: string; grants: string[] }): string =>
        [
          '## 权限',
          `- 审批策略：${value.policy}`,
          `- 审阅者：${value.reviewer}`,
          `- 本会话已批准的同类操作：${value.grants.length === 0 ? '（无）' : value.grants.join('、')}`,
        ].join('\n')
      /** 权限策略或审阅者变了 -> 整段替换；只是本会话新增授权 -> 只报新增项（codex compact_permissions 同口径）。 */
      const permissionChange = (
        next: { policy: string; reviewer: string; grants: string[] } | null,
        prev: unknown,
      ): string => {
        if (next === null) return '## 权限（撤销）\n之前的权限说明不再适用。'
        const before = prev as { policy?: unknown; reviewer?: unknown; grants?: unknown } | null | undefined
        if (
          before !== null &&
          before !== undefined &&
          before.policy === next.policy &&
          before.reviewer === next.reviewer &&
          Array.isArray(before.grants)
        ) {
          const previousGrants = before.grants.filter((grant): grant is string => typeof grant === 'string')
          const previousSet = new Set(previousGrants)
          const added = next.grants.filter((grant) => !previousSet.has(grant))
          const removed = previousGrants.some((grant) => !next.grants.includes(grant))
          if (added.length > 0 && !removed) {
            return `## 权限（更新）\n之前的权限说明仍然有效；本会话新增已批准的同类操作：${added.join('、')}`
          }
        }
        return `## 权限（替换）\n以下为当前权限说明，替换之前的权限说明。\n${block(next).split('\n').slice(1).join('\n')}`
      }
      const offPermissionState = wsService.register!({
        id: 'permissions',
        order: 160,
        version: 1,
        read(scope: { session: Session; stateSession?: Session }) {
          return summary(scope.stateSession ?? scope.session)
        },
        renderFull(scope: { session: Session; stateSession?: Session }) {
          return block(summary(scope.stateSession ?? scope.session))
        },
        renderChange(next: { policy: string; reviewer: string; grants: string[] } | null, prev: unknown) {
          return permissionChange(next, prev)
        },
      })
      ctx.effect(() => offPermissionState, 'approval: worldState.register permissions')
    }

    // 这套裁决挂在守卫链上（模式那道闸门在先，审批在後），循环因此不认识「审批」这个功能。
    ctx.effect(() => ctx.guards.register(
      toolApprovalGuard({
        id: 'approval',
        approve: async (input) => {
          let rejectReason: string | undefined
          const decision = await service.decide(
            {
              toolName: input.toolName,
              argsSummary: argsSummary(input.args),
              args: input.args,
              cwd: input.cwd,
              // 发起调用的会话身份：授权记账、审计与卡片归属都按它（0.6.48 多 agent）
              sessionId: input.sessionId,
              sessionPath: input.sessionPath,
              risk: input.risk,
              executorSessionId: input.teammateSessionId ?? input.sessionId,
              ...(input.teammateSessionPath === undefined ? {} : { executorSessionPath: input.teammateSessionPath }),
              ...(input.ptcInner === true ? { toolMode: 'ptc-inner' as const } : {}),
            },
            input.signal,
            { onRejectReason: (reason) => { rejectReason = reason } },
          )
          if (decision !== 'reject') return true
          return rejectReason === undefined ? false : { allow: false, reason: rejectReason }
        },
        needsApproval: (input) => {
          if (input.risk !== 'read') return true
          const session = sessionOf({ sessionId: input.sessionId, sessionPath: input.sessionPath })
          // 会话解析不到时也要进审批：decide 会按「会话已结束」拒绝，不能 fail-open 放行读工具。
          if (session === null) return true
          return reviewerOf(session) === 'auto-review'
        },
        // 用户点「拒绝」时回给模型的原话：老会话日志按这句话认「被拒」，不能改。
        deniedReason: REJECTED_TOOL_TEXT,
      }),
    ), 'approval: guards.register')
    // 工具结果里的密钥形状字符串不落盘、不进上下文：遮红挂在结果观察者链上。
    const redactObserver: ToolObserver = { id: 'approval', order: 10, observe: (_toolName, text) => redact(text) }
    ctx.effect(() => ctx.guards.registerObserver(redactObserver), 'approval: guards.registerObserver')

    ctx.effect(() => ctx.surfaces.register('policy', () => service.surface()), 'approval: surfaces.register')
    ctx.effect(() => ctx.surfaces.register('pendingApproval', () => service.pendingView()), 'approval: surfaces.register #2')
    // 按会话登记（P0-6）：别的会话挂着卡，不该把这条会话的目标续跑与定时投递一起挡住。
    // `owner` 缺省（`any` 那个口径）= 全进程有没有卡，界面与诊断照旧这么问。
    ctx.effect(
      () => ctx.waiting.register('approval', (owner?: string) =>
        [...pendings.values()].some((card) => owner === undefined || card.sessionId === owner)),
      'approval: waiting.register',
    )

    ctx.on('dsc/mode-changed', (mode) => {
      modeForCard = mode
    })

    // P3：回合开始换 turn 槽并清掉上一轮的短期审批缓存（session 级授权保留）。
    const clearSessionTurnCaches = (sid: string): void => {
      permissionGrants.clearTurn(sid)
      approvalCache.clearTurn(sid)
    }
    ctx.on('dsc/turn-start', (turn?: { sessionId?: string }) => {
      const sid = turn?.sessionId
      if (sid === undefined || sid === '') return
      permissionGrants.beginTurn(sid, randomUUID())
      clearSessionTurnCaches(sid)
    })
    ctx.on('dsc/turn-end', (_reason, turn?: { sessionId?: string }) => {
      const sid = turn?.sessionId
      if (sid === undefined || sid === '') return
      clearSessionTurnCaches(sid)
    })

    // 0.6.48 起切换会话不再清授权与读取台账：它们本来就按会话 id 键控，天然互不串台；
    // 后台常驻 agent 正跑着的时候清它的账，反而会把跑到一半的授权状态抹掉。

    ctx.on('dsc/exit', () => {
      permissionGrants.clearAll()
      approvalCache.clear()
      for (const card of [...pendings.values()]) {
        clearTimeout(card.timer)
        card.done('reject', 'cancelled')
      }
    })

    // 自动审查集成卸载时，当前会话迁移到完全访问（dsh 同口径），避免没有判官也没有审批闸门。
    ctx.effect(() => () => {
      try {
        const session = ctx.session.current()
        if (reviewerOf(session) === 'auto-review') {
          writePermissions(session, { sandbox: 'danger-full-access', policy: 'full-access', reviewer: 'user' })
          ctx.emit('dsc/notice', '自动审查集成已停用，本会话已切到完全访问', undefined, session.filePath)
        }
      } catch {
        // 清理路径不抛错
      }
    }, 'approval: auto-review unload migration')
  },
}
