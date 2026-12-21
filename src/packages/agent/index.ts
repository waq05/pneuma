/**
 * agent 插件：provide `agent` 服务——按会话常驻的 ReAct 循环注册表（0.6.48 对齐 dsh）。
 *
 * 0.6.47 之前全局只有一个 MiniAgent，切会话 = 换掉它底下的会话并 abort 当前轮
 * （中止收尾的工具结果还会误写进新会话的日志）。0.6.48 起改为**每个会话一个常驻
 * agent**：切换只换「当前查看」指向，正在跑的轮次留在后台继续跑完（dsh 的
 * AgentRegistry + UI 订阅语义）；完全闲下来又不是当前查看的 agent 就地收摊，
 * 释放写租约与内存——资源占用与旧模型相当，只是运行中的多留一份。
 *
 * 事件路由是这套模型的另一半：只有当前查看 agent 的事件进转录（后台 agent 的
 * delta/工具卡留在各自会话的 jsonl 里，切回去时按日志重放）；回合起止则以
 * dsc/turn-start / dsc/turn-end（带会话归属）与 dsc/agent-status（跨会话状态点）
 * 广播，消费方按 sessionId 自己认领。
 *
 * 另外干两件实事：把用量落一条到 `~/.dsc/usage/usage.jsonl`（设置「用量统计」的数据源，
 * 按发起回合的会话记账），以及把「一轮干净结束」广播成 `dsc/turn-end`。
 *
 * @module dsc/plugins/agent
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { CONTEXT_INJECTION_KINDS, contextInjectionPreview, type ContextInjectionView } from '@pneuma/runtime/contract.js'
import { appendRepeatReminder, planRepeatReminder } from '@pneuma/runtime/core/repeat-reminder.js'
import { InjectionNoteLedger } from '@pneuma/runtime/core/context-injection-report.js'
import { Session, isTeammateSessionFile, type InboxOrigin } from '@pneuma/runtime/core/session.js'
import type { UserFileAttachment } from '@pneuma/runtime/core/attachments.js'
import { MiniAgent } from '@pneuma/session-core/loop.js'
import { appendToolRecord, appendUsageRecord } from '@pneuma/runtime/core/usage-log.js'
import { estimateMessagesTokens } from '@pneuma/runtime/core/token-estimate.js'
import { publishDshUsage } from '@pneuma/runtime/core/dsh-compat/llm-usage-event.js'
import { createDshSessionEventBridge } from '@pneuma/runtime/core/dsh-compat/session-events.js'
import { clearReadLedger } from '@pneuma/runtime/core/path-policy.js'
import { errText } from '@pneuma/runtime/adapter/transcript.js'
import type { AgentService, ForeignAgentDriver, TurnSignal } from '@pneuma/runtime/services/types.js'
import { CacheProbe, sortToolSchemas } from './cache-probe.js'

/**
 * 切走之后最多留几个空闲会话（见 {@link rememberIdle}）。
 * 3 够覆盖「在最近三条之间来回跳」，再多只是白占内存。
 */
const IDLE_KEEP = 3

export const agentPlugin: Plugin.Object = {
  name: 'agent',
  inject: ['session', 'transcript', 'tools', 'llm', 'compact', 'prompt', 'guards'],
  provide: 'agent',
  apply(ctx) {
    /** 常驻注册表：会话 id（meta.id）→ agent。含当前查看的那个。 */
    const agents = new Map<string, MiniAgent>()
    /** 切走但还留着的空闲会话（按「最近切走的」排在后面），上限见 {@link IDLE_KEEP}。 */
    const idleOrder: string[] = []
    /** 收摊 agent 的墓碑：id → jsonl 路径。非常驻投递（followup 带 id）靠它找文件。 */
    const tombstones = new Map<string, string>()
    /**
     * 登记过、但不归本插件管的会话：只让 `sessionById` / `sessionFor` 查得到。
     *
     * 为什么不并进 `agents`：那张表是「常驻 agent」的名册，`hasAgent`、`followup`、
     * 收摊逻辑都按它算；塞进去会让一条由执行器自己管生命周期的会话被当成常驻 agent
     * 去唤醒 / 收摊。这里存 `Session` + 可选的 driver：没有 driver 的（superagent 的
     * worker）只是「查得到」；有 driver 的（队友，2026-11-18）是**可被用户打开的一等
     * 会话**——投递与中止都交给 driver，本插件既不另造 agent，也不替它写日志。
     */
    const attached = new Map<string, { session: Session; driver?: ForeignAgentDriver }>()
    /** 当前查看的 agent。不变量：它的会话就是 ctx.session.current() 那个对象。 */
    let active: MiniAgent | null = null
    /**
     * 缓存归因探针（按会话记上一次请求前缀，`DSC_CACHE_PROBE=1` 才工作）。
     *
     * 放在 apply 的闭包里而不是模块级：模块级单例会跨插件实例串会话（测试里每个假 ctx
     * 都会 apply 一次，状态互串会让断点张冠李戴）。
     */
    const cacheProbe = new CacheProbe()

    const turnSignal = (session: Session): TurnSignal => ({
      sessionId: session.meta.id,
      sessionPath: session.filePath,
    })

    const makeAgent = (session: Session): MiniAgent => {
      /** 工具名按 callId 记着：`tool/result` 事件只带 callId，工具行要写工具名。 */
      const toolNames = new Map<string, string>()
      /**
       * 上一次重写里投影报上来的上下文注入（循环取走后清空）。
       *
       * 每次重写换一只新数组：invariant 校验会拿同一份输入再跑一遍投影链，那一遍报的
       * 东西不该混进这一轮，也不该留到下一轮去。
       */
      let lastInjections: ContextInjectionView[] = []
      // dsh 插件的广播面：一个会话一座桥，把回合过程按 dsh 的 session/event 形状播出去
      // （为什么要有它、以及哪些不发，见 core/dsh-compat/session-events 的头注释）。
      const dshEvents = createDshSessionEventBridge({
        ctx,
        sessionId: session.meta.id,
        cwd: session.meta.cwd,
        createdAt: session.meta.createdAt,
        route: () => ({ provider: ctx.llm.providerOf(session), model: ctx.llm.modelOf(session) }),
      })
      return new MiniAgent(
        {
          // 这个 agent 自己的模型/档位（后台会话不拿「用户正在看」的那一份）
          route: () => ctx.llm.routeForSession(session),
          // 系统提示每次请求重拼：切模式、改 AGENTS.md、换模型都不用重启。
          // 拼好的正文由循环在发请求那一刻落进自己会话的 system-prompt 状态条目
          //（hash 去重），这里只负责拼——正文与段清单同一次拼出（见 AgentDeps.systemPrompt）。
          systemPrompt: () =>
            // 带上「这个 agent 的会话」：模式那段话与段的取舍都按它算。不带的话，
            // 后台会话的提示词会跟着「你此刻点开的会话」变（0.6.48 多 agent 的坑）。
            ctx.prompt.systemPromptParts(session.meta.cwd, {
              sessionId: session.meta.id,
              cwd: session.meta.cwd,
            }),
          // 模型面前那份目录走 visible()：模式（预设）在这里做减法，极简档因此只看到 bash。
          // 队友不走这条路——它们按自己的工牌从全量注册表里挑（见 plugins/subagent.ts）。
          // 同样带会话：模式白名单按**这个 agent 的**档算（见 plugins/presets.ts 的 bySession）
          tools: () => ctx.tools.visible({ sessionId: session.meta.id }),
          guards: ctx.guards,
          emit: (event) => {
            // 先把这条内核事件翻译成 dsh 的 session/event 广播出去（旁路，内部吞错）：
            // 订阅它的插件才能看见「正在跑的这一轮」，而不是只有磁盘上的历史。
            dshEvents.publish(event)
            // 用量按发起回合的会话记账落一条到 ~/.dsc/usage/usage.jsonl；落盘失败
            // 已被 appendUsageRecord 自己吞掉，不能影响对话轮次。这一步的墙钟读数
            // （lm/ft/d）同一条出账：界面按整个会话累计算输出速度与首字延迟。
            if (event.type === 'usage') {
              // 主循环请求的服务端用量锚点（ContextMeter 用）：发给 compact 插件，
              // 供自动压缩/微压缩判断真实占用。锚点记在这次请求发出去的消息上——loop 在
              // emit usage 之前刚把 assistant 落库，所以最后一条是本步回复，不算进 sent。
              const sentMessages = session.messages[session.messages.length - 1]?.role === 'assistant'
                ? session.messages.slice(0, -1)
                : session.messages
              ctx.emit('dsc/usage', {
                ...turnSignal(session),
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                ...(event.cacheHitTokens === undefined ? {} : { cacheHitTokens: event.cacheHitTokens }),
                ...(event.cacheMissTokens === undefined ? {} : { cacheMissTokens: event.cacheMissTokens }),
                model: event.model ?? ctx.llm.modelOf(session),
                messageCount: session.messages.length,
                sentEstimatedTokens: estimateMessagesTokens(sentMessages),
                at: Date.now(),
              })
              // 这一次请求的前缀断点（探针关着时恒为 undefined，整段零开销）：
              // 与 token 同一行落盘，事后按会话翻 usage.jsonl 就能看到「哪一段变了」。
              const breakPoint = cacheProbe.take(session.meta.id)
              appendUsageRecord({
                provider: ctx.llm.providerOf(session),
                model: ctx.llm.modelOf(session),
                i: event.inputTokens,
                o: event.outputTokens,
                ...(event.cacheHitTokens === undefined ? {} : { ch: event.cacheHitTokens }),
                ...(event.cacheMissTokens === undefined ? {} : { cm: event.cacheMissTokens }),
                sid: session.meta.id,
                ...(event.llmMs === undefined ? {} : { lm: event.llmMs }),
                ...(event.ttftMs === undefined ? {} : { ft: event.ttftMs }),
                ...(event.decodeMs === undefined ? {} : { d: event.decodeMs }),
                ...(breakPoint === undefined ? {} : { bp: breakPoint }),
              })
              // dsh 的计费插件（cost-meter 这类）不听用量日志，而是在 `llm/stream`
              // 这个 waterfall 事件上包一层流读 usage chunk。这里把同一次调用的用量
              // 作为旁路事件发出去——发不发得出去都不影响回合（内部吞错）。
              void publishDshUsage(ctx, {
                sessionId: session.meta.id,
                provider: ctx.llm.providerOf(session),
                model: ctx.llm.modelOf(session),
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                ...(event.cacheHitTokens === undefined ? {} : { cacheHitTokens: event.cacheHitTokens }),
                ...(event.cacheMissTokens === undefined ? {} : { cacheMissTokens: event.cacheMissTokens }),
              })
            }
            // 工具调用也记一条（第二种行）：界面读同一个文件算「工具耗时」。
            // 没带 ms 的（打断时补的合成结果）不记——没有起点就没有耗时。
            if (event.type === 'tool/call') toolNames.set(event.callId, event.name)
            if (event.type === 'tool/result' && event.ms !== undefined) {
              appendToolRecord({ sid: session.meta.id, n: toolNames.get(event.callId) ?? '', ms: event.ms })
              toolNames.delete(event.callId)
            }
            // 回合起止广播出去（带会话归属）：目标续跑、压缩守卫、生命周期钩子这些
            // 「接着往下推/守着门」的行为自己听，按 sessionId 认领；循环不认识目标。
            if (event.type === 'turn/start') {
              ctx.emit('dsc/turn-start', turnSignal(session))
              ctx.emit('dsc/agent-status', { sessionId: session.meta.id, path: session.filePath, state: 'working' })
            }
            if (event.type === 'turn/end') {
              ctx.emit('dsc/turn-end', event.reason, turnSignal(session))
              // 带上结束原因（0.9.x）：后台跑挂的会话要亮红点，不能和「跑完了」混成同一个
              // 「已完成未读」。转录层只在 state === 'idle' 时读这个字段。
              ctx.emit('dsc/agent-status', {
                sessionId: session.meta.id,
                path: session.filePath,
                state: 'idle',
                reason: event.reason,
              })
            }
            // 只有当前查看 agent 的事件进转录：后台 agent 的流式增量与工具卡留在
            // 各自会话的 jsonl 里，切回去时由转录插件按日志重放。这正是「切走不打断」
            // 的显示面——旧模型里中止轮的残留事件污染新会话视图，这里从源头掐掉。
            // 归属也交给转录层兜一道（0.6.68）：这里判一次「当前是不是我」，转录层再按
            // 会话 id 判一次——两道都过才写，防的是以后有人绕过这道 if 直接写卡片。
            if (active !== null && active.sessionId === session.meta.id) {
              ctx.transcript.emit(event, session.meta.id)
            }
          },
          // 不阻断的运行时提醒（当前：请求 invariant 失配）。接成 dsc/notice，
          // 由 transcript 折成一条 system 条目；不打断请求，只让用户知道有这回事。
          // 带上会话归属：后台会话的提醒不该写进用户正在看的那个视图（0.6.68）。
          notice: (text) => ctx.emit('dsc/notice', text, undefined, session.filePath),
          // 压缩的取消信号跟着回合走（T41）：用户打断时压到一半的模型调用跟着停；
          // 压缩目标永远是这个 agent 自己的会话（0.6.48 起显式传入）。
          beforeRequest: (signal) => ctx.compact.check(signal, session),
          // world-state：请求组装前同步一次（首轮全量、之后只追变化，写成 context 记录）。
          // 插件没装（最小装配/单测）时 `ctx.get` 拿不到，自动跳过。
          syncWorldState: () => {
            const get = (ctx as unknown as { get?: (name: string) => unknown }).get
            const service =
              typeof get === 'function'
                ? (get.call(ctx, 'worldState') as
                    | { sync?: (session: Session, options?: { route?: { provider: string; model: string } }) => void }
                    | undefined)
                : undefined
            const before = session.messages.length
            service?.sync?.(session, {
              route: { provider: ctx.llm.providerOf(session), model: ctx.llm.modelOf(session) },
            })
            if (session.messages.length > before) {
              for (const message of session.messages.slice(before)) {
                if (message.contextView === undefined) continue
                // 独立会话状态折叠卡（只给当前查看的会话；后台会话切回去时按日志重放同一张卡）。
                ctx.transcript.emit({ type: 'world-state', state: message.contextView }, session.meta.id)
              }
            }
          },
          // 请求因爆窗失败时压一次再重试（对齐 dsh 的溢出重试；压不出空间就把原错误抛回去）
          onContextOverflow: (signal) => ctx.compact.forceCompact(signal, session),
          rewrite: (messages) => {
            // 投影往请求里加了什么（环境快照 / 模式 / 沙箱 / 待办提醒），由投影自己报给
            // 这只录音机；循环随后取走，落一条「上下文注入」卡。每次重写换一只新的：
            // invariant 的二次派生不会把报告混进这一轮。
            const collected: ContextInjectionView[] = []
            const out = ctx.prompt.rewrite(messages, session, (view) => collected.push(view))
            lastInjections = collected
            return out
          },
          // 循环在请求发出前取走这一轮的注入清单（取走即清空，见 loop 的 takeContextInjections）
          takeContextInjections: () => {
            const taken = lastInjections
            lastInjections = []
            return taken
          },
          // 发请求走 llm 服务的适配器表：端点声明什么协议就由谁的适配器去说。
          // 这一层同时还做两件事（都不改协议形状）：
          // 1. 工具定义按名字字典序排好再发：同一组工具不论插件注册先后，序列化逐字节相同；
          // 2. 开了 `DSC_CACHE_PROBE=1` 时记下这次请求的前缀签名，与上次比出断点，
          //    由上面的 usage 落盘分支取走。关着时 observe 直接返回，不算任何 hash。
          stream: (api, request, handlers) => {
            const shaped = sortToolSchemas(request)
            cacheProbe.observe(shaped.sessionId ?? session.meta.id, shaped)
            return ctx.llm.stream(api, shaped, handlers)
          },
          // 完全闲下来又不是当前查看的：就地收摊（释放写租约与内存）。正被查看的
          // 留着——用户下一句话还得靠它。
          //
          // 收摊统一走 disposeAgent（2026-11-03）：它同时清「空闲保留」名册（idleOrder），
          // 这里要是自己删一遍，名册里就会留下已经收摊的 id。
          onIdle: () => {
            if (active !== null && active.sessionId === session.meta.id) return
            const agent = agents.get(session.meta.id)
            if (agent === undefined) return
            disposeAgent(agent)
          },
        },
        session,
      )
    }

    // ── 重复调用提醒（投影，order 850）───────────────────────────────────────
    // 回合环没有步数上限（`packages/session-core/loop.ts:362`），模型若一直要求调工具，
    // 这一轮会无限跑下去。加步数上限会斩断正常的长活，所以这里只补一句**建议性**的提醒：
    // 历史尾部连着用同一份规范化参数调同一个工具、且次数正好命中某一档（默认第 3/5/8 次）
    // 时，往这一轮请求末尾追加一条 user 消息。不否决、不改写任何调用，工具照常执行。
    //
    // 为什么数**会话历史**而不是这一份 `messages`：env-facts(600) 与 todo-reminder(800)
    // 已经往尾巴上补过 user 消息，拿组装好的那份数会把它们当成「用户又说话了」，计数每次
    // 都被清零、永远到不了阈值。判定只读日志侧（`session.messages`），注入只落在请求侧，
    // 这也正好是「模型可见 ⟺ 日志可复算」的形状：重放日志 + 同一条投影链 = 同一份请求。
    //
    // order 850：排在 todo-reminder(800) 之后、drop-images(900) 之前——提醒是这一轮最后
    // 追加的话，图该剥的照样在它之后剥，两个投影互不干扰。
    /**
     * 已为哪一份历史落过提醒 note：判据是「会话 id + 历史最后一条消息的对象引用 + 提醒正文」，
     * 实现与待办提醒共用 `core/context-injection-report.ts` 的 {@link InjectionNoteLedger}。
     *
     * 一次请求组装完，循环会拿同一份日志再跑一遍投影链做校验（`loop.ts:452` 的
     * checkRequestInvariant）。那一遍算出来的提醒与真发出去的一字不差，但并没有发给模型；
     * 不挡的话每注入一次会多记一条重复 note。判据用「最后一条消息」而不是历史条数：
     * 两次真请求之间一定落过新的 assistant / tool 消息，对象引用不同；同一份历史重跑时
     * 最后一条还是同一个对象。表满整表清（与 `packages/prompt` 的 envSent 同一套）。
     */
    const reminderNotes = new InjectionNoteLedger()
    const offRepeatReminder = ctx.prompt.registerProjection(
      'repeat-reminder',
      (messages, session, report) => {
        // 拿不到会话（老调用方）时不猜：组装好的那份里带着注入，数出来的次数不可信，
        // 这一跳就不提醒（宁可不提醒，也不要按错的次数报）。
        if (session === undefined) return messages
        const plan = planRepeatReminder(session.messages)
        const out = appendRepeatReminder(messages, plan)
        // 真补了才报（appendRepeatReminder 没补时原样返回同一个数组）：注入卡只该在
        // 「这一跳真的多了一句提醒」时出现，不是每跳都长一张。
        if (out !== messages) {
          // 提醒是投影现算的、日志上没有这一句（`session-core/loop.ts:77` 的规矩）：
          // 注入方自己落一条 note，事后回看日志能逐字对出模型当时多看了什么。写法照
          // `packages/lsp/index.ts:219` / `packages/hooks/index.ts:552`——正文就是注入原文。
          // 同一份历史的二次派生（invariant 校验）不重复落，判据见上面 reminderNotes。
          const last = session.messages[session.messages.length - 1]
          if (reminderNotes.take(session.meta.id, last, plan.text)) session.appendNote('repeat-reminder', plan.text)
          report?.({
            kind: CONTEXT_INJECTION_KINDS.repeatReminder,
            source: 'repeat-reminder',
            where: 'user-tail',
            chars: plan.text.length,
            preview: contextInjectionPreview(plan.text),
          })
        }
        return out
      },
      { order: 850 },
    )
    ctx.effect(() => offRepeatReminder, 'agent: prompt.registerProjection')

    const disposeAgent = (agent: MiniAgent): void => {
      agents.delete(agent.sessionId)
      const idleAt = idleOrder.indexOf(agent.sessionId)
      if (idleAt >= 0) idleOrder.splice(idleAt, 1)
      tombstones.set(agent.sessionId, agent.session.filePath)
      // 「先读过才许改」的台账跟着会话走，收摊时一起清，防长窗口无界增长
      clearReadLedger(agent.sessionId)
      agent.dispose()
    }

    /**
     * 切走之后**先不收摊**，把空闲 agent 留下几个（0.6.48 常驻多 agent 的延伸，2026-11-03）。
     *
     * 为什么：切会话的耗时里最大的一块是重新把整份 jsonl 读回来解析（实测 6.8MB 的会话
     * 45–65ms，同步跑在宿主主线程上）。而人在几条会话之间来回跳是常态——刚切走又切回来，
     * 那时磁盘上的文件一个字都没变，重读纯属白烧。留下最近几个，切回去直接命中
     * `sessionFor`（`plugins/session.ts` 的 open 里那条短路），一次读盘都不用。
     *
     * 为什么是 3：配合 `IDLE_KEEP` 的数量，内存里最多三份已解析的历史（每份几 MB），
     * 换来「来回跳」全部零加载；再多就只是白占内存。
     *
     * 与「常驻」不冲突：这里留下的都是**空闲**的（跑着的走上面 busy 那条分支，本来就不收摊），
     * 也就是说不会有一轮在跑、却因为被人切走而被打断或错位。
     */
    const rememberIdle = (sessionId: string): void => {
      const at = idleOrder.indexOf(sessionId)
      if (at >= 0) idleOrder.splice(at, 1)
      idleOrder.push(sessionId)
      while (idleOrder.length > IDLE_KEEP) {
        const oldest = idleOrder.shift()
        const agent = oldest === undefined ? undefined : agents.get(oldest)
        if (agent !== undefined) disposeAgent(agent)
      }
    }

    // ---- 初始 agent：内核启动恢复/新建的那个会话 ----
    active = makeAgent(ctx.session.current())
    agents.set(active.sessionId, active)

    ctx.on('dsc/session-open', ({ session }) => {
      const prev = active
      // 队友的会话（2026-11-18）：在册的那条由 subagent 插件自己的循环驱动，本插件既不
      // 造 agent 也不接管；已经收工的（`origin: 'subagent'` 但没 driver）只剩史料价值，
      // 同样不给它造常驻 agent——造出来是一条没有角色工牌的普通会话，往里说话等于
      // 把已经结束的队友伪装成人在跟它对话。两种情况都只把 `active` 让出来。
      // `attach` 还有一类只登记会话、不接管的用法（superagent 的 worker），那种照旧
      // 走下面的常驻 agent 逻辑，所以这里两种标记分开判。
      const foreign = attached.get(session.meta.id)?.driver !== undefined
      if (foreign || session.meta.origin === 'subagent') {
        active = null
        if (prev !== null) {
          if (prev.busy) {
            const waitingApproval = ctx.get('approval')?.pendingFor(prev.session.filePath) === true
            ctx.emit('dsc/agent-status', {
              sessionId: prev.sessionId,
              path: prev.session.filePath,
              state: waitingApproval ? 'awaiting-approval' : 'working',
            })
          } else {
            rememberIdle(prev.sessionId)
          }
        }
        return
      }
      let next = agents.get(session.meta.id)
      if (next === undefined) {
        next = makeAgent(session)
        agents.set(session.meta.id, next)
      } else {
        // 又切回来了一条还留着的会话：把它从「空闲待收摊」里摘出来（它就是现在这条）。
        const idleAt = idleOrder.indexOf(session.meta.id)
        if (idleAt >= 0) idleOrder.splice(idleAt, 1)
      }
      active = next
      if (prev !== null && prev !== next) {
        if (prev.busy) {
          // 被切走且还有活的（回合在跑/排了下一轮）：留在后台继续——这正是 0.6.48
          // 的语义（旧模型在这里 abort）。重发一次状态：它被查看期间转录层清了
          // 状态点，回后台后侧栏的点要重新亮起来，收工才能翻成「已完成未读」。
          // 挂着审批卡的发 awaiting-approval（0.6.50）：以前一律发 working，会把
          // 「等你批准」盖成「还在跑」，侧栏两个状态点就此错位。
          const waitingApproval = ctx.get('approval')?.pendingFor(prev.session.filePath) === true
          ctx.emit('dsc/agent-status', {
            sessionId: prev.sessionId,
            path: prev.session.filePath,
            state: waitingApproval ? 'awaiting-approval' : 'working',
          })
        } else {
          rememberIdle(prev.sessionId)
        }
      }
    })

    ctx.on('dsc/exit', () => {
      for (const agent of [...agents.values()]) agent.dispose()
      agents.clear()
    })

    /**
     * 把一条输入写进没有常驻 agent 的休眠会话（等用户回去自己看到，不起回合）。
     *
     * `origin` 必须透传（2026-11-06 复审）：机器投递（后台作业完成、定时补投、目标续跑）
     * 丢了它，落进 jsonl 就成了一条普通用户消息；审批判官按 `origin === 'notice'` 区分
     * 「能不能授权」，丢一次就等于把系统通知升级成用户授权。
     */
    const deliverToDormant = (sessionId: string, text: string, images?: string[], files?: UserFileAttachment[], origin: InboxOrigin = 'user'): void => {
      const path = tombstones.get(sessionId)
      if (path === undefined) {
        ctx.emit('dsc/notice', `一条通知没能投递：会话 ${sessionId.slice(0, 8)} 不在本窗口的名册里`)
        return
      }
      // 队友的运行记录（2026-11-18）：它没有常驻 agent，也不接受「写进去等它醒来」——
      // 往一份只读史料里塞一条用户消息，等于伪造一次从没发生过的对话。
      if (isTeammateSessionFile(path)) {
        ctx.emit('dsc/notice', '这位队友已经收工，它的运行记录只读：要它接着干，用状态面板里的「发话」')
        return
      }
      try {
        const dormant = Session.load(path, true)
        dormant.appendUser(text, images, files, origin)
        dormant.close()
      } catch (error) {
        ctx.emit('dsc/notice', `一条通知没能写进会话 ${sessionId.slice(0, 8)}：${errText(error)}`)
      }
    }

    /** 这次输入该投给谁：显式 sessionId，否则当前查看的会话（不再是「最后一个 active」）。 */
    const targetOf = (sessionId?: string): string => sessionId ?? ctx.session.current().meta.id

    /** 当前查看的会话的外部驱动（队友）；不是这类会话就是 undefined。 */
    const currentDriver = (): ForeignAgentDriver | undefined => attached.get(ctx.session.current().meta.id)?.driver

    const service: AgentService = {
      followup(text: string, images?: string[], sessionId?: string, origin?: InboxOrigin, files?: UserFileAttachment[]) {
        const target = targetOf(sessionId)
        const agent = agents.get(target)
        if (agent !== undefined) {
          agent.followup(text, images, origin, files)
          return
        }
        const driver = attached.get(target)?.driver
        if (driver !== undefined) {
          driver.followup(text, images, origin, files)
          return
        }
        // 已经收工的队友：正文区还开着它的记录，但没有谁能接这句话。明说一句，
        // 别让它悄悄写进日志（那会在记录里长出一条从没发生过的用户发言）。
        const current = ctx.session.current()
        if (current.meta.id === target && current.meta.origin === 'subagent') {
          ctx.emit('dsc/notice', '这位队友已经收工，它的运行记录只读：要它接着干，用状态面板里的「发话」')
          return
        }
        deliverToDormant(target, text, images, files, origin)
      },
      interrupt(filePath?: string) {
        if (filePath === undefined) {
          const driver = currentDriver()
          if (driver !== undefined) {
            driver.interrupt()
            return
          }
          if (active !== null) active.cancel()
          return
        }
        // 后台可停（0.6.49）：侧栏行右键按路径停任意在跑的会话；找常驻 agent——
        // 收摊了的会话没有在跑的回合，天然是空操作。
        for (const agent of agents.values()) {
          if (agent.session.filePath === filePath) agent.cancel()
        }
        for (const entry of attached.values()) {
          if (entry.session.filePath === filePath) entry.driver?.interrupt()
        }
      },
      hasAgent(sessionId: string) {
        return agents.has(sessionId)
      },
      acceptsInput(sessionId: string) {
        // 常驻 agent 与「有驱动的外部会话」（队友）都能接住输入；只登记了会话、
        // 没有驱动的那种（superagent worker 的账）不能——界面据此把输入框画成只读说明。
        return agents.has(sessionId) || attached.get(sessionId)?.driver !== undefined
      },
      // 排队输入的三个动作（0.6.67）：只作用于**当前查看**的那个 agent——队列条画在
      // 输入框下方，编辑 / 删除 / 插话的都是眼前这一队；后台会话的排队输入留在它自己的
      // 收件箱里，切回去时随快照一起出现。入箱与编辑删除都会发 `inbox` 事件，
      // 转录层收到即刷新快照，这里不必再补一次 touch。
      //
      // 当前查看的是队友的会话时（2026-11-18），队列条上的动作交给它的 driver：
      // 队列就存在那条会话的收件箱里，MiniAgent 的这三个方法正是它的操作面。
      editQueued(index: number, text: string) {
        if (active !== null) return active.editQueued(index, text)
        return currentDriver()?.editQueued?.(index, text) ?? false
      },
      removeQueued(index: number) {
        if (active !== null) return active.removeQueued(index)
        return currentDriver()?.removeQueued?.(index) ?? false
      },
      steerQueued(index?: number) {
        if (active !== null) return active.steerQueued(index)
        return currentDriver()?.steerQueued?.(index) ?? false
      },
      sessionById(sessionId: string) {
        return agents.get(sessionId)?.session ?? attached.get(sessionId)?.session
      },
      attach(session: Session, driver?: ForeignAgentDriver) {
        attached.set(session.meta.id, { session, ...(driver === undefined ? {} : { driver }) })
      },
      detach(sessionId: string) {
        attached.delete(sessionId)
      },
      sessionFor(filePath: string) {
        for (const agent of agents.values()) {
          if (agent.session.filePath === filePath) return agent.session
        }
        for (const entry of attached.values()) {
          if (entry.session.filePath === filePath) return entry.session
        }
        return undefined
      },
      isRunning(filePath: string) {
        for (const agent of agents.values()) {
          if (agent.session.filePath === filePath) return agent.isRunning
        }
        for (const entry of attached.values()) {
          if (entry.session.filePath === filePath) return entry.driver?.isRunning() ?? false
        }
        return false
      },
      async stop(filePath: string) {
        const agent = [...agents.values()].find((item) => item.session.filePath === filePath)
        if (agent === undefined) return
        // 排队输入先按归档语义丢弃（对齐 dsh 的归档停机）：cancel 本身不清箱，回合
        // 收尾的 drainInbox 会把排队消息落库再排下一轮——归档前不清，取消反而唤醒新回合。
        agent.session.takeAsyncInbox()
        agent.cancel()
        // 等完全收摊（onIdle 把它移出注册表、写租约释放）再放行，归档才挪得动文件；
        // 10s 兜底强制收（正常路径 busy 归零与收摊在同一段同步代码里，等不到兜底）。
        const deadline = Date.now() + 10_000
        while (agents.get(agent.sessionId) === agent && agent.busy && Date.now() <= deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        if (agents.get(agent.sessionId) === agent) disposeAgent(agent)
      },
    }
    ctx.provide('agent', service)
  },
}
