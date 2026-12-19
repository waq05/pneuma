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
import type {
  LiveAction,
  LiveActionType,
  LiveConfirmInput,
  LiveModelPlan,
  LivePendingConfirm,
  LivePlanRequest,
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

/** 挂起确认的有效期（毫秒）：过期后确认会被拒，避免确认一个早就过时的动作。 */
const CONFIRM_TTL_MS = 120_000

/** 一条独立审计记录（`~/.dsc/audit/live-computer.jsonl`）。 */
interface LiveAuditRecord {
  ts: number
  kind: 'session-start' | 'session-stop' | 'step' | 'action' | 'confirm' | 'error'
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
}

interface PendingState {
  token: string
  reason: string
  actions: LiveAction[]
  expiresAt: number
  screen: LiveScreenRect
  instruction: string
}

/** 插件配置读盘（每次现读，设置页保存后立即生效）。 */
export const liveComputerPlugin: Plugin.Object = {
  name: 'live-computer',
  inject: ['settings', 'surfaces', 'session'],
  provide: 'liveComputer',
  apply(ctx, passed) {
    const registry = new LiveProviderRegistry()
    let session: LiveSession | null = null

    const cfg = (): LiveComputerConfig => resolveLiveConfig(passed)
    const home = (): string => ctx.settings.about().home

    /** 写一行独立审计（失败吞掉：审计不该卡住动作）。 */
    const audit = (record: Omit<LiveAuditRecord, 'ts'>): void => {
      const config = cfg()
      if (!config.auditEnabled) return
      try {
        const file = liveAuditFilePath(home())
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, `${JSON.stringify({ ts: Date.now(), ...record })}\n`, 'utf8')
      } catch {
        // 磁盘问题不影响会话
      }
    }

    /** 把模型可见的一步摘要落进当前会话日志（不落原始画面字节）。 */
    const note = (text: string): void => {
      try {
        ctx.session.current().appendNote('live-computer', text)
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
      const realtime = registry.pickAvailable()
      if (realtime !== null) {
        return { planner: 'realtime', provider: 'realtime', model: realtime.id, configured: true }
      }
      const resolution = resolvePlannerEndpoint(cfg())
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

    /** 会话到点自动收摊；同时清掉过期的待确认动作。 */
    const expireIfNeeded = (): void => {
      const now = Date.now()
      if (session !== null && now >= session.expiresAt) {
        const old = session
        session = null
        audit({ kind: 'session-stop', sessionId: old.id, detail: 'timeout' })
        note('实时看屏会话到点自动结束')
        return
      }
      if (session?.pending !== null && session?.pending !== undefined && now > session.pending.expiresAt) {
        session.pending = null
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
      }
    }

    /** 执行一串已经过安全判定的动作；失败即停并如实回报。 */
    async function executeActions(
      actions: LiveAction[],
      screen: LiveScreenRect,
      current: LiveSession,
    ): Promise<{ executed: LiveAction[]; blocked: string[] }> {
      const config = cfg()
      const executed: LiveAction[] = []
      const blocked: string[] = []
      if (actions.length === 0) return { executed, blocked }
      const inputLoad = tryLoadWinInput()
      if (!inputLoad.ok) {
        blocked.push(`koffi 原生输入不可用：${inputLoad.problem}`)
        return { executed, blocked }
      }
      if (current.allowlist.length > 0 && actions.some((action) => action.type !== 'wait')) {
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
          return { executed, blocked }
        }
      }
      for (const action of actions) {
        try {
          await inputLoad.api.execute(action, screen, { actionDelayMs: config.actionDelayMs })
          executed.push(action)
          current.actionsExecuted += 1
          audit({ kind: 'action', sessionId: current.id, action: describeAction(action), result: 'ok' })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          blocked.push(`执行 ${describeAction(action)} 失败：${message}`)
          audit({ kind: 'action', sessionId: current.id, action: describeAction(action), result: 'error', detail: message })
          break
        }
      }
      return { executed, blocked }
    }

    /** 把模型计划里的动作过一遍禁用清单与风险分级。 */
    function evaluateActions(
      actions: LiveAction[],
      current: LiveSession,
    ): { allowed: LiveAction[]; blocked: string[]; confirmReason: string | null } {
      const config = cfg()
      const allowed: LiveAction[] = []
      const blocked: string[] = []
      let confirmReason: string | null = null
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
        allowed.push(action)
        if (verdict.verdict === 'confirm' && confirmReason === null) confirmReason = verdict.reason
      }
      return { allowed, blocked, confirmReason }
    }

    /** 开一场显式会话（已有会话先收掉）。 */
    async function start(input?: LiveStartInput): Promise<LiveStatusView> {
      const config = cfg()
      expireIfNeeded()
      if (session !== null) {
        const old = session
        session = null
        audit({ kind: 'session-stop', sessionId: old.id, detail: 'replaced' })
        note('实时看屏会话被新会话替换')
      }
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
      }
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
      if (session !== null) {
        const old = session
        session = null
        audit({ kind: 'session-stop', sessionId: old.id, detail: 'user-stop' })
        note('实时看屏已停止')
      }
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
        previousMessage: current.lastMessage,
        signal: new AbortController().signal,
      }
      let plan: LiveModelPlan
      try {
        const realtime = registry.pickAvailable()
        if (realtime !== null) {
          const raw = await realtime.plan(request)
          const parsed = parsePlanArgs(raw)
          plan = {
            say: parsed.say === '' ? '（模型没有说明）' : parsed.say,
            annotations: parsed.annotations,
            actions: parsed.actions,
          }
        } else {
          const resolution = resolvePlannerEndpoint(config)
          if (!resolution.ok) throw new Error(resolution.problem)
          plan = await deepSeekPlan({ ...request, endpoint: resolution.endpoint })
        }
      } catch (error) {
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
      current.lastMessage = plan.say.slice(0, 1000)
      const plannedActions = observe ? [] : plan.actions
      const evaluation = evaluateActions(plannedActions, current)
      const blockedReasons = [...evaluation.blocked]
      let executed: LiveAction[] = []
      let pendingConfirm: LivePendingConfirm | null = null

      if (observe) {
        // 观察模式不执行任何动作
      } else if (evaluation.confirmReason !== null && evaluation.allowed.length > 0) {
        const token = randomUUID()
        const expiresAt = Date.now() + CONFIRM_TTL_MS
        current.pending = {
          token,
          reason: evaluation.confirmReason,
          actions: evaluation.allowed,
          expiresAt,
          screen,
          instruction: text,
        }
        pendingConfirm = { token, reason: evaluation.confirmReason, actions: evaluation.allowed, expiresAt }
        audit({
          kind: 'step',
          sessionId: current.id,
          instruction: redact(text).slice(0, 1000),
          say: redact(plan.say).slice(0, 500),
          actions: evaluation.allowed.map(describeAction),
          annotations: plan.annotations.length,
          result: 'pending',
          detail: evaluation.confirmReason,
        })
        note(
          `实时看屏等待确认：${redact(text).slice(0, 300)} → ${redact(plan.say).slice(0, 300)}（${evaluation.allowed.map(describeAction).join('; ')}）`,
        )
      } else if (evaluation.allowed.length > 0) {
        const outcome = await executeActions(evaluation.allowed, screen, current)
        executed = outcome.executed
        blockedReasons.push(...outcome.blocked)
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

    /** 确认 / 拒绝挂起的敏感动作。 */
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
      return {
        ok: true,
        message:
          outcome.blocked.length > 0
            ? `已确认，但执行中断：${outcome.blocked.join('；')}`
            : `已确认并执行 ${String(outcome.executed.length)} 个动作`,
        annotations: [],
        actions: pending.actions,
        executed: outcome.executed,
        ...(outcome.blocked.length > 0 ? { blocked: outcome.blocked.join('；') } : {}),
        pendingConfirm: null,
        ...base,
        ms: Date.now() - started,
      }
    }

    const service: LiveComputerService = {
      start,
      stop,
      status: statusView,
      step,
      confirm,
      registerProvider: (provider: RealtimeModelProvider) => registry.register(provider),
    }
    ctx.provide('liveComputer', service)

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
      },
    })
    ctx.effect(() => ctx.settings.registerSection(section, { inSettings: true }), 'live-computer: settings.registerSection')

    // 插件被停用 / 卸载时收掉进行中的会话（界面侧由 live-stop-requested 或页内状态收尾）。
    ctx.effect(
      () => () => {
        if (session !== null) {
          const old = session
          session = null
          audit({ kind: 'session-stop', sessionId: old.id, detail: 'plugin-dispose' })
        }
      },
      'live-computer: dispose session',
    )
  },
}
