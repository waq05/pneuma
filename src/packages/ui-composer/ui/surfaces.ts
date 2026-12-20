/**
 * 输入区读的七片宿主快照面：模型 / 端点 / 档位 / 待批 / 会话路径与草稿归属 / 权限预设 / 模式预设 / git。
 * 每片都是「取值 + 相等判断」一对——快照每帧换引用，没有相等判断就每帧重画。
 *
 * 从 `composer/ui.tsx` 拆出来（2026-10-28，只搬不改）：模块头仍见那一份。
 *
 * @module dsc-ui-shell/plugins/composer/surfaces
 */
import type { CollaborationMode, GitSurface, HostSnapshot, NoticeMessageView, PermissionPresetSurface, PresetSurface, PresetView, QueuedMessageView, SessionSummary, VoiceSurface, WorktreeSurface } from '@dsc/ui'

/** 权限预设投影缺席时的兜底（空清单：菜单里会说「清单没取到」，不假装有几个预设）。 */
export const EMPTY_PERMISSION_PRESETS: PermissionPresetSurface = { current: '', defaultName: '', options: [] }
/** 模式（预设）投影缺席时的兜底。 */
export const EMPTY_PRESET: PresetSurface = { current: '', defaultName: '', options: [], droppable: [] }
/** git 读数缺席（宿主那片没登记 / 不是仓库）时的兜底：`repo: false` = 整行不画。 */
export const EMPTY_GIT: GitSurface = { repo: false, branch: '', detached: false, dirtyFileCount: 0 }

/** 排队消息的相等判断：内容没变就不重渲染（宿主每帧都可能给新数组）。 */
export function sameQueued(left: readonly QueuedMessageView[], right: readonly QueuedMessageView[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((item, index) => {
    const other = right[index]
    if (other === undefined) return false
    return (
      item.index === other.index &&
      item.text === other.text &&
      (item.images?.join('|') ?? '') === (other.images?.join('|') ?? '')
    )
  })
}

export function readModel(snapshot: HostSnapshot | null): string {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return ''
  const value = (status as Record<string, unknown>)['model']
  return typeof value === 'string' ? value : ''
}

/**
 * 当前模型所属端点：`status.model` 是**裸名**，光有它分不清同名模型挂在哪个端点下
 * （清单里 `value` 才是 `端点/模型`）。老快照没有这一项时给空串，界面按「端点未知」处理。
 */
export function readProvider(snapshot: HostSnapshot | null): string {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return ''
  const value = (status as Record<string, unknown>)['provider']
  return typeof value === 'string' ? value : ''
}

export function readEffort(snapshot: HostSnapshot | null): string {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return 'default'
  const value = (status as Record<string, unknown>)['effort']
  return typeof value === 'string' ? value : 'default'
}

/** 有挂起的审批时输入区整体禁用（旧界面把 `pendingApproval !== null` 传成 disabled）。 */
export function readHasApproval(snapshot: HostSnapshot | null): boolean {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return false
  const pending = (surfaces as Record<string, unknown>)['pendingApproval']
  return pending !== null && pending !== undefined
}

/** 会话身份（草稿按它分槽）。用 `sessionPath` 而不是 `sessionId`：路径是壳里其它地方
 *  统一的会话标识，同一条会话重开还是同一把钥匙，草稿不会因为换了进程就丢。
 *  **还没落盘的会话**（`sessionUnsaved`）路径会变，那种会话的草稿改按工作区分槽——
 *  见 plugins/composer/draft.ts 的 `draftScopeOf`。 */
export function readSessionPath(snapshot: HostSnapshot | null): string {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return ''
  const path = (status as Record<string, unknown>)['sessionPath']
  return typeof path === 'string' ? path : ''
}

/** 会话 uuid（分槽时用来分辨「换了会话」与「同一条会话刚落盘」）。 */
export function readSessionId(snapshot: HostSnapshot | null): string {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return ''
  const value = (status as Record<string, unknown>)['sessionId']
  return typeof value === 'string' ? value : ''
}

/** 会话工作目录（未落盘的新会话按它分槽）。 */
export function readDraftCwd(snapshot: HostSnapshot | null): string {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return ''
  const value = (status as Record<string, unknown>)['cwd']
  return typeof value === 'string' ? value : ''
}

/** 这条会话一条消息都还没发过吗（草稿分槽的第二个依据）。 */
export function readSessionUnsaved(snapshot: HostSnapshot | null): boolean {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return false
  return (status as Record<string, unknown>)['sessionUnsaved'] === true
}

/**
 * 这条会话的工作目录还在不在（2026-12-05）。
 *
 * 走了工作树模式之后，这一格有了真实用途：用户在 numa 之外把那条工作树删掉，会话本身
 * 还是打得开的（历史在 jsonl 里），但发出去的话没有地方落——文件工具、bash、checkpoint
 * 会当场报 ENOENT。所以这里为真时输入区换成一行说明，而不是让人发一条必失败的消息。
 *
 * 缺省（老宿主不给这一项）= 目录还在：不要把「字段缺席」当成只读。
 */
export function readCwdMissing(snapshot: HostSnapshot | null): boolean {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return false
  return (status as Record<string, unknown>)['cwdMissing'] === true
}

/**
 * 语音输入那一片（`surfaces.voice`）：麦克风钮画不画、录到多久自动停、用哪个麦克风。
 *
 * 缺席（插件停用 / 老宿主）返回 undefined，界面按「语音不可用」处理。
 */
export function readVoice(snapshot: HostSnapshot | null): VoiceSurface | undefined {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return undefined
  const value = (surfaces as Record<string, unknown>)['voice']
  if (typeof value !== 'object' || value === null) return undefined
  const configured = (value as { configured?: unknown }).configured
  const maxSeconds = (value as { maxSeconds?: unknown }).maxSeconds
  const device = (value as { device?: unknown }).device
  const realtime = (value as { realtime?: unknown }).realtime
  if (typeof configured !== 'boolean' || typeof maxSeconds !== 'number') return undefined
  // 老宿主没有 device / realtime：按空串与 false 处理，不因为缺字段就让整片消失。
  return {
    configured,
    maxSeconds,
    device: typeof device === 'string' ? device : '',
    realtime: realtime === true,
  }
}

/** 相等判断：字段都没变就不重画。 */
export function sameVoice(left: VoiceSurface | undefined, right: VoiceSurface | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return (
    left.configured === right.configured &&
    left.maxSeconds === right.maxSeconds &&
    left.device === right.device &&
    (left.realtime === true) === (right.realtime === true)
  )
}

/**
 * 工作树的创建进度面（`surfaces.worktree`）。
 *
 * 缺席（插件被停用、老宿主）时返回 undefined，界面按「没有在创建的任务」画——与
 * `scheduled` 的缺席约定一致。
 */
export function readWorktree(snapshot: HostSnapshot | null): WorktreeSurface | undefined {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return undefined
  const value = (surfaces as Record<string, unknown>)['worktree']
  if (typeof value !== 'object' || value === null) return undefined
  return Array.isArray((value as { creations?: unknown }).creations)
    ? (value as WorktreeSurface)
    : undefined
}

/**
 * 创建进度的相等判断：记录数、id、阶段、输出长度都没变就不重画。
 *
 * 输出每来一行就变一次（几十毫秒一次），不判等的话整张输入卡片跟着重画——
 * 而这时用户在等的正是这块卡片，重画会让 git 输出抖。
 */
export function sameWorktree(
  left: WorktreeSurface | undefined,
  right: WorktreeSurface | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  if (left.creations.length !== right.creations.length) return false
  return left.creations.every((record, index) => {
    const other = right.creations[index]
    return (
      other !== undefined &&
      record.id === other.id &&
      record.phase === other.phase &&
      record.worktreePath === other.worktreePath &&
      record.output.length === other.output.length
    )
  })
}

/**
 * 这条会话现在有没有能接住用户输入的一方（2026-11-19）。
 *
 * 宿主给 `false` 的情形只有一类：正文区开着一条**没有驱动**的会话——收工的队友、
 * 一次性的子智能体、或复活失败的那种。这种会话能看、能翻、能看轨迹，但句子没处投；
 * 输入框要换成一行说明（对照 dsh 的 SubagentReadOnlyComposer）。
 *
 * 缺省（老宿主不给这一项）= 能输入：不要把「字段缺席」当成只读，那会让所有会话都不能打字。
 */
export function readAcceptsInput(snapshot: HostSnapshot | null): boolean {
  const status = snapshot?.['status']
  if (typeof status !== 'object' || status === null) return true
  return (status as Record<string, unknown>)['acceptsInput'] !== false
}

/**
 * 权限预设投影（当前生效的 + 新会话默认的 + 全部可选）。清单**从快照读**，不在壳里抄一份：
 * 出厂那几个预设（只读 / 工作区可写 / 完全访问 / AI 复核）由 permission-presets 插件给定，
 * 抄一份就会漂。`current` 是预设名，三项旋钮拼不出预设时宿主给 `'custom'`（这里不特判它，
 * 菜单找不到这一项自然显示「自定义」）。
 */
export function readPermissionPresets(snapshot: HostSnapshot | null): PermissionPresetSurface {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return EMPTY_PERMISSION_PRESETS
  const presets = (surfaces as Record<string, unknown>)['permissionPresets']
  if (typeof presets !== 'object' || presets === null) return EMPTY_PERMISSION_PRESETS
  const record = presets as Record<string, unknown>
  const current = record['current']
  const options = record['options']
  if (typeof current !== 'string' || !Array.isArray(options)) return EMPTY_PERMISSION_PRESETS
  return {
    current,
    defaultName: typeof record['defaultName'] === 'string' ? record['defaultName'] : '',
    options: options as PermissionPresetSurface['options'],
  }
}

/**
 * 权限预设投影的相等判断：快照**每帧都换引用**，不给判断就会每帧重画输入区。
 *
 * 逐字段比而不是比引用：清单是几个预设，比一遍比让 React 重画便宜得多
 * （与 `sameQueued` 同一套写法）。
 */
export function samePermissionPresets(left: PermissionPresetSurface, right: PermissionPresetSurface): boolean {
  if (left === right) return true
  if (left.current !== right.current || left.defaultName !== right.defaultName) return false
  if (left.options.length !== right.options.length) return false
  return left.options.every((item, index) => {
    const other = right.options[index]
    return (
      other !== undefined &&
      item.name === other.name &&
      item.label === other.label &&
      item.description === other.description &&
      item.builtin === other.builtin
    )
  })
}

/** 模式（预设）投影（当前档 + 新会话默认 + 全部可选），同样从快照读。 */
export function readPresetSurface(snapshot: HostSnapshot | null): PresetSurface {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return EMPTY_PRESET
  const preset = (surfaces as Record<string, unknown>)['preset']
  if (typeof preset !== 'object' || preset === null) return EMPTY_PRESET
  const record = preset as Record<string, unknown>
  const current = record['current']
  const options = record['options']
  if (typeof current !== 'string' || !Array.isArray(options)) return EMPTY_PRESET
  return {
    current,
    defaultName: typeof record['defaultName'] === 'string' ? record['defaultName'] : '',
    options: options as PresetView[],
    droppable: Array.isArray(record['droppable']) ? record['droppable'] : [],
  }
}

/** 模式投影的相等判断（比的是菜单真正用到的四个字段）。 */
export function samePresetSurface(left: PresetSurface, right: PresetSurface): boolean {
  if (left === right) return true
  if (left.current !== right.current || left.defaultName !== right.defaultName) return false
  if (left.options.length !== right.options.length) return false
  return left.options.every((item, index) => {
    const other = right.options[index]
    return (
      other !== undefined &&
      item.name === other.name &&
      item.label === other.label &&
      item.description === other.description &&
      item.problem === other.problem
    )
  })
}

/**
 * 收件箱里还排着几条（用户队列 + 机器通知，**两个面之和**）。
 *
 * 用途只有一个：提交时按它算「这条新消息会排到收件箱第几位」，好让紧随的
 * `steerQueued(index)` 提到队首。必须数**整条收件箱**而不是只数 `queued`——
 * 队列条的面拆开后，用户消息在收件箱里的下标仍要跨过排在前面的机器通知，
 * 只数用户队列会把插话打到别的条目上。
 */
export function readInboxCount(snapshot: HostSnapshot | null): number {
  const queued = snapshot?.['queued']
  const notices = snapshot?.['notices']
  return (Array.isArray(queued) ? queued.length : 0) + (Array.isArray(notices) ? notices.length : 0)
}

export function readQueued(snapshot: HostSnapshot | null): readonly QueuedMessageView[] {
  const value = snapshot?.['queued']
  return Array.isArray(value) ? (value as QueuedMessageView[]) : EMPTY_QUEUE
}

/** 空队列常量：引用稳定，选择器（默认比较）才拦得住重渲染。 */
export const EMPTY_QUEUE: readonly QueuedMessageView[] = Object.freeze([])

/** 待投递通知的相等判断：内容没变就不重渲染（宿主每帧都可能给新数组）。 */
export function sameNotices(left: readonly NoticeMessageView[], right: readonly NoticeMessageView[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  return left.every((item, index) => {
    const other = right[index]
    return other !== undefined && item.index === other.index && item.text === other.text
  })
}

export function readNotices(snapshot: HostSnapshot | null): readonly NoticeMessageView[] {
  const value = snapshot?.['notices']
  return Array.isArray(value) ? (value as NoticeMessageView[]) : EMPTY_NOTICES
}

/** 空通知常量：同 EMPTY_QUEUE 的理由。 */
export const EMPTY_NOTICES: readonly NoticeMessageView[] = Object.freeze([])

/** 空会话清单常量：`+` 添加菜单的「会话」分组读它。 */
export const EMPTY_SESSIONS: readonly SessionSummary[] = Object.freeze([])

/** 会话清单（快照 `sessions`）：没有就是空表。 */
export function readSessions(snapshot: HostSnapshot | null): readonly SessionSummary[] {
  const value = snapshot?.['sessions']
  return Array.isArray(value) ? (value as SessionSummary[]) : EMPTY_SESSIONS
}

/** 会话清单是否正在刷新（`refreshSessions` 在途）。 */
export function readSessionsLoading(snapshot: HostSnapshot | null): boolean {
  return snapshot?.['sessionsLoading'] === true
}

/**
 * 当前协作模式（`surfaces.mode.current`）：空串 = 宿主没有模式投影（老宿主 / 插件没开）。
 * 只返回字符串，选择器默认按值比较即可，不会因为每帧换对象而重画。
 */
export function readModeCurrent(snapshot: HostSnapshot | null): CollaborationMode | '' {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return ''
  const mode = (surfaces as Record<string, unknown>)['mode']
  if (typeof mode !== 'object' || mode === null) return ''
  const current = (mode as Record<string, unknown>)['current']
  return current === 'plan' || current === 'explore' || current === 'quiet' || current === 'build' ? current : ''
}

/**
 * git 读数投影（当前分支 + 改动计数）。宿主那片是**轻读**（一条分支名 + 数一数
 * `git status` 的条数），壳只渲染，不自己拍——两处各拍一遍在大仓里就是拿 CPU 换同一行字。
 */
export function readGit(snapshot: HostSnapshot | null): GitSurface {
  const surfaces = snapshot?.['surfaces']
  if (typeof surfaces !== 'object' || surfaces === null) return EMPTY_GIT
  const raw = (surfaces as Record<string, unknown>)['git']
  if (typeof raw !== 'object' || raw === null) return EMPTY_GIT
  const record = raw as Record<string, unknown>
  return {
    repo: record['repo'] === true,
    branch: typeof record['branch'] === 'string' ? record['branch'] : '',
    detached: record['detached'] === true,
    dirtyFileCount: typeof record['dirtyFileCount'] === 'number' ? record['dirtyFileCount'] : 0,
    // 只在真时给：省略与 false 在界面里是同一件事（老宿主没有这一项）。
    ...(record['headMissing'] === true ? { headMissing: true } : {}),
  }
}
