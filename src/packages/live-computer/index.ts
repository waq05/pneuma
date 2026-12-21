/**
 * 实时看屏操作（Live Computer，官方插件，默认关闭）。
 *
 * ## 它做什么
 *
 * 界面负责**连续采集**（`getDisplayMedia` + WebCodecs）与**透明叠加层**（跨应用画标注），
 * 宿主插件负责**每一轮**：读当前帧附加物 → 视觉模型规划（`say` / `annotations` / `actions`）→
 * 安全判定 → koffi 原生输入执行 → 回传标注；敏感动作挂起等用户确认。
 *
 * ## 实时模型接口留空
 *
 * `RealtimeModelProvider` 注册表首版为空：没有接任何全双工实时音视频 API。插件内置
 * **回退规划器**，走当前视觉模型（默认 `deepseek-flash`）的 `/chat/completions` 视觉 +
 * 工具调用。将来接入真实实时模型时调用 `registerProvider()` 注册即可，界面与执行层不变。
 *
 * ## 安全
 *
 * - `liveStart` 显式开会话，有单场时长上限；
 * - 应用白名单（前台窗口进程名 / 标题包含匹配）+ 禁用动作清单；
 * - 模型显式敏感标记与系统级热键先挂起，等 `liveConfirm`；
 * - Win 键、密钥形状文本、灾难命令文本永远拒绝；
 * - 每步写独立审计 `~/.dsc/audit/live-computer.jsonl`（不记录原始画面字节），并把
 *   模型可见的一步摘要（指令、回复、动作）经 `appendNote` 落进当前会话日志；
 * - 原始帧附件读完即删，不长期留画面。
 *
 * @module pneuma/live-computer
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import { attachmentStore, parseAttachmentUrl, resolveImageForRequest } from '@pneuma/runtime/core/attachments.js'
import { redact } from '@pneuma/runtime/core/secrets.js'
import { splitList } from '@pneuma/runtime/core/strings.js'
import { writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { buildWavHeader } from '@pneuma/runtime/core/voice.js'
import type {
  LiveAction,
  LiveActionType,
  LiveAnnotation,
  LiveConfirmInput,
  LiveContextInput,
  LiveFrameMeta,
  LiveModelPlan,
  LivePendingConfirm,
  LivePlanRequest,
  LivePlannerHoldInput,
  LivePreferenceInput,
  LiveRealtimeAudioInput,
  LiveRealtimeEvent,
  LiveRealtimeImageInput,
  LiveRealtimeStartInput,
  LiveRealtimeTextInput,
  LiveScreenRect,
  LiveStartInput,
  LiveStatusView,
  LiveStepInput,
  LiveStepResult,
  LiveSurface,
  RealtimeModelProvider,
} from '@pneuma/runtime/contract.js'
import type { LiveComputerService } from '@pneuma/runtime/services/types.js'
import { CONFIG_KEY, resolveLiveConfig, resolvePlannerEndpoint, type LiveComputerConfig } from './config.js'
import { tryLoadWinInput } from './koffi-input.js'
import { deepSeekPlan, LiveProviderRegistry } from './planner.js'
import {
  listRealtimeProviders,
  normalizeRealtimeProvider,
  providerCredential,
  resolveRealtimeModel,
} from './providers.js'
import { QwenRealtimeSession, type QwenToolCall } from './qwen-realtime.js'
import { buildWakeInstructions, isPermanentWakeError, matchWakePhrase } from './wake.js'
import {
  ALLOWLIST_EXEMPT_TYPES,
  CONTROL_ACTION_TYPES,
  FRESHNESS_GUARDED_TYPES,
  MAX_SESSION_ACTIONS,
  classifyAction,
  describeAction,
  disabledNameOf,
  foregroundAllowed,
  isActionDisabled,
  liveAuditFilePath,
  parsePlanArgs,
  parseScreenRect,
  splitRules,
} from './safety.js'
import { createLiveSection } from './settings.js'

/** 一条独立审计记录（`~/.dsc/audit/live-computer.jsonl`）。 */
interface LiveAuditRecord {
  ts: number
  kind: 'session-start' | 'session-stop' | 'step' | 'action' | 'confirm' | 'error' | 'realtime' | 'tool'
  sessionId?: string
  instruction?: string
  say?: string
  action?: string
  actions?: string[]
  executed?: string[]
  annotations?: number
  result?: string
  detail?: string
  approved?: boolean
}

/** 一帧画面的宿主侧记录（新鲜度 / ingress 校验用）。 */
interface FrameRecord {
  epoch: number
  revision: number
  capturedAt: number
  receivedAt: number
}

/** 会话内的帧状态：最新帧 + 最近若干帧按 token / revision 的索引。 */
interface FrameState {
  latest: FrameRecord | null
  byToken: Map<string, FrameRecord>
  byRevision: Map<string, FrameRecord>
  revisionSeq: number
}

/** 一个进行中的实时会话。 */
interface LiveSession {
  id: string
  startedAt: number
  expiresAt: number
  allowlist: string[]
  disabledActions: Set<string>
  actionsExecuted: number
  lastMessage: string
  pending: PendingState | null
  /** 最近一次用户活动（语音/文字/工具/确认），供空闲超时判定。 */
  lastActivityAt: number
  /** 当前会话上下文（设置里可改，胶囊也可改）。 */
  context: string
  /** Planner Hold：开启时暂停执行模型的新动作。 */
  plannerHold: boolean
  /** 停止/超时时打断进行中的等待或拖拽。 */
  abort: AbortController
  /** 最近收到的画面帧（实时模式每次 liveRealtimeImage 更新）。 */
  frames: FrameState
}

interface PendingState {
  token: string
  reason: string
  actions: LiveAction[]
  expiresAt: number
  screen: LiveScreenRect
  instruction: string
  /** 实时模型 function call 挂起时，确认后要回填的结果。 */
  realtime?: {
    callId: string
    name: string
    say: string
    annotations: LiveAnnotation[]
    blocked: string[]
    label?: string
    clearAnnotations?: boolean
  }
}

/** 实时模型的系统提示词：与回退规划器同一套坐标/动作/标注口径。 */
function buildRealtimeInstructions(config: LiveComputerConfig, extra: string): string {
  const allow = splitRules(config.allowedApps).join('、') || '（未限制）'
  const disabled = splitRules(config.disabledActions).join('、') || '（无）'
  const lines = [
    '你是 Puma 的实时看屏操作助手，正在通过实时音视频看用户的 Windows 桌面，并与用户实时语音对话。',
    '用户说话或打字时，按需调用 live_computer 工具来完成桌面操作或画面标注；纯聊天直接用语音回答，不要调用工具。',
    '调用工具时参数是 { say, annotations, actions }：say 是给用户的一句简短中文，annotations 是画面标注，actions 是要执行的桌面动作。',
    '',
    '## 坐标规则（必须严格遵守）',
    '- 所有坐标都是相对当前画面截图的归一化整数 0–1000：左上角 (0,0)，右下角 (1000,1000)，x 向右、y 向下。',
    '- 不要把像素坐标当输出；不要输出 0–1 的小数。',
    '',
    '## 标注（annotations）',
    '- type 可为：box / rect（x,y,width,height）、circle（圆心 x,y + 直径）、line / arrow（x,y 到 toX,toY）、text / label（x,y + text）、ink（points 折线点列）。',
    '- 可选 color 为 #rrggbb；不填用默认橙色。标注要少而准。',
    '',
    '## 动作（actions）',
    '- click / double_click / right_click / middle_click / move：x,y；click 可选 button=left|right|middle 与 count=2。',
    '- drag：x,y 到 toX,toY（可选 durationMs）；scroll：x,y,amount（正数向上），axis=vertical|horizontal；type：text（支持中文）；',
    '- key：单个键名；hotkey：组合键（如 ctrl+c / alt+tab）；wait：waitMs（毫秒，最长 30 秒，可被停止打断）。',
    '- release：释放挂起键鼠；inspect：只读查看前台窗口信息；stop / hangup：结束本次会话。',
    '- 可选顶层字段 label（顶部短标签，3–5 秒）、clearAnnotations（先清空叠加层）、confirm:{title,detail}（先让用户确认再执行 actions）。',
    '- 指针/键盘动作必须带 ingress（你依据的画面帧标识 epoch:revision / 帧号 / 时间戳）并指向已记录的帧，缺省或过期会被拒绝；release/inspect/stop/hangup 控制动作始终放行。可选顶层字段 hold（true 暂停新动作 / false 恢复 Planner Hold）、directive（顶部短提示）。',
    '- 一次工具调用最多 8 个动作；先看清画面再决定，不确定时只标注并说明。',
    '',
    '## 行为与安全',
    '- 不要输入密码、API key、token 等凭据；不要执行删除、格式化、关机等危险操作。',
    '- 不要操作与用户指令无关的窗口；不要读取或复述屏幕上的隐私内容。',
    `- 允许操作的应用：${allow}；禁用动作：${disabled}。`,
  ]
  const context = config.context.trim()
  if (context !== '') lines.push('', '## 会话上下文（用户提供，贯穿本次会话）', context)
  const trimmed = extra.trim()
  if (trimmed !== '') lines.push('', '## 用户附加指令', trimmed)
  return lines.join('\n')
}

/** 插件配置读盘（每次现读，设置页保存后立即生效）。 */
export const liveComputerPlugin: Plugin.Object = {
  name: 'live-computer',
  inject: ['settings', 'surfaces', 'session'],
  provide: 'liveComputer',
  apply(ctx, passed) {
    const registry = new LiveProviderRegistry()
    let session: LiveSession | null = null
    let realtimeSession: QwenRealtimeSession | null = null
    let realtimeInfo: {
      active: boolean
      provider: string
      model: string
      state: 'idle' | 'connecting' | 'ready' | 'closed' | 'error'
      problem?: string
    } = { active: false, provider: 'qwen', model: '', state: 'idle' }
    /** 唤醒词监听会话（Qwen 实时；空闲时运行；与实时看屏会话互斥）。 */
    let wakeSession: QwenRealtimeSession | null = null
    /** 本地离线唤醒监听状态（与 wakeSession 二选一；非空表示正在监听）。 */
    let wakeLocal: {
      chunks: Buffer[]
      bytes: number
      queue: Promise<void>
      abort: AbortController | null
    } | null = null
    let wakeInfo: {
      state: 'idle' | 'connecting' | 'ready' | 'closed' | 'error'
      problem?: string
      engine?: 'local' | 'qwen'
      permanent?: boolean
    } = { state: 'idle' }
    /** 本地唤醒单个片段缓存上限（正常 VAD 片段最长 12 秒约 384KB）。 */
    const WAKE_LOCAL_MAX_BYTES = 4 * 1024 * 1024

    /** 当前是否有唤醒监听在运行（Qwen 会话或本地离线监听）。 */
    const wakeActive = (): boolean => wakeSession !== null || wakeLocal !== null

    /** 关掉当前唤醒监听（不广播事件；需要广播的调用方自己发 wake-state）。 */
    const closeWake = (reason: string): void => {
      const currentSession = wakeSession
      wakeSession = null
      const currentLocal = wakeLocal
      wakeLocal = null
      if (currentSession !== null) currentSession.close(reason)
      if (currentLocal !== null) {
        const abort = currentLocal.abort
        currentLocal.abort = null
        abort?.abort(new Error(reason))
      }
      wakeInfo = { state: 'idle' }
    }

    /** 解析后的配置缓存：保存设置 / 偏好事件时失效，避免定时器与状态查询反复读盘。 */
    let cachedConfig: LiveComputerConfig | null = null
    const invalidateConfig = (): void => {
      cachedConfig = null
    }
    const cfg = (): LiveComputerConfig => {
      if (cachedConfig === null) cachedConfig = resolveLiveConfig(passed)
      return cachedConfig
    }
    const home = (): string => ctx.settings.about().home
    // 运行偏好广播（设置保存等）时让配置缓存失效，下一轮读取磁盘上的最新值。
    ctx.on('dsc/live-event', (event: LiveRealtimeEvent) => {
      if (event?.type === 'preferences') invalidateConfig()
    })

    /** 把统一内部实时事件推给界面（SSE `event: live`）；没有订阅者也不影响会话。 */
    const emitLive = (event: Omit<LiveRealtimeEvent, 'at'> & { at?: number }): void => {
      try {
        ctx.emit('dsc/live-event', { at: Date.now(), ...event } as LiveRealtimeEvent)
      } catch {
        // 推送失败不影响会话
      }
    }

    /** 写一行独立审计（失败吞掉：审计不该卡住动作）；出口再统一脱敏兜底。 */
    const audit = (record: Omit<LiveAuditRecord, 'ts'>): void => {
      const config = cfg()
      if (!config.auditEnabled) return
      try {
        const file = liveAuditFilePath(home())
        mkdirSync(dirname(file), { recursive: true })
        const safe: Record<string, unknown> = { ts: Date.now() }
        for (const [key, value] of Object.entries(record)) {
          if (typeof value === 'string') safe[key] = redact(value)
          else if (Array.isArray(value)) {
            safe[key] = value.map((item) => (typeof item === 'string' ? redact(item) : item))
          } else safe[key] = value
        }
        appendFileSync(file, `${JSON.stringify(safe)}\n`, 'utf8')
      } catch {
        // 磁盘问题不影响会话
      }
    }

    /** 把模型可见的一步摘要落进当前会话日志（不落原始画面字节）；出口统一脱敏兜底。 */
    const note = (text: string): void => {
      try {
        ctx.session.current().appendNote('live-computer', redact(text))
      } catch {
        // 会话忙或不可写时不影响当前步骤
      }
    }

    const plannerState = (): {
      planner: 'realtime' | 'fallback' | 'none'
      provider: string
      model: string
      configured: boolean
      problem?: string
    } => {
      const config = cfg()
      const realtime = registry.pickAvailable()
      if (realtime !== null) {
        return { planner: 'realtime', provider: 'realtime', model: realtime.id, configured: true }
      }
      const choice = normalizeRealtimeProvider(config.realtimeProvider)
      const model = resolveRealtimeModel(config)
      if (choice !== 'fallback') {
        const cred = providerCredential(config)
        if (cred.problem === undefined) {
          return { planner: 'realtime', provider: 'qwen', model, configured: true }
        }
        if (choice === 'qwen') {
          return {
            planner: 'none',
            provider: 'qwen',
            model,
            configured: false,
            problem: `实时模型未配置：${cred.problem}`,
          }
        }
      }
      const resolution = resolvePlannerEndpoint(config)
      if (resolution.ok) {
        return {
          planner: 'fallback',
          provider: resolution.endpoint.provider,
          model: resolution.endpoint.model,
          configured: true,
        }
      }
      return {
        planner: 'none',
        provider: resolution.provider,
        model: resolution.model,
        configured: false,
        problem: resolution.problem,
      }
    }

    /** 记一次用户活动（语音/文字/工具/确认），供空闲超时判定。 */
    const touch = (current: LiveSession | null): void => {
      if (current !== null) current.lastActivityAt = Date.now()
    }

    /**
     * 切换 Planner Hold（本地开关 / 模型请求 / 物理键鼠打断共用）：
     * 写审计与日志；状态变化或有 directive 时广播 `planner-setting`。
     */
    const applyPlannerHold = (current: LiveSession, hold: boolean, source: string, directive?: string): void => {
      const changed = current.plannerHold !== hold
      current.plannerHold = hold
      touch(current)
      if (changed) {
        audit({ kind: 'realtime', sessionId: current.id, detail: `planner-hold=${String(hold)} source=${source}` })
        note(hold ? '实时看屏进入 Planner Hold：模型的新动作暂停执行' : '实时看屏已退出 Planner Hold')
      }
      const text = typeof directive === 'string' ? directive.trim().slice(0, 200) : ''
      if (changed || text !== '') {
        emitLive({ type: 'planner-setting', hold, ...(text === '' ? {} : { text }) })
      }
    }

    /** 记一帧画面元数据（实时图片帧 / 回退一步）；供新鲜度与 ingress 查询。 */
    const rememberFrame = (current: LiveSession | null, meta?: LiveFrameMeta): FrameRecord | null => {
      if (current === null) return null
      const now = Date.now()
      const previous = current.frames.latest
      const epoch =
        typeof meta?.epoch === 'number' && Number.isFinite(meta.epoch)
          ? Math.max(0, Math.trunc(meta.epoch))
          : (previous?.epoch ?? 1)
      const revision =
        typeof meta?.revision === 'number' && Number.isFinite(meta.revision)
          ? Math.max(0, Math.trunc(meta.revision))
          : current.frames.revisionSeq + 1
      current.frames.revisionSeq = Math.max(current.frames.revisionSeq, revision)
      let capturedAt =
        typeof meta?.capturedAt === 'number' && Number.isFinite(meta.capturedAt) ? meta.capturedAt : now
      // 界面与宿主在同一台机器上：时钟偏差过大或来自未来的时间戳按接收时刻兜底
      if (capturedAt > now + 1000 || now - capturedAt > 60_000) capturedAt = now
      const record: FrameRecord = { epoch, revision, capturedAt, receivedAt: now }
      if (previous !== null && previous.epoch !== epoch) {
        current.frames.byToken.clear()
        current.frames.byRevision.clear()
      }
      current.frames.latest = record
      current.frames.byToken.set(`${String(epoch)}:${String(revision)}`, record)
      current.frames.byRevision.set(String(revision), record)
      while (current.frames.byToken.size > 120) {
        const oldest = current.frames.byToken.keys().next().value
        if (oldest === undefined) break
        current.frames.byToken.delete(oldest)
      }
      while (current.frames.byRevision.size > 120) {
        const oldest = current.frames.byRevision.keys().next().value
        if (oldest === undefined) break
        current.frames.byRevision.delete(oldest)
      }
      return record
    }

    /** 按时间戳在已记录帧里找匹配项（±1ms）；找不到返回 null。 */
    const findRecordedFrameAt = (current: LiveSession, timestamp: number): FrameRecord | null => {
      const seen = new Set<FrameRecord>()
      const check = (record: FrameRecord | null | undefined): FrameRecord | null => {
        if (record === null || record === undefined || seen.has(record)) return null
        seen.add(record)
        return Math.abs(record.capturedAt - timestamp) <= 1 ? record : null
      }
      const latest = check(current.frames.latest)
      if (latest !== null) return latest
      for (const record of current.frames.byToken.values()) {
        const hit = check(record)
        if (hit !== null) return hit
      }
      for (const record of current.frames.byRevision.values()) {
        const hit = check(record)
        if (hit !== null) return hit
      }
      return null
    }

    /**
     * 画面新鲜度校验：`ingress` 支持 `epoch:revision`、帧号（revision）、时间戳毫秒。
     * 缺省（无 ingress）直接拒绝输入类动作；时间戳只认已记录帧的 capturedAt（±1ms），
     * 不合成未来时间戳。超过 `windowMs` 或找不到对应帧时返回过期原因。
     */
    const resolveFreshness = (
      current: LiveSession,
      ingress: string | number | undefined,
      now: number,
      windowMs: number,
    ): { ok: true; ageMs: number } | { ok: false; reason: string } => {
      if (ingress === undefined) {
        return { ok: false, reason: '动作没有标明依据的画面帧（缺少 ingress），无法确认基于哪一帧' }
      }
      let record: FrameRecord | null = null
      const text = String(ingress).trim()
      const numeric = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Number.NaN
      if (Number.isFinite(numeric) && numeric > 1e12) {
        if (numeric > now + 1000) {
          return { ok: false, reason: `画面帧时间戳 ingress=${text.slice(0, 60)} 超出允许范围` }
        }
        record = findRecordedFrameAt(current, numeric)
        if (record === null) {
          return { ok: false, reason: `画面帧 ingress=${text.slice(0, 60)} 没有对应的已记录帧` }
        }
      } else if (current.frames.byToken.has(text)) {
        record = current.frames.byToken.get(text) ?? null
      } else if (Number.isFinite(numeric)) {
        record = current.frames.byRevision.get(String(Math.trunc(numeric))) ?? null
      }
      if (record === null) {
        return { ok: false, reason: `画面帧 ingress=${text.slice(0, 60)} 已过期或无法识别` }
      }
      const ageMs = Math.max(0, now - record.capturedAt)
      if (ageMs > windowMs) {
        return { ok: false, reason: `画面帧已过期（${String(Math.round(ageMs))}ms > ${String(windowMs)}ms）` }
      }
      return { ok: true, ageMs }
    }

    /** `annotations.clear { ingress }`：未绑 ingress 直接允许；绑了则要求对应帧仍新鲜。 */
    const checkClearFreshness = (
      current: LiveSession,
      clearAnnotations: boolean | undefined,
      clearIngress: string | number | undefined,
      ingress: string | number | undefined,
      now: number,
      windowMs: number,
    ): { ok: true } | { ok: false; reason: string } => {
      if (clearAnnotations !== true) return { ok: true }
      const bound = clearIngress ?? ingress
      if (bound === undefined) return { ok: true }
      const fresh = resolveFreshness(current, bound, now, windowMs)
      if (fresh.ok) return { ok: true }
      return { ok: false, reason: `清空标注（annotations.clear）已过期：${fresh.reason}` }
    }

    /** 会话期间才启用的 1 秒到期 / 空闲检查定时器（无会话时完全不跑，unref 不钉住事件循环）。 */
    let expiryTimer: ReturnType<typeof setInterval> | null = null
    const stopExpiryTimer = (): void => {
      if (expiryTimer === null) return
      clearInterval(expiryTimer)
      expiryTimer = null
    }
    const ensureExpiryTimer = (): void => {
      if (expiryTimer !== null) return
      expiryTimer = setInterval(() => {
        try {
          expireIfNeeded()
        } catch {
          // 定时器里出错不影响下一轮
        }
      }, 1000)
      ;(expiryTimer as unknown as { unref?: () => void }).unref?.()
    }

    /** 释放可能挂起的键鼠（停止、超时、插件停用时兜底）。 */
    const releaseHeldInputs = (): void => {
      const inputLoad = tryLoadWinInput()
      if (!inputLoad.ok) return
      try {
        inputLoad.api.releaseHeld()
      } catch {
        // 释放失败不影响收尾
      }
    }

    /** 统一收尾：打断进行中的动作、释放键鼠、关实时连接、清会话、写审计/note。 */
    const finishSession = (detail: string, message: string): LiveSession | null => {
      const old = session
      if (old === null) return null
      old.abort.abort()
      stopExpiryTimer()
      releaseHeldInputs()
      if (realtimeSession !== null) {
        const rt = realtimeSession
        realtimeSession = null
        rt.close(message)
      }
      realtimeInfo = { ...realtimeInfo, active: false, state: 'closed' }
      session = null
      audit({ kind: 'session-stop', sessionId: old.id, detail })
      note(message)
      return old
    }

    /** 会话到点/空闲自动收摊；同时清掉过期的待确认动作。无会话时不读配置直接返回。 */
    const expireIfNeeded = (): void => {
      const current = session
      if (current === null) return
      const now = Date.now()
      const config = cfg()
      if (now >= current.expiresAt) {
        finishSession('timeout', '实时看屏会话到点自动结束')
        emitLive({ type: 'closed', message: '会话到点自动结束' })
        return
      }
      if (
        realtimeSession !== null &&
        config.idleTimeoutSeconds > 0 &&
        current.pending === null &&
        now - current.lastActivityAt >= config.idleTimeoutSeconds * 1000
      ) {
        finishSession('idle-timeout', '实时看屏会话空闲超时自动结束')
        emitLive({ type: 'closed', message: '空闲超时，会话已结束' })
        return
      }
      const pending = current.pending
      if (pending !== null && now > pending.expiresAt) {
        if (pending.realtime !== undefined) {
          realtimeSession?.sendToolOutput(pending.realtime.callId, {
            ok: false,
            error: '用户确认超时，动作未执行',
          })
          emitLive({ type: 'pending-confirm', message: '确认超时' })
        }
        current.pending = null
      }
    }

    const statusView = (): LiveStatusView => {
      expireIfNeeded()
      const config = cfg()
      const plan = plannerState()
      const koffiLoad = tryLoadWinInput()
      const allowlist = session !== null ? [...session.allowlist] : splitRules(config.allowedApps)
      const disabledActions =
        session !== null
          ? [...session.disabledActions]
          : splitRules(config.disabledActions).map((entry) => disabledNameOf(entry as LiveActionType))
      return {
        active: session !== null,
        pluginRunning: true,
        sessionId: session?.id ?? null,
        startedAt: session?.startedAt ?? null,
        expiresAt: session?.expiresAt ?? null,
        provider: plan.provider,
        model: plan.model,
        planner: plan.planner,
        configured: plan.configured,
        ...(plan.problem === undefined ? {} : { problem: plan.problem }),
        allowlist,
        disabledActions,
        actionsExecuted: session?.actionsExecuted ?? 0,
        pendingConfirm: session?.pending !== null && session?.pending !== undefined,
        koffi: koffiLoad.ok ? { available: true } : { available: false, problem: koffiLoad.problem },
        auditEnabled: config.auditEnabled,
        providers: listRealtimeProviders(config),
        preferences: {
          micEnabled: config.micEnabled,
          micDevice: config.micDevice,
          systemAudio: config.systemAudio,
          readback: config.readback,
          idleTimeoutSeconds: config.idleTimeoutSeconds,
          captureFps: config.videoFps,
          captureDisplay: config.captureDisplay,
          context: session?.context ?? config.context,
          wakeWordEnabled: config.wakeWordEnabled,
          wakeWordPhrase: config.wakeWordPhrase,
          wakeWordAsr: config.wakeWordAsr,
        },
        plannerHold: session?.plannerHold ?? false,
        wake: {
          enabled: config.wakeWordEnabled,
          listening: wakeInfo.state === 'ready' && wakeActive(),
          phrase: config.wakeWordPhrase,
          state: wakeActive() ? (wakeInfo.state === 'idle' ? 'connecting' : wakeInfo.state) : wakeInfo.state,
          ...(wakeInfo.engine === undefined ? {} : { engine: wakeInfo.engine }),
          ...(wakeInfo.problem === undefined ? {} : { problem: wakeInfo.problem }),
          ...(wakeInfo.permanent === undefined ? {} : { permanent: wakeInfo.permanent }),
        },
        realtime: {
          active: realtimeSession !== null,
          provider: realtimeInfo.provider,
          model: realtimeInfo.model || (plan.planner === 'realtime' ? plan.model : ''),
          state: realtimeSession === null && realtimeInfo.state === 'ready' ? 'closed' : realtimeInfo.state,
          ...(realtimeInfo.problem === undefined ? {} : { problem: realtimeInfo.problem }),
          ...(realtimeSession === null ? {} : { droppedAudio: realtimeSession.audioDropped }),
        },
      }
    }

    /** 执行一串已经过安全判定的动作；失败即停并如实回报。 */
    async function executeActions(
      actions: LiveAction[],
      screen: LiveScreenRect,
      current: LiveSession,
    ): Promise<{
      executed: LiveAction[]
      blocked: string[]
      inspect: string[]
      stopRequested: boolean
      pausedByUser: boolean
    }> {
      const config = cfg()
      const executed: LiveAction[] = []
      const blocked: string[] = []
      const inspectLines: string[] = []
      let stopRequested = false
      let pausedByUser = false
      if (actions.length === 0) {
        return { executed, blocked, inspect: inspectLines, stopRequested, pausedByUser }
      }
      const controlOnly = actions.every((action) => action.type === 'stop' || action.type === 'hangup')
      const inputLoad = tryLoadWinInput()
      if (!controlOnly) {
        if (!inputLoad.ok) {
          blocked.push(`koffi 原生输入不可用：${inputLoad.problem}`)
          return { executed, blocked, inspect: inspectLines, stopRequested, pausedByUser }
        }
        if (
          current.allowlist.length > 0 &&
          actions.some((action) => !ALLOWLIST_EXEMPT_TYPES.has(action.type))
        ) {
          let front = { process: '', title: '' }
          try {
            front = inputLoad.api.foreground()
          } catch {
            // 取不到前台窗口时按白名单不通过处理（fail-closed）
          }
          if (!foregroundAllowed(current.allowlist, front.process, front.title)) {
            blocked.push(
              `当前前台窗口（${front.process || '未知进程'} / ${front.title || '无标题'}）不在应用白名单（${current.allowlist.join('、')}）里，已拦下全部动作`,
            )
            return { executed, blocked, inspect: inspectLines, stopRequested, pausedByUser }
          }
        }
      }
      for (const action of actions) {
        if (action.type === 'stop' || action.type === 'hangup') {
          executed.push(action)
          current.actionsExecuted += 1
          stopRequested = true
          audit({ kind: 'action', sessionId: current.id, action: describeAction(action), result: 'ok' })
          break
        }
        if (!inputLoad.ok) {
          blocked.push(`koffi 原生输入不可用：${inputLoad.problem}`)
          break
        }
        if (!CONTROL_ACTION_TYPES.has(action.type) && current.actionsExecuted >= MAX_SESSION_ACTIONS) {
          const limitMessage = `本会话已执行 ${String(current.actionsExecuted)} 个动作，达到上限 ${String(MAX_SESSION_ACTIONS)}；已自动进入 Planner Hold，后续输入动作不再执行`
          blocked.push(limitMessage)
          applyPlannerHold(current, true, 'action-limit')
          audit({
            kind: 'action',
            sessionId: current.id,
            action: describeAction(action),
            result: 'blocked',
            detail: 'action-limit',
          })
          // 继续扫描后续动作：同一批里的控制动作（stop/hangup/release/inspect）仍放行
          continue
        }
        try {
          if (action.type === 'inspect') {
            const info = inputLoad.api.inspect(screen)
            inspectLines.push(
              `前台窗口：${info.foreground.process || '未知进程'} / ${info.foreground.title || '无标题'}；` +
                `当前屏幕 ${String(info.screen.width)}x${String(info.screen.height)} @ (${String(info.screen.x)},${String(info.screen.y)})；` +
                `虚拟桌面 ${String(info.virtualScreen.width)}x${String(info.virtualScreen.height)} @ (${String(info.virtualScreen.x)},${String(info.virtualScreen.y)})`,
            )
          } else if (action.type === 'release') {
            inputLoad.api.releaseHeld()
          } else {
            // 执行期间监测物理键鼠：用户一碰键盘/鼠标就中止当前动作、释放挂起输入并进入 Planner Hold。
            const controller = new AbortController()
            let userInterrupted = false
            let executeError: unknown = null
            const monitorTimer = setInterval(() => {
              try {
                if (inputLoad.api.probePhysicalInput()) {
                  userInterrupted = true
                  controller.abort()
                }
              } catch {
                // 探测失败不影响执行
              }
            }, 60)
            ;(monitorTimer as unknown as { unref?: () => void }).unref?.()
            const onSessionAbort = (): void => {
              controller.abort()
            }
            if (current.abort.signal.aborted) controller.abort()
            else current.abort.signal.addEventListener('abort', onSessionAbort, { once: true })
            try {
              inputLoad.api.beginPhysicalMonitor()
              await inputLoad.api.execute(action, screen, {
                actionDelayMs: config.actionDelayMs,
                signal: controller.signal,
              })
            } catch (error) {
              executeError = error
            } finally {
              clearInterval(monitorTimer)
              inputLoad.api.endPhysicalMonitor()
              current.abort.signal.removeEventListener('abort', onSessionAbort)
            }
            if (userInterrupted && !current.abort.signal.aborted) {
              pausedByUser = true
              applyPlannerHold(current, true, 'physical-input')
              releaseHeldInputs()
              blocked.push('检测到用户键鼠操作，已暂停模型（Planner Hold）并释放挂起输入')
              audit({
                kind: 'action',
                sessionId: current.id,
                action: describeAction(action),
                result: 'cancelled',
                detail: 'physical-input-pause',
              })
              break
            }
            if (executeError !== null) throw executeError
          }
          executed.push(action)
          current.actionsExecuted += 1
          audit({ kind: 'action', sessionId: current.id, action: describeAction(action), result: 'ok' })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const cancelled = message.includes('操作已取消')
          blocked.push(
            cancelled
              ? `执行 ${describeAction(action)} 前会话已停止`
              : `执行 ${describeAction(action)} 失败：${message}`,
          )
          audit({
            kind: 'action',
            sessionId: current.id,
            action: describeAction(action),
            result: cancelled ? 'cancelled' : 'error',
            detail: message,
          })
          break
        }
      }
      return { executed, blocked, inspect: inspectLines, stopRequested, pausedByUser }
    }

    /** 把模型计划里的动作过一遍禁用清单与风险分级。 */
    function evaluateActions(
      actions: LiveAction[],
      current: LiveSession,
    ): { allowed: LiveAction[]; blocked: string[]; confirmReason: string | null; overBudget: boolean } {
      const config = cfg()
      const allowed: LiveAction[] = []
      const blocked: string[] = []
      let confirmReason: string | null = null
      let overBudget = false
      for (const action of actions) {
        if (isActionDisabled(action.type, current.disabledActions)) {
          blocked.push(`动作「${describeAction(action)}」被禁用清单关掉了`)
          continue
        }
        const verdict = classifyAction(action, { confirmSensitive: config.confirmSensitive })
        if (verdict.verdict === 'block') {
          blocked.push(verdict.reason)
          continue
        }
        if (!CONTROL_ACTION_TYPES.has(action.type) && current.actionsExecuted >= MAX_SESSION_ACTIONS) {
          overBudget = true
          blocked.push(
            `本会话动作数已达上限（${String(MAX_SESSION_ACTIONS)}），${describeAction(action)} 未执行`,
          )
          continue
        }
        allowed.push(action)
        if (verdict.verdict === 'confirm' && confirmReason === null) confirmReason = verdict.reason
      }
      return { allowed, blocked, confirmReason, overBudget }
    }

    /** 开一场显式会话（已有会话先收掉）。 */
    async function start(input?: LiveStartInput): Promise<LiveStatusView> {
      const config = cfg()
      expireIfNeeded()
      if (session !== null) finishSession('replaced', '实时看屏会话被新会话替换')
      if (realtimeSession !== null) {
        const rt = realtimeSession
        realtimeSession = null
        rt.close('会话被替换')
        realtimeInfo = { ...realtimeInfo, state: 'closed' }
      }
      closeWake('开始实时看屏会话')
      const allowRaw = typeof input?.allowlist === 'string' ? input.allowlist : config.allowedApps
      const disabledRaw = typeof input?.disabledActions === 'string' ? input.disabledActions : config.disabledActions
      const requestedMinutes = Number(input?.durationMinutes ?? config.maxSessionMinutes)
      const minutes = Number.isFinite(requestedMinutes)
        ? Math.min(240, Math.max(1, Math.round(requestedMinutes)))
        : config.maxSessionMinutes
      const now = Date.now()
      const disabled = new Set<string>()
      for (const entry of splitRules(disabledRaw)) disabled.add(disabledNameOf(entry as LiveActionType))
      session = {
        id: `live-${now.toString(36)}-${randomBytes(3).toString('hex')}`,
        startedAt: now,
        expiresAt: now + minutes * 60_000,
        allowlist: splitRules(allowRaw),
        disabledActions: disabled,
        actionsExecuted: 0,
        lastMessage: '',
        pending: null,
        lastActivityAt: now,
        context: config.context,
        plannerHold: false,
        abort: new AbortController(),
        frames: { latest: null, byToken: new Map(), byRevision: new Map(), revisionSeq: 0 },
      }
      ensureExpiryTimer()
      const allowText = session.allowlist.length > 0 ? session.allowlist.join('、') : '不限应用'
      const disabledText = disabled.size > 0 ? `；禁用动作 ${[...disabled].join('、')}` : ''
      audit({
        kind: 'session-start',
        sessionId: session.id,
        detail: `minutes=${String(minutes)} allowlist=${session.allowlist.join(',') || '*'} disabled=${[...disabled].join(',') || '-'}`,
      })
      note(`实时看屏开始：${String(minutes)} 分钟；${allowText}${disabledText}`)
      return statusView()
    }

    /** 急停并收掉会话。 */
    async function stop(): Promise<LiveStatusView> {
      expireIfNeeded()
      const stopped = finishSession('user-stop', '实时看屏已停止')
      if (stopped === null && realtimeSession !== null) {
        const rt = realtimeSession
        realtimeSession = null
        rt.close('用户停止')
      }
      realtimeInfo = { ...realtimeInfo, active: false, state: 'closed' }
      return statusView()
    }

    /** 给一帧 + 一句指令，规划 → 安全判定 → 执行 → 返回标注 / 待确认。 */
    async function step(input: LiveStepInput): Promise<LiveStepResult> {
      const started = Date.now()
      const config = cfg()
      expireIfNeeded()
      const current = session
      if (current === null) throw new Error('实时看屏会话没有开始：先在实时看屏页点「开始实时看屏」')
      if (current.pending !== null) throw new Error('还有待确认的敏感动作：先确认或拒绝它，再发下一条指令')
      touch(current)
      const screen = parseScreenRect(input?.screen)
      if (screen === null) throw new Error('当前帧的屏幕矩形不合法（screen 需要 x/y/width/height 有限且宽高大于 0）')
      const text = typeof input?.instruction === 'string' ? input.instruction.trim().slice(0, 20_000) : ''
      const observe = input?.observe === true
      if (!observe && text === '') throw new Error('说点什么，或按「看一眼」只观察当前画面')
      const sha = parseAttachmentUrl(typeof input?.frameRef === 'string' ? input.frameRef : '')
      if (sha === null) throw new Error('frameRef 不是合法的附件引用（/api/attachments/<sha>）')
      const store = attachmentStore()
      if (!store.has(sha)) throw new Error('当前帧的附件已经不在了：重新采集一帧再试')
      let frameDataUrl = ''
      try {
        frameDataUrl = resolveImageForRequest(`/api/attachments/${sha}`)
      } catch (error) {
        throw new Error(`读不到当前帧：${error instanceof Error ? error.message : String(error)}`)
      } finally {
        // 原始帧读完即删：屏幕画面不长期留在附件仓库
        try {
          rmSync(store.pathOf(sha), { force: true })
        } catch {
          // 删不掉不影响这一轮
        }
      }

      // 回退模式的一步就是基于刚抓到的这一帧；记进帧状态供 ingress / 清层新鲜度校验。
      rememberFrame(current)
      const planState = plannerState()
      const base = {
        provider: planState.provider,
        model: planState.model,
        planner: planState.planner,
      }
      if (!planState.configured) {
        const message = `视觉规划器不可用：${planState.problem ?? '未配置'}`
        audit({ kind: 'error', sessionId: current.id, instruction: redact(text).slice(0, 1000), detail: message })
        return {
          ok: false,
          message,
          annotations: [],
          actions: [],
          executed: [],
          blocked: message,
          pendingConfirm: null,
          ...base,
          ms: Date.now() - started,
        }
      }

      const request: LivePlanRequest = {
        instruction: text,
        observe,
        frameDataUrl,
        allowlist: [...current.allowlist],
        disabledActions: [...current.disabledActions],
        context: current.context,
        previousMessage: current.lastMessage,
        signal: current.abort.signal,
      }
      const cancelledResult = (): LiveStepResult => ({
        ok: false,
        message: '实时看屏会话已停止，本轮规划已取消',
        annotations: [],
        actions: [],
        executed: [],
        blocked: '实时看屏会话已停止，本轮规划已取消',
        pendingConfirm: null,
        ...base,
        ms: Date.now() - started,
      })
      const stale = (): boolean => current.abort.signal.aborted || session !== current
      let plan: LiveModelPlan
      try {
        const realtime = registry.pickAvailable()
        if (realtime !== null) {
          const raw = await realtime.plan(request)
          if (stale()) return cancelledResult()
          const parsed = parsePlanArgs(raw)
          plan = {
            say: parsed.say === '' ? '（模型没有说明）' : parsed.say,
            annotations: parsed.annotations,
            actions: parsed.actions,
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(parsed.clearAnnotations === true ? { clearAnnotations: true } : {}),
            ...(parsed.confirm === undefined ? {} : { confirm: parsed.confirm }),
            ...(parsed.ingress === undefined ? {} : { ingress: parsed.ingress }),
            ...(parsed.clearIngress === undefined ? {} : { clearIngress: parsed.clearIngress }),
            ...(parsed.hold === undefined ? {} : { hold: parsed.hold }),
            ...(parsed.directive === undefined ? {} : { directive: parsed.directive }),
          }
        } else {
          const resolution = resolvePlannerEndpoint(config)
          if (!resolution.ok) throw new Error(resolution.problem)
          plan = await deepSeekPlan({ ...request, endpoint: resolution.endpoint })
          if (stale()) return cancelledResult()
        }
      } catch (error) {
        if (stale()) return cancelledResult()
        const message = error instanceof Error ? error.message : String(error)
        audit({ kind: 'error', sessionId: current.id, instruction: redact(text).slice(0, 1000), detail: message })
        note(`实时看屏规划失败：${message}`)
        return {
          ok: false,
          message,
          annotations: [],
          actions: [],
          executed: [],
          blocked: message,
          pendingConfirm: null,
          ...base,
          ms: Date.now() - started,
        }
      }
      if (stale()) return cancelledResult()
      current.lastMessage = plan.say.slice(0, 1000)
      if (plan.hold !== undefined || plan.directive !== undefined) {
        applyPlannerHold(current, plan.hold ?? current.plannerHold, 'model', plan.directive)
      }
      const plannedActions = observe ? [] : plan.actions
      const evaluation = evaluateActions(plannedActions, current)
      if (evaluation.overBudget && !current.plannerHold) {
        applyPlannerHold(current, true, 'action-limit')
      }
      const blockedReasons = [...evaluation.blocked]
      const clearCheck = checkClearFreshness(
        current,
        plan.clearAnnotations,
        plan.clearIngress,
        plan.ingress,
        Date.now(),
        config.frameFreshnessMs,
      )
      if (!clearCheck.ok) blockedReasons.push(clearCheck.reason)
      const clearAllowed = plan.clearAnnotations === true && clearCheck.ok
      if (current.plannerHold && evaluation.allowed.some((action) => !CONTROL_ACTION_TYPES.has(action.type))) {
        blockedReasons.push('Planner Hold 开启中，动作未执行')
        evaluation.allowed = evaluation.allowed.filter((action) => CONTROL_ACTION_TYPES.has(action.type))
        evaluation.confirmReason = null
      }
      const explicitConfirm = observe ? undefined : plan.confirm
      const confirmReason =
        explicitConfirm !== undefined
          ? explicitConfirm.detail !== ''
            ? `${explicitConfirm.title}：${explicitConfirm.detail}`
            : explicitConfirm.title
          : evaluation.confirmReason
      let executed: LiveAction[] = []
      let pendingConfirm: LivePendingConfirm | null = null

      if (observe) {
        // 观察模式不执行任何动作
      } else if (confirmReason !== null && evaluation.allowed.length > 0) {
        const token = randomUUID()
        const expiresAt = Date.now() + config.confirmTimeoutSeconds * 1000
        current.pending = {
          token,
          reason: confirmReason,
          actions: evaluation.allowed,
          expiresAt,
          screen,
          instruction: text,
        }
        pendingConfirm = { token, reason: confirmReason, actions: evaluation.allowed, expiresAt }
        audit({
          kind: 'step',
          sessionId: current.id,
          instruction: redact(text).slice(0, 1000),
          say: redact(plan.say).slice(0, 500),
          actions: evaluation.allowed.map(describeAction),
          annotations: plan.annotations.length,
          result: 'pending',
          detail: confirmReason,
        })
        note(
          `实时看屏等待确认：${redact(text).slice(0, 300)} → ${redact(plan.say).slice(0, 300)}（${evaluation.allowed.map(describeAction).join('; ')}）`,
        )
      } else if (evaluation.allowed.length > 0) {
        const outcome = await executeActions(evaluation.allowed, screen, current)
        executed = outcome.executed
        blockedReasons.push(...outcome.blocked)
        if (outcome.stopRequested) {
          finishSession('model-stop', '模型请求结束会话')
          emitLive({ type: 'closed', message: '模型请求结束会话' })
        }
      }

      if (pendingConfirm === null) {
        audit({
          kind: 'step',
          sessionId: current.id,
          instruction: redact(text).slice(0, 1000),
          say: redact(plan.say).slice(0, 500),
          actions: plannedActions.map(describeAction),
          executed: executed.map(describeAction),
          annotations: plan.annotations.length,
          result: blockedReasons.length > 0 ? 'blocked' : 'ok',
          ...(blockedReasons.length > 0 ? { detail: blockedReasons.join('；').slice(0, 1000) } : {}),
        })
        note(
          `实时看屏：${redact(text).slice(0, 300)} → ${redact(plan.say).slice(0, 300)}` +
            (executed.length > 0 ? `；已执行 ${executed.map(describeAction).join('; ')}` : '') +
            (blockedReasons.length > 0 ? `；拦截 ${blockedReasons.join('；').slice(0, 300)}` : ''),
        )
      }

      if (clearAllowed) emitLive({ type: 'annotations-clear' })
      if (plan.label !== undefined && plan.label !== '') emitLive({ type: 'label-updated', text: plan.label })
      if (blockedReasons.length > 0) {
        emitLive({ type: 'safety', message: blockedReasons.join('；').slice(0, 200) })
      }

      return {
        ok: true,
        message: plan.say,
        annotations: plan.annotations,
        actions: plannedActions,
        executed,
        ...(blockedReasons.length > 0 ? { blocked: blockedReasons.join('；') } : {}),
        pendingConfirm,
        ...base,
        ms: Date.now() - started,
      }
    }

    /** 确认 / 拒绝挂起的敏感动作（回退规划器与实时 function call 共用）。 */
    async function confirm(input: LiveConfirmInput): Promise<LiveStepResult> {
      const started = Date.now()
      expireIfNeeded()
      const current = session
      if (current === null) throw new Error('实时看屏会话没有开始或已经结束')
      const pending = current.pending
      if (pending === null || pending.token !== input?.token || Date.now() > pending.expiresAt) {
        current.pending = null
        throw new Error('没有待确认的敏感动作，或确认凭据已经过期')
      }
      current.pending = null
      touch(current)
      const pendingRealtime = pending.realtime
      const planState = plannerState()
      const base = { provider: planState.provider, model: planState.model, planner: planState.planner }
      if (input.approve !== true) {
        const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : ''
        audit({
          kind: 'confirm',
          sessionId: current.id,
          approved: false,
          actions: pending.actions.map(describeAction),
          result: 'rejected',
          ...(reason === '' ? {} : { detail: reason }),
        })
        note(`实时看屏拒绝动作：${pending.actions.map(describeAction).join('; ')}${reason === '' ? '' : `（${redact(reason)}）`}`)
        if (pendingRealtime !== undefined) {
          realtimeSession?.sendToolOutput(pendingRealtime.callId, {
            ok: false,
            error: `用户拒绝了这些动作：${reason || '未说明原因'}`,
          })
          emitLive({ type: 'annotations', annotations: [] })
        }
        return {
          ok: true,
          message: `已拒绝 ${String(pending.actions.length)} 个敏感动作${reason === '' ? '' : `：${reason}`}`,
          annotations: [],
          actions: pending.actions,
          executed: [],
          pendingConfirm: null,
          ...base,
          ms: Date.now() - started,
        }
      }
      const outcome = await executeActions(pending.actions, pending.screen, current)
      audit({
        kind: 'confirm',
        sessionId: current.id,
        approved: true,
        actions: pending.actions.map(describeAction),
        executed: outcome.executed.map(describeAction),
        result: outcome.blocked.length > 0 ? 'blocked' : 'ok',
        ...(outcome.blocked.length > 0 ? { detail: outcome.blocked.join('；').slice(0, 1000) } : {}),
      })
      note(
        `实时看屏确认执行：${outcome.executed.map(describeAction).join('; ') || '（无）'}` +
          (outcome.blocked.length > 0 ? `；拦截 ${outcome.blocked.join('；').slice(0, 300)}` : ''),
      )
      const message =
        outcome.blocked.length > 0
          ? `已确认，但执行中断：${outcome.blocked.join('；')}`
          : `已确认并执行 ${String(outcome.executed.length)} 个动作`
      if (pendingRealtime !== undefined) {
        if (pendingRealtime.clearAnnotations === true) emitLive({ type: 'annotations-clear' })
        realtimeSession?.sendToolOutput(pendingRealtime.callId, {
          ok: outcome.blocked.length === 0,
          say: pendingRealtime.say,
          executed: outcome.executed.map(describeAction),
          blocked: outcome.blocked,
          ...(outcome.inspect.length > 0 ? { observed: outcome.inspect } : {}),
        })
        emitLive({ type: 'annotations', annotations: pendingRealtime.annotations, text: pendingRealtime.say })
        if (pendingRealtime.label !== undefined && pendingRealtime.label !== '') {
          emitLive({ type: 'label-updated', text: pendingRealtime.label })
        }
      }
      if (outcome.stopRequested) {
        finishSession('model-stop', '模型请求结束会话')
        emitLive({ type: 'closed', message: '模型请求结束会话' })
      }
      return {
        ok: true,
        message,
        annotations: pendingRealtime !== undefined ? pendingRealtime.annotations : [],
        actions: pending.actions,
        executed: outcome.executed,
        ...(outcome.blocked.length > 0 ? { blocked: outcome.blocked.join('；') } : {}),
        pendingConfirm: null,
        ...base,
        ms: Date.now() - started,
      }
    }

    /** 处理实时模型发起的 live_computer function call：净化 → 安全 → 确认/执行 → 回填工具结果。 */
    async function handleRealtimeToolCall(call: QwenToolCall, current: LiveSession): Promise<void> {
      touch(current)
      const now = Date.now()
      const config = cfg()
      const parsed = parsePlanArgs(call.arguments)
      const parsedScreen = call.screen !== null ? parseScreenRect(call.screen) : null
      if (parsed.hold !== undefined || parsed.directive !== undefined) {
        applyPlannerHold(current, parsed.hold ?? current.plannerHold, 'model', parsed.directive)
      }
      const evaluation = evaluateActions(parsed.actions, current)
      if (evaluation.overBudget && !current.plannerHold) {
        applyPlannerHold(current, true, 'action-limit')
      }
      const blockedReasons = [...evaluation.blocked]
      let allowed = evaluation.allowed
      const screen: LiveScreenRect = parsedScreen ?? { x: 0, y: 0, width: 1920, height: 1080 }
      if (current.plannerHold && allowed.some((action) => !CONTROL_ACTION_TYPES.has(action.type))) {
        blockedReasons.push('Planner Hold 开启中，动作未执行')
        allowed = allowed.filter((action) => CONTROL_ACTION_TYPES.has(action.type))
        evaluation.confirmReason = null
      }
      if (parsedScreen === null && allowed.length > 0) {
        const needsScreen = allowed.filter((action) => !ALLOWLIST_EXEMPT_TYPES.has(action.type))
        if (needsScreen.length > 0) {
          blockedReasons.push('还没有收到画面帧（screen 未知），动作未执行')
          allowed = allowed.filter((action) => ALLOWLIST_EXEMPT_TYPES.has(action.type))
        }
      } else if (allowed.some((action) => FRESHNESS_GUARDED_TYPES.has(action.type))) {
        const fresh = resolveFreshness(current, parsed.ingress, now, config.frameFreshnessMs)
        if (!fresh.ok) {
          blockedReasons.push(`${fresh.reason}，动作未执行`)
          allowed = allowed.filter((action) => !FRESHNESS_GUARDED_TYPES.has(action.type))
        }
      }
      const clearCheck = checkClearFreshness(
        current,
        parsed.clearAnnotations,
        parsed.clearIngress,
        parsed.ingress,
        now,
        config.frameFreshnessMs,
      )
      if (!clearCheck.ok) blockedReasons.push(clearCheck.reason)
      const clearAllowed = parsed.clearAnnotations === true && clearCheck.ok
      if (current.pending !== null) {
        realtimeSession?.sendToolOutput(call.callId, {
          ok: false,
          error: '还有待确认的敏感动作，等用户先确认或拒绝',
        })
        return
      }
      if (parsed.actions.length > 0) emitLive({ type: 'tool-call', message: '执行动作中' })
      const explicitConfirm = parsed.confirm
      const confirmReason =
        explicitConfirm !== undefined
          ? explicitConfirm.detail !== ''
            ? `${explicitConfirm.title}：${explicitConfirm.detail}`
            : explicitConfirm.title
          : evaluation.confirmReason
      if (confirmReason !== null && allowed.length > 0) {
        const token = randomUUID()
        const expiresAt = Date.now() + config.confirmTimeoutSeconds * 1000
        current.pending = {
          token,
          reason: confirmReason,
          actions: allowed,
          expiresAt,
          screen,
          instruction: 'realtime',
          realtime: {
            callId: call.callId,
            name: call.name,
            say: parsed.say,
            annotations: parsed.annotations,
            blocked: blockedReasons,
            ...(parsed.label === undefined ? {} : { label: parsed.label }),
            ...(clearAllowed ? { clearAnnotations: true } : {}),
          },
        }
        const pendingConfirm: LivePendingConfirm = {
          token,
          reason: confirmReason,
          actions: allowed,
          expiresAt,
        }
        audit({
          kind: 'tool',
          sessionId: current.id,
          say: redact(parsed.say).slice(0, 500),
          actions: allowed.map(describeAction),
          annotations: parsed.annotations.length,
          result: 'pending',
          detail: confirmReason,
        })
        note(
          `实时看屏等待确认（实时）：${redact(parsed.say).slice(0, 300)}（${allowed.map(describeAction).join('; ')}）`,
        )
        emitLive({
          type: 'pending-confirm',
          pendingConfirm,
          text: parsed.say,
          message: confirmReason,
        })
        if (blockedReasons.length > 0) {
          emitLive({ type: 'safety', message: blockedReasons.join('；').slice(0, 200) })
        }
        return
      }
      let executed: LiveAction[] = []
      let inspectLines: string[] = []
      let stopRequested = false
      let pausedByUser = false
      if (allowed.length > 0) {
        const outcome = await executeActions(allowed, screen, current)
        executed = outcome.executed
        inspectLines = outcome.inspect
        stopRequested = outcome.stopRequested
        pausedByUser = outcome.pausedByUser
        blockedReasons.push(...outcome.blocked)
      }
      const failed = executed.length === 0 && blockedReasons.length > 0
      audit({
        kind: 'tool',
        sessionId: current.id,
        say: redact(parsed.say).slice(0, 500),
        actions: parsed.actions.map(describeAction),
        executed: executed.map(describeAction),
        annotations: parsed.annotations.length,
        result: failed ? 'blocked' : 'ok',
        ...(blockedReasons.length > 0 || inspectLines.length > 0
          ? { detail: [...blockedReasons, ...inspectLines].join('；').slice(0, 1000) }
          : {}),
      })
      note(
        `实时看屏（实时）：${redact(parsed.say).slice(0, 300)}` +
          (executed.length > 0 ? `；已执行 ${executed.map(describeAction).join('; ')}` : '') +
          (inspectLines.length > 0 ? `；检查 ${inspectLines.join('；').slice(0, 200)}` : '') +
          (blockedReasons.length > 0 ? `；拦截 ${blockedReasons.join('；').slice(0, 300)}` : ''),
      )
      if (clearAllowed) emitLive({ type: 'annotations-clear' })
      if (parsed.say !== '' || parsed.annotations.length > 0) {
        emitLive({ type: 'annotations', annotations: parsed.annotations, text: parsed.say })
      }
      if (parsed.label !== undefined && parsed.label !== '') {
        emitLive({ type: 'label-updated', text: parsed.label })
      }
      if (blockedReasons.length > 0) {
        emitLive({ type: 'safety', message: blockedReasons.join('；').slice(0, 200) })
      }
      const output = {
        ok: !failed,
        say: parsed.say,
        executed: executed.map(describeAction),
        blocked: blockedReasons,
        ...(inspectLines.length > 0 ? { observed: inspectLines } : {}),
        ...(stopRequested ? { stopping: true } : {}),
        ...(pausedByUser ? { paused: true, plannerHold: current.plannerHold } : {}),
        ...(parsed.hold !== undefined || parsed.directive !== undefined
          ? { plannerHold: current.plannerHold }
          : {}),
        ...(failed ? { error: blockedReasons.join('；') } : {}),
      }
      if (stopRequested) {
        realtimeSession?.sendToolOutputOnly(call.callId, output)
        finishSession('model-stop', '模型请求结束会话')
        emitLive({ type: 'closed', message: '模型请求结束会话' })
      } else {
        realtimeSession?.sendToolOutput(call.callId, output)
      }
    }

    /** 开实时链路（Qwen 百炼 WebSocket；token 不出宿主）。 */
    async function realtimeStart(input?: LiveRealtimeStartInput): Promise<LiveStatusView> {
      expireIfNeeded()
      const current = session
      if (current === null) throw new Error('实时看屏会话没有开始：先点侧栏开关开始会话')
      touch(current)
      const config = cfg()
      const choice = normalizeRealtimeProvider(
        typeof input?.provider === 'string' ? input.provider : config.realtimeProvider,
      )
      if (choice === 'fallback') {
        throw new Error('当前设置是回退模式（fallback），不能开启实时链路；在设置里把实时模型切回 qwen 或 auto')
      }
      const cred = providerCredential(config)
      if (cred.problem !== undefined) throw new Error(`实时模型未配置：${cred.problem}`)
      const model = (
        typeof input?.model === 'string' && input.model.trim() !== ''
          ? input.model.trim()
          : resolveRealtimeModel(config)
      ).slice(0, 200)
      const voice = (
        typeof input?.voice === 'string' && input.voice.trim() !== ''
          ? input.voice.trim()
          : config.realtimeVoice
      ).slice(0, 80)
      const realtimeConfig: LiveComputerConfig = { ...config, realtimeModel: model, realtimeVoice: voice }
      if (realtimeSession !== null) {
        realtimeSession.close('重新连接')
        realtimeSession = null
      }
      realtimeInfo = { active: true, provider: 'qwen', model, state: 'connecting' }
      const instructions = buildRealtimeInstructions(
        config,
        typeof input?.instructions === 'string' ? input.instructions : config.realtimeInstructions,
      )
      let sessionRef: QwenRealtimeSession | null = null
      sessionRef = new QwenRealtimeSession({
        config: realtimeConfig,
        apiKey: cred.value,
        instructions,
        onEvent: (event) => {
          if ((event.type === 'error' || event.type === 'ready') && realtimeSession !== sessionRef) return
          if (event.type === 'closed' && realtimeSession !== null && realtimeSession !== sessionRef) return
          if (
            event.type === 'ready' ||
            event.type === 'speech-started' ||
            event.type === 'voice-activity' ||
            event.type === 'user-transcript' ||
            event.type === 'assistant-done' ||
            event.type === 'pending-confirm' ||
            event.type === 'annotations'
          ) {
            touch(session)
          }
          if (event.type === 'ready') {
            realtimeInfo = { ...realtimeInfo, state: 'ready' }
          } else if (event.type === 'error') {
            realtimeInfo = { ...realtimeInfo, state: 'error', problem: event.error }
          } else if (event.type === 'closed') {
            realtimeInfo = { ...realtimeInfo, state: 'closed' }
            if (realtimeSession === sessionRef) realtimeSession = null
          }
          emitLive(event)
        },
        onToolCall: (call) => handleRealtimeToolCall(call, current),
      })
      realtimeSession = sessionRef
      audit({ kind: 'realtime', sessionId: current.id, detail: `provider=qwen model=${model} voice=${voice}` })
      note(`实时看屏连接模型：${model}（qwen）`)
      try {
        sessionRef.connect()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (realtimeSession === sessionRef) realtimeSession = null
        realtimeInfo = { active: false, provider: 'qwen', model, state: 'error', problem: message }
        throw new Error(message)
      }
      emitLive({ type: 'info', message: `正在连接实时模型 ${model}` })
      return statusView()
    }

    /** 送一块实时音频（base64 PCM16 16k 单声道）。 */
    async function realtimeAudio(input: LiveRealtimeAudioInput): Promise<void> {
      const current = realtimeSession
      if (current === null) throw new Error('实时会话没有开始')
      const audio = typeof input?.audio === 'string' ? input.audio : ''
      current.sendAudio(audio)
    }

    /** 送一帧实时画面（base64 JPEG + 主屏物理矩形）。 */
    async function realtimeImage(input: LiveRealtimeImageInput): Promise<void> {
      const current = realtimeSession
      if (current === null) throw new Error('实时会话没有开始')
      const screen = parseScreenRect(input?.screen)
      if (screen === null) throw new Error('画面帧缺少合法的 screen 矩形')
      const image = typeof input?.image === 'string' ? input.image : ''
      const frame =
        input?.frame !== null && typeof input?.frame === 'object' && !Array.isArray(input.frame)
          ? input.frame
          : undefined
      rememberFrame(session, frame)
      current.sendImage(image, screen)
    }

    /** 发一条实时文字输入。 */
    async function realtimeText(input: LiveRealtimeTextInput): Promise<void> {
      const current = realtimeSession
      if (current === null) throw new Error('实时会话没有开始')
      const text = typeof input?.text === 'string' ? input.text.trim().slice(0, 20_000) : ''
      if (text === '') throw new Error('文字输入不能为空')
      current.sendText(text)
      const live = session
      if (live !== null) {
        touch(live)
        audit({ kind: 'realtime', sessionId: live.id, instruction: redact(text).slice(0, 1000) })
        note(`实时看屏（用户文字）：${redact(text).slice(0, 500)}`)
      }
      emitLive({ type: 'user-transcript', text, final: true })
    }

    /** 更新会话上下文：写配置；活动会话里同步给模型并落日志。 */
    async function setContext(input: LiveContextInput): Promise<LiveStatusView> {
      const text = typeof input?.text === 'string' ? input.text.trim().slice(0, 8000) : ''
      writePluginConfig(CONFIG_KEY, { context: text })
      invalidateConfig()
      const current = session
      if (current !== null) {
        current.context = text
        touch(current)
        audit({
          kind: 'realtime',
          sessionId: current.id,
          detail: `context-updated length=${String(text.length)}`,
        })
        note(`实时看屏上下文已更新：${redact(text).slice(0, 300) || '（清空）'}`)
      }
      if (realtimeSession !== null) {
        realtimeSession.sendContext(
          `[Updated session context — apply for the rest of this session]:\n${text}`,
        )
      }
      emitLive({ type: 'info', message: text === '' ? '会话上下文已清空' : '会话上下文已更新' })
      return statusView()
    }

    /** 切换 Planner Hold：开启时模型的新动作暂停执行（控制类仍放行）。 */
    async function setPlannerHold(input: LivePlannerHoldInput): Promise<LiveStatusView> {
      expireIfNeeded()
      const hold = input?.hold === true
      const current = session
      if (current !== null) {
        current.plannerHold = hold
        touch(current)
        audit({ kind: 'realtime', sessionId: current.id, detail: `planner-hold=${String(hold)}` })
        note(hold ? '实时看屏进入 Planner Hold：模型的新动作暂停执行' : '实时看屏已退出 Planner Hold')
      }
      emitLive({ type: 'planner-setting', hold })
      return statusView()
    }

    /** 切换运行偏好（系统音频 / 本地朗读）并写回配置。 */
    async function setPreference(input: LivePreferenceInput): Promise<LiveStatusView> {
      expireIfNeeded()
      const key = input?.key
      if (key !== 'systemAudio' && key !== 'readback') {
        throw new Error('只支持切换 systemAudio / readback 两个运行偏好')
      }
      const value = input?.value === true
      writePluginConfig(CONFIG_KEY, { [key]: value })
      invalidateConfig()
      const current = session
      if (current !== null) {
        touch(current)
        audit({ kind: 'realtime', sessionId: current.id, detail: `pref-${key}=${String(value)}` })
        note(`实时看屏偏好：${key}=${String(value)}`)
      }
      emitLive({
        type: 'info',
        message:
          key === 'systemAudio'
            ? value
              ? '系统音频已开启'
              : '系统音频已关闭'
            : value
              ? '本地朗读已开启'
              : '本地朗读已关闭',
      })
      return statusView()
    }

    /** 关闭实时链路（管线由界面/会话收尾；幂等）。 */
    async function realtimeStop(): Promise<LiveStatusView> {
      if (realtimeSession !== null) {
        realtimeSession.close('用户停止')
        realtimeSession = null
        realtimeInfo = { ...realtimeInfo, state: 'closed' }
      }
      return statusView()
    }

    /**
     * 开唤醒词监听：按设置选识别引擎。
     *
     * - `qwen`：连一个轻量的 Qwen 实时会话（纯文本、手动 commit、只收转写），界面按本地 VAD
     *   分段送 PCM，宿主用转写结果匹配口令；
     * - `local`：完全离线——界面仍按本地 VAD 分段送 PCM，宿主缓存片段，`wakeCommit` 时拼成
     *   WAV 交给 local-asr 插件的 `sensevoice-small-int8` 识别并匹配口令；
     * - `auto`：本地模型已就绪时走 local，否则回退 qwen。
     *
     * 命中后关闭监听并广播 wake-detected，界面收到后自动开始实时看屏会话。
     */
    async function wakeStart(): Promise<LiveStatusView> {
      expireIfNeeded()
      const config = cfg()
      /** 记录唤醒配置 / 权限错误并抛出（带 permanent 标记，界面据此停止自动重试）。 */
      const failWake = (message: string, engine?: 'local' | 'qwen'): never => {
        const permanent = isPermanentWakeError(message)
        wakeInfo = {
          state: 'error',
          problem: message,
          ...(engine === undefined ? {} : { engine }),
          ...(permanent ? { permanent: true } : {}),
        }
        const error = new Error(message) as Error & { permanent?: boolean }
        error.permanent = permanent
        emitLive({
          type: 'wake-state',
          active: false,
          error: message,
          message,
          ...(permanent ? { permanent: true } : {}),
        })
        throw error
      }
      if (!config.wakeWordEnabled) {
        return failWake('设置里没有开启唤醒词监听（wakeWordEnabled），先在设置里打开')
      }
      if (session !== null) {
        throw new Error('实时看屏会话进行中，唤醒词监听会等会话结束后恢复')
      }
      const targetPhrase = config.wakeWordPhrase
      const localService = ctx.get('localAsr')
      const localReady = localService !== undefined && localService.ready()
      const engineChoice = config.wakeWordAsr
      let engine: 'local' | 'qwen'
      if (engineChoice === 'local') {
        if (localService === undefined) {
          return failWake(
            '唤醒词识别设成了本地离线，但本地语音识别插件（local-asr）没开：去插件中心把它打开，或把识别引擎改成自动 / Qwen',
            'local',
          )
        }
        if (!localReady) {
          const status = localService.status()
          const detail = status.problem === undefined ? '' : `（${status.problem}）`
          return failWake(
            `唤醒词识别设成了本地离线，但本地语音识别模型还没准备好${detail}：请先到 设置 → 语音输入 → 本地语音识别 下载模型`,
            'local',
          )
        }
        engine = 'local'
      } else if (engineChoice === 'auto' && localReady) {
        engine = 'local'
      } else {
        const choice = normalizeRealtimeProvider(config.realtimeProvider)
        if (choice === 'fallback') {
          return failWake(
            engineChoice === 'auto'
              ? '唤醒词监听需要本地离线语音模型或实时模型（Qwen）：本地模型还没下载，当前实时来源又是回退模式（fallback）'
              : '唤醒词监听需要实时模型（Qwen）；当前设置是回退模式（fallback）',
          )
        }
        const cred = providerCredential(config)
        if (cred.problem !== undefined) {
          return failWake(
            engineChoice === 'auto'
              ? `唤醒词监听需要本地离线语音模型或实时模型凭据：本地模型还没下载，且 ${cred.problem}`
              : `唤醒词监听需要实时模型凭据：${cred.problem}`,
          )
        }
        engine = 'qwen'
      }
      closeWake('重新连接唤醒词监听')
      if (engine === 'local') {
        wakeLocal = { chunks: [], bytes: 0, queue: Promise.resolve(), abort: null }
        wakeInfo = { state: 'ready', engine: 'local' }
        audit({
          kind: 'realtime',
          detail: `wake-listening engine=local model=sensevoice-small-int8 phrase=${redact(targetPhrase)}`,
        })
        emitLive({ type: 'wake-state', active: true, text: targetPhrase })
        return statusView()
      }
      const cred = providerCredential(config)
      if (cred.problem !== undefined) {
        return failWake(`唤醒词监听需要实时模型凭据：${cred.problem}`)
      }
      const model = resolveRealtimeModel(config)
      wakeInfo = { state: 'connecting', engine: 'qwen' }
      let sessionRef: QwenRealtimeSession | null = null
      sessionRef = new QwenRealtimeSession({
        config,
        apiKey: cred.value,
        instructions: buildWakeInstructions(targetPhrase),
        mode: 'wake',
        onEvent: (event) => {
          if (wakeSession !== sessionRef) return
          if (event.type === 'ready') {
            wakeInfo = { state: 'ready', engine: 'qwen' }
            audit({ kind: 'realtime', detail: `wake-listening engine=qwen model=${model} phrase=${redact(targetPhrase)}` })
            emitLive({ type: 'wake-state', active: true, text: targetPhrase })
            return
          }
          if (event.type === 'user-transcript' && event.final === true) {
            const transcript = typeof event.text === 'string' ? event.text : ''
            // 每段转写都按当前设置里的口令匹配：用户刚改了唤醒词也能立即生效。
            const activePhrase = cfg().wakeWordPhrase
            if (!matchWakePhrase(transcript, activePhrase)) return
            wakeSession = null
            wakeInfo = { state: 'idle' }
            sessionRef?.close('唤醒词命中')
            audit({ kind: 'realtime', detail: `wake-detected engine=qwen phrase=${redact(activePhrase)}` })
            emitLive({ type: 'wake-state', active: false })
            emitLive({ type: 'wake-detected', text: activePhrase })
            return
          }
          if (event.type === 'error') {
            const message = event.error ?? event.message ?? '唤醒词监听失败'
            const permanent = isPermanentWakeError(message)
            wakeSession = null
            wakeInfo = {
              state: 'error',
              problem: message,
              engine: 'qwen',
              ...(permanent ? { permanent: true } : {}),
            }
            sessionRef?.close('唤醒词监听出错')
            emitLive({
              type: 'wake-state',
              active: false,
              error: message,
              message,
              ...(permanent ? { permanent: true } : {}),
            })
            return
          }
          if (event.type === 'closed') {
            const message = event.message ?? ''
            wakeSession = null
            wakeInfo = { state: 'closed', engine: 'qwen', ...(message === '' ? {} : { problem: message }) }
            emitLive({
              type: 'wake-state',
              active: false,
              message: message === '' ? '唤醒词监听连接已关闭' : message,
            })
          }
        },
        onToolCall: () => undefined,
      })
      wakeSession = sessionRef
      try {
        sessionRef.connect()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (wakeSession === sessionRef) wakeSession = null
        const permanent = isPermanentWakeError(message)
        wakeInfo = { state: 'error', problem: message, engine: 'qwen', ...(permanent ? { permanent: true } : {}) }
        const wrapped = new Error(message) as Error & { permanent?: boolean }
        wrapped.permanent = permanent
        throw wrapped
      }
      return statusView()
    }

    /** 送一块唤醒词监听音频（只由界面在本地 VAD 判定人声时发送）。 */
    async function wakeAudio(input: LiveRealtimeAudioInput): Promise<void> {
      const audio = typeof input?.audio === 'string' ? input.audio : ''
      if (audio === '') return
      if (wakeSession !== null) {
        wakeSession.sendAudio(audio)
        return
      }
      const local = wakeLocal
      if (local === null || wakeInfo.state !== 'ready') return
      const chunk = Buffer.from(audio, 'base64')
      if (chunk.length === 0 || chunk.length > WAKE_LOCAL_MAX_BYTES) return
      // 正常 VAD 片段最长 12 秒（约 384KB PCM）；这里留足余量，异常堆积时丢弃旧块。
      if (local.bytes + chunk.length > WAKE_LOCAL_MAX_BYTES) {
        local.chunks = []
        local.bytes = 0
      }
      local.chunks.push(chunk)
      local.bytes += chunk.length
    }

    /**
     * 提交当前人声片段：Qwen 引擎发 `input_audio_buffer.commit`；本地引擎把缓存的 PCM
     * 拼成 WAV 交给 local-asr 识别，命中口令后广播 wake-detected。
     *
     * 本地识别在后台队列里跑，本方法立即返回（不阻塞界面继续送下一段语音）。
     */
    async function wakeCommit(): Promise<void> {
      const current = wakeSession
      if (current !== null) {
        current.commitAudioBuffer()
        return
      }
      const local = wakeLocal
      if (local === null) return
      const chunks = local.chunks
      local.chunks = []
      local.bytes = 0
      if (chunks.length === 0) return
      const pcm = Buffer.concat(chunks)
      if (pcm.length === 0) return
      const wav = Buffer.concat([Buffer.from(buildWavHeader(pcm.length)), pcm])
      const targetPhrase = cfg().wakeWordPhrase
      local.queue = local.queue
        .then(async () => {
          if (wakeLocal !== local) return
          const service = ctx.get('localAsr')
          if (service === undefined) return
          const controller = new AbortController()
          local.abort = controller
          try {
            const result = await service.transcribe({ audio: wav, language: 'auto' }, controller.signal)
            if (wakeLocal !== local) return
            local.abort = null
            const transcript = typeof result.text === 'string' ? result.text : ''
            if (!matchWakePhrase(transcript, targetPhrase)) return
            wakeLocal = null
            wakeInfo = { state: 'idle' }
            audit({ kind: 'realtime', detail: `wake-detected engine=local phrase=${redact(targetPhrase)}` })
            emitLive({ type: 'wake-state', active: false })
            emitLive({ type: 'wake-detected', text: targetPhrase })
          } catch (error) {
            if (wakeLocal !== local) return
            local.abort = null
            wakeLocal = null
            const message = error instanceof Error ? error.message : String(error)
            const permanent = isPermanentWakeError(message)
            wakeInfo = { state: 'error', problem: message, engine: 'local', ...(permanent ? { permanent: true } : {}) }
            audit({ kind: 'error', detail: `wake-local ${redact(message)}` })
            emitLive({
              type: 'wake-state',
              active: false,
              error: message,
              message,
              ...(permanent ? { permanent: true } : {}),
            })
          }
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          audit({ kind: 'error', detail: `wake-local ${redact(message)}` })
        })
    }

    /** 停止唤醒词监听（幂等）。 */
    async function wakeStop(): Promise<LiveStatusView> {
      const had = wakeActive()
      closeWake('停止唤醒词监听')
      if (had) emitLive({ type: 'wake-state', active: false })
      return statusView()
    }

    const service: LiveComputerService = {
      start,
      stop,
      status: statusView,
      step,
      confirm,
      registerProvider: (provider: RealtimeModelProvider) => registry.register(provider),
      realtimeStart,
      realtimeAudio,
      realtimeImage,
      realtimeText,
      setContext,
      setPlannerHold,
      setPreference,
      realtimeStop,
      wakeStart,
      wakeAudio,
      wakeCommit,
      wakeStop,
    }
    ctx.provide('liveComputer', service)

    // 周期检查：仅在会话进行中启用（无会话时完全不走定时器，也不读配置）。
    ctx.effect(() => () => {
      stopExpiryTimer()
    }, 'live-computer: expiry timer')

    // 宿主退出（dsc/exit）同步收尾：先抬键（即使没有会话），再结束会话 / 关实时连接 / 唤醒监听。
    const cleanupOnHostExit = (): void => {
      releaseHeldInputs()
      const current = session
      if (current !== null) finishSession('host-exit', '宿主退出，实时看屏已停止')
      if (realtimeSession !== null) {
        const rt = realtimeSession
        realtimeSession = null
        rt.close('宿主退出')
        realtimeInfo = { ...realtimeInfo, active: false, state: 'closed' }
      }
      closeWake('宿主退出')
      stopExpiryTimer()
    }
    ctx.on('dsc/exit', cleanupOnHostExit)
    ctx.effect(() => {
      const onProcessExit = (): void => {
        releaseHeldInputs()
      }
      process.on('exit', onProcessExit)
      return () => {
        process.off('exit', onProcessExit)
      }
    }, 'live-computer: process exit safety')

    // 快照面：界面侧栏 / 诊断读它；缺席时（插件关着）界面按「未启动」画。
    ctx.effect(
      () =>
        ctx.surfaces.register('liveComputer', (): LiveSurface => {
          const status = statusView()
          return {
            active: status.active,
            planner: status.planner,
            configured: status.configured,
            ...(status.problem === undefined ? {} : { problem: status.problem }),
            provider: status.provider,
            model: status.model,
            actionsExecuted: status.actionsExecuted,
            pendingConfirm: status.pendingConfirm,
          }
        }),
      'live-computer: surfaces.register',
    )

    // 设置分区：端点/模型/白名单/禁用动作/敏感确认/会话上限/动作间隔/审计 + 两个按钮。
    const section = createLiveSection({
      getConfig: cfg,
      status: () => {
        const status = statusView()
        const koffiLoad = tryLoadWinInput()
        return {
          planner: status.planner,
          provider: status.provider,
          model: status.model,
          configured: status.configured,
          ...(status.problem === undefined ? {} : { problem: status.problem }),
          koffi: koffiLoad.ok ? { available: true } : { available: false, problem: koffiLoad.problem },
        }
      },
      stop: async () => {
        await stop()
      },
      saveConfig: (patch) => {
        writePluginConfig(CONFIG_KEY, patch)
        invalidateConfig()
        // 设置页保存后通知界面刷新 liveStatus（唤醒词开关等运行偏好即时生效）
        emitLive({ type: 'preferences' })
      },
    })
    ctx.effect(() => ctx.settings.registerSection(section, { inSettings: true }), 'live-computer: settings.registerSection')

    // 插件被停用 / 卸载时收掉进行中的会话（界面侧由 live-stop-requested 或状态收尾）。
    ctx.effect(
      () => () => {
        finishSession('plugin-dispose', '实时看屏会话随插件停用结束')
        if (realtimeSession !== null) {
          const rt = realtimeSession
          realtimeSession = null
          rt.close('插件停用')
          realtimeInfo = { ...realtimeInfo, state: 'closed' }
        }
        closeWake('插件停用')
      },
      'live-computer: dispose session',
    )
  },
}
