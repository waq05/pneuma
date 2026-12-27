/**
 * transcript 插件：provide `transcript` 服务（core 事件折叠 + RuntimeSnapshot 快照源）。
 * 快照组装迁自 v2 adapter/core-runtime 的 getSnapshot/invalidate 段——turnState 全部
 * 由 transcript 自身事件驱动状态 + 各界面片段推导，sessions/模型名读服务。
 *
 * 事件职责：监听 dsc/changed（失效缓存）、dsc/notice（写 system 条目）、
 * dsc/session-open（清空条目并写会话切换提示）。
 *
 * 快照里各功能点那块状态（模式、清单、计划、目标、卡片）不在这个文件里点名：
 * 它们由各功能点自己登记进 `surfaces` 注册表，这里只问注册表要全部片段。
 *
 * @module dsc/plugins/transcript
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { Transcript } from '@pneuma/runtime/adapter/transcript.js'
import { estimateSessionCostCny, isDeepseekProvider, isPeakHour, type CostBuckets } from '@pneuma/runtime/core/pricing.js'
import { readSessionCostBuckets, readSessionUsage } from '@pneuma/runtime/core/usage-log.js'
import { emptySegments } from '@pneuma/runtime/core/token-estimate.js'
import type { NoticeMessageView, PlanView, QueuedMessageView, RuntimeSnapshot, StatusView, TranscriptEntry } from '@pneuma/runtime/contract.js'
import type { AsyncInboxItem } from '@pneuma/runtime/core/session.js'
import { contentText, isContextMessage, type ChatMessage } from '@pneuma/runtime/core/llm.js'
import { SUMMARY_BANNER } from '@pneuma/runtime/core/compact-anchors.js'
import type { TranscriptService } from '@pneuma/runtime/services/types.js'

/**
 * 收件箱按来源拆两个面：用户来源 → `queued`（输入框下方队列条），机器来源 →
 * `notices`（输入框上方只读通知条）。`index` 一律保留它在收件箱里的原始位置
 * （不重新发号）——队列条的动作（编辑 / 撤掉 / 插话）就是按这个下标打到收件箱上的。
 */

function splitInbox(items: readonly AsyncInboxItem[]): { queued: QueuedMessageView[]; notices: NoticeMessageView[] } {
  const queued: QueuedMessageView[] = []
  const notices: NoticeMessageView[] = []
  items.forEach((item, index) => {
    if (item.origin === 'notice') {
      notices.push({ index, text: item.text })
      return
    }
    queued.push({
      index,
      text: item.text,
      ...(item.images !== undefined && item.images.length > 0 ? { images: item.images } : {}),
      ...(item.files !== undefined && item.files.length > 0 ? { files: item.files } : {}),
    })
  })
  return { queued, notices }
}

/**
 * 会话进度：轮数 = 用户消息数（压缩摘要那一行不算），步数 = 助手消息数。
 *
 * 口径对照 dsh 的 `sessionStats`（turns = 有回复的轮、steps = 助手节点数）。这里不数
 * 渲染条目——同一次模型调用可能拆成思考 + 正文两条，数条目会把步数算多；会话消息是
 * 协议的原始形状，一问一答各一条，最接近 dsh 的持久投影。
 */
function sessionProgress(messages: readonly ChatMessage[]): { turns: number; steps: number } {
  let turns = 0
  let steps = 0
  for (const message of messages) {
    if (message.role === 'assistant') {
      steps += 1
      continue
    }
    if (message.role !== 'user') continue
    if (isContextMessage(message)) continue
    if (contentText(message.content).startsWith(SUMMARY_BANNER)) continue
    turns += 1
  }
  return { turns, steps }
}

export const transcriptPlugin: Plugin.Object = {
  name: 'transcript',
  inject: ['session', 'llm', 'surfaces'],
  provide: 'transcript',
  apply(ctx) {
    const transcript = new Transcript()

    // ---- 快照缓存（引用在两次 notify 之间稳定，遵循 useSyncExternalStore 语义） ----
    const listeners = new Set<() => void>()
    let snapshot: RuntimeSnapshot | null = null
    const invalidate = (): void => {
      snapshot = null
      for (const listener of [...listeners]) listener()
    }

    /**
     * 跨会话运行状态面（0.6.48 常驻多 agent）：后台 agent 的状态点来源。
     * 键 = 会话 jsonl 路径。dsc/agent-status 事件驱动；当前查看会话的条目不进
     * 这张表——它的状态由 turnState/surfaces 推导（getSnapshot 合并时跳过）。
     * 「just-finished」是转录层自己造的值：后台会话收工时你没在看，侧栏亮
     * 「已完成」徽标，点开那个会话（session-open）就熄掉。收工原因是 error 的
     * 亮「error」（红点）——跑挂和跑完不能是同一个徽标，否则你没看见的那次失败
     * 会被当成一次正常收工。
     */
    const backgroundStates = new Map<string, RuntimeSnapshot['sessionStates'][string]>()
    ctx.on('dsc/agent-status', ({ path, state, reason }) => {
      if (state === 'idle') {
        const previous = backgroundStates.get(path)
        backgroundStates.delete(path)
        if (previous !== undefined && path !== ctx.session.current().filePath) {
          backgroundStates.set(path, reason === 'error' ? 'error' : 'just-finished')
        }
      } else {
        backgroundStates.set(path, state)
      }
      invalidate()
    })

    ctx.on('dsc/changed', () => invalidate())
    /**
     * 正在压缩的会话（0.7.2）：键 = 会话 jsonl 路径，值 = 开始时刻。
     *
     * 为什么不并进 turnState：压缩是命令驱动的，外面没有回合，turnState 仍是 idle；
     * 而且压缩与回合互斥（compact 插件自己挡），单独一张表最直白。
     */
    const compactingSince = new Map<string, number>()
    ctx.on('dsc/compacting', (running, sessionPath) => {
      const path = sessionPath ?? ctx.session.current().filePath
      if (running) compactingSince.set(path, Date.now())
      else compactingSince.delete(path)
      invalidate()
    })
    /**
     * 压缩完成后的估算读数（0.7.2）：权威值要等下一次真实请求，这期间底部不能停着不动。
     * 只认当前会话——后台会话的读数属于它自己，不该改别人状态栏上的数字。
     */
    ctx.on('dsc/context-used', (tokens, sessionPath) => {
      if (sessionPath !== undefined && sessionPath !== ctx.session.current().filePath) return
      transcript.seedContextUsage(tokens)
      invalidate()
    })
    // 第二个参数是通知的类别：'compaction' = 「历史刚被压缩」的落点（compact 插件发）。
    // 本插件认这个类别给条目打压缩标记；不认识的类别按普通通知处理。
    // 事件可带会话归属（0.6.49）：后台会话发的通知/计划卡不进当前查看会话的转录，
    // 它们留在自己会话的 jsonl/状态里，切回去时由会话重放与 surface 恢复。缺省按当前会话。
    ctx.on('dsc/notice', (text, kind, sessionPath) => {
      if (sessionPath !== undefined && sessionPath !== ctx.session.current().filePath) return
      transcript.system(text, kind === 'compaction')
      invalidate()
    })
    ctx.on('dsc/plan', (plan, sessionPath) => {
      if (sessionPath !== undefined && sessionPath !== ctx.session.current().filePath) return
      transcript.plan(plan)
      invalidate()
    })
    /**
     * 这次重放会不会得到与当前条目一模一样的条目表。
     *
     * 为什么要这个判断：`clear()` + `replayHistory()` 是整表重建，条目 id 从 1 重新发号；
     * 渲染层按 `key` 对账，同一个 key 上换成了别的条目类型就卸载重挂，于是折叠态回默认、
     * 正在流式的直播尾被抹掉。同一条会话被重复打开（桌面端启动、点击已在看的会话、
     * 宿主补发一次事件）时内容本来没变，重建纯属白做。
     *
     * 比对口径：只看重放会产出的那些条目。当前条目里还夹着 session-open 写的
     * 「已恢复会话」等 system 行（重放不产出 system 行），先摘掉再逐条对，
     * 顺带忽略 id 与时间戳——这两样每次重建都不一样，不能算内容变了。
     */
    const replayIsRedundant = (): boolean => {
      const current = ctx.session.current()
      if (current.messages.length === 0) return false
      const probe = new Transcript()
      probe.replayHistory(
        current.messages,
        current.toolErrors,
        current.fileChanges,
        current.presentations,
        current.notices(),
        current.marks(),
      )
      return sameEntries(
        probe.entries.filter((entry) => entry.kind !== 'system' && entry.kind !== 'subagent'),
        transcript.entries.filter((entry) => entry.kind !== 'system' && entry.kind !== 'subagent'),
      )
    }

    ctx.on('dsc/session-open', ({ filePath }) => {
      const current = ctx.session.current()
      // 0.6.48：切回运行中的会话要把「回合中」状态种回来——那一轮的 turn/start
      // 发生在上次切走的期间，转录层没收到，重放日志也补不出这个纯内存状态。
      const seedTurn = (): void => {
        transcript.seedTurnState(ctx.get('agent')?.isRunning(current.filePath) ?? false)
      }
      /**
       * 0.6.60：把本会话还在干活的队友种回成子代理卡。卡片是纯内存条目（不落盘），
       * 重放补不出来；名册（team 服务）里有谁在干活，就先按名册数据铺一张头行卡，
       * 之后队友的事件流转发进来再原位刷新成瀑布。
       */
      const seedSubagents = (): void => {
        for (const mate of ctx.get('team')?.list() ?? []) {
          if (mate.state !== 'working' || mate.sessionId !== current.meta.id) continue
          transcript.reduce({
            type: 'subagent',
            row: {
              name: mate.name,
              role: mate.role,
              task: mate.task,
              state: 'working',
              mode: mate.mode ?? 'continuable',
              rounds: mate.rounds,
              toolCalls: 0,
              startedAt: mate.startedAt,
              file: mate.file,
            },
          })
        }
      }
      // 「已完成未读」徽标看到即熄；同会话重复打开（内容没变）条目一个字都不动
      //（连「已恢复会话」那行提示也不重复写），否则这次重建会把渲染层重挂一遍。
      // 卡片不在这里种：redundant 意味着列表没重建，直播转发过的卡还在（带完整
      // 瀑布数据），拿名册的粗数据覆盖会倒退；缺卡的极端情形（切走期间队友才开工）
      // 由队友的下一次事件转发自动补上。
      const badgeCleared = backgroundStates.delete(current.filePath)
      if (filePath !== undefined && replayIsRedundant()) {
        seedTurn()
        if (badgeCleared) invalidate()
        return
      }
      transcript.clear()
      if (filePath !== undefined) {
        // 恢复会话：历史消息重放进条目（桌面端/TUI 点历史会话能回看内容）
        transcript.replayHistory(
          current.messages,
          current.toolErrors,
          current.fileChanges,
          current.presentations,
          current.notices(),
          current.marks(),
        )
        // clear() 会把 contextUsed 归零，而重放不重放 usage；不从这里补回来，
        // 每切一次会话状态栏的上下文就掉成 0%。用量日志按会话记着最后一条请求的
        // 输入 token，它才是「此刻真实占用」。这条会话一行用量都没有时不填：
        // 0% 是个读数，不能拿来冒充「还没数」。
        const usage = readSessionUsage(current.meta.id)
        if (usage !== null) transcript.seedContextUsage(usage.lastInputTokens)
        // 费用同理：clear() 把内存里的费用桶清空，而重放不重放 usage；不从这里补回来，
        // 切走再切回这条会话，状态栏的「本会话费用」就整格消失（P0-5）。磁盘的
        // usage.jsonl 按会话记着每笔请求的模型与 token，按它回填桶；整表替换是幂等的，
        // 重复打开同一条会话不会把费用翻倍。这条会话一行请求都没有时不填——显示 0 元
        // 等于给一份还没开始的账画上结论。
        const costBuckets = readSessionCostBuckets(current.meta.id)
        if (costBuckets !== null) transcript.seedCostBuckets(costBuckets)
        // 不再往转录里写「已恢复会话 xxx」：它落在最后，看着像一句常驻的尾巴，
        // 用户 2026-10-28 要求去掉。恢复这件事本身在侧边栏的选中态里已经说清楚了。
      } else {
        transcript.system(
          `新会话 ${current.meta.id.slice(0, 8)}（模型 ${ctx.llm.provider}/${ctx.llm.model}）`,
        )
      }
      seedTurn()
      seedSubagents()
      invalidate()
    })

    /**
     * 这条写入是不是属于「此刻正被查看的会话」。
     *
     * 不带归属（undefined）= 全局提示，放行；带了别的会话 id = 串台，丢掉。
     * 为什么丢的是写入而不是记到别处：每份会话都有自己的 jsonl，切回去时由重放补出，
     * 转录只是「当前视图」的缓存，往别人的视图里塞东西没有任何去处。
     */
    const owned = (owner?: string): boolean =>
      owner === undefined || owner === ctx.session.current().meta.id

    /**
     * 对外服务面额外带两个回填入口（上下文占用、费用分桶）。为什么不写进
     * TranscriptService 契约：它们只服务「恢复一条已有会话」这两条路径（前台切会话在
     * 上面直接操作 adapter，宿主重启走 host/startup.ts 的同一个服务方法），把恢复细节
     * 摊进所有消费者看到的接口，等于让每个插件都以为自己该管这两份读数。
     */
    const service: TranscriptService & {
      seedContextUsage(used: number): void
      seedCostBuckets(buckets: ReadonlyMap<string, CostBuckets>): void
    } = {
      emit(event, owner) {
        if (!owned(owner)) return
        if (transcript.reduce(event)) invalidate()
      },
      system(text, level, command, owner) {
        if (!owned(owner)) return
        transcript.system(text, false, level, command === true)
        invalidate()
      },
      plan(view: PlanView, owner) {
        if (!owned(owner)) return
        transcript.plan(view)
        invalidate()
      },
      replayHistory(messages, toolErrors, fileChanges, presentations, notices, marks) {
        const changed = transcript.replayHistory(messages, toolErrors, fileChanges, presentations, notices, marks)
        if (changed) invalidate()
        return changed
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      touch() {
        invalidate()
      },
      seedContextUsage(used) {
        transcript.seedContextUsage(used)
        invalidate()
      },
      seedCostBuckets(buckets) {
        transcript.seedCostBuckets(buckets)
        invalidate()
      },
      getSnapshot(): RuntimeSnapshot {
        const cached = snapshot
        if (cached !== null) return cached
        const surfaces = ctx.surfaces.build()
        const turnState: StatusView['turnState'] =
          surfaces.pendingApproval !== null
            ? 'awaiting-approval'
            : transcript.inTurn
              ? transcript.working
                ? 'working'
                : 'thinking'
              : 'idle'
        // T21 跨会话状态面：当前会话按 turnState，正干着活的常驻 agent 与队友按名册。
        // 0.6.48：后台 agent 的状态由 dsc/agent-status 事件喂进 backgroundStates
        //（含「已完成未读」徽标），当前查看会话的条目跳过——它的状态上面已经推导过。
        const sessionStates: RuntimeSnapshot['sessionStates'] = {}
        if (turnState === 'working' || turnState === 'thinking' || turnState === 'awaiting-approval') {
          sessionStates[ctx.session.current().filePath] =
            turnState === 'awaiting-approval' ? 'awaiting-approval' : 'working'
        }
        const currentPath = ctx.session.current().filePath
        for (const [path, state] of backgroundStates) {
          if (path !== currentPath) sessionStates[path] = state
        }
        const team = ctx.get('team')
        const currentSessionId = ctx.session.current().meta.id
        const subagents: RuntimeSnapshot['subagents'] = []
        if (team !== undefined) {
          for (const mate of team.list()) {
            if (mate.state !== 'working' || mate.file === '') continue
            sessionStates[mate.file] = 'working'
            // 状态栏 chip 只认当前查看会话派出去的队友（0.6.65）：收工即消失，
            // 切到别的会话也不再亮别人的——别人的活看 /resume 行内状态点或 /agents。
            if (mate.sessionId === currentSessionId) {
              subagents.push({ sessionPath: mate.file, state: 'working' })
            }
          }
        }
        // 费用估算：只有 DeepSeek 官方端点才计价（其它 provider / 未收录模型不显示
        // 金额）；估不出（一次用量都没有 / 模型不在价目表）就不带这个字段。
        const costEstimate = isDeepseekProvider(ctx.llm.provider)
          ? estimateSessionCostCny(
              [...transcript.costBuckets.entries()]
                .filter(([model]) => model !== '')
                .map(([model, buckets]) => ({ model, buckets })),
            )
          : undefined
        const built: RuntimeSnapshot = {
          entries: [...transcript.entries, ...transcript.liveEntries()],
          status: {
            sessionId: ctx.session.current().meta.id,
            model: ctx.llm.model,
            // 裸名 + 端点名分开给：同一个模型 id 可能挂在两个端点下，界面要能分辨
            // （输入区那颗模型 chip 画 `端点/模型`、清单里给哪一条打勾都靠它）。
            provider: ctx.llm.provider,
            effort: ctx.llm.effort,
            turnState,
            usage: transcript.usage,
            contextWindow: ctx.llm.contextWindow,
            contextUsed: transcript.contextUsed,
            contextSegments: transcript.contextSegments ?? emptySegments(),
            progress: sessionProgress(ctx.session.current().messages),
            ...(costEstimate === undefined
              ? {}
              : { cost: { total: costEstimate.total, peakNow: isPeakHour() } }),
            cwd: ctx.session.current().meta.cwd,
            // 正在压缩时给界面一个开始时刻，它据此画活动行（0.7.2）；没在压就不带这个字段。
            ...(compactingSince.get(ctx.session.current().filePath) === undefined
              ? {}
              : { compactingSince: compactingSince.get(ctx.session.current().filePath) as number }),
            // jsonl 绝对路径：sessionId 是 uuid，落盘类命令（/fork）得用这个
            sessionPath: ctx.session.current().filePath,
            // 一条消息都没发过 = 还没落盘：界面据此把输入框草稿记在工作区名下（见 contract 的说明）
            sessionUnsaved: ctx.session.current().messages.length === 0,
            // 谁在接这句话（2026-11-19）：收工的队友会话没有驱动，输入框要换成只读说明。
            // 用 acceptsInput 而不是 hasAgent：在册队友的循环不在常驻表里，hasAgent 会漏判。
            // agent 不在 inject 里（转录层不依赖循环插件），走 ctx.get 取；缺席按「能输入」，
            // 免得把「没装 agent 插件」也画成只读。
            acceptsInput: ctx.get('agent')?.acceptsInput(ctx.session.current().meta.id) ?? true,
            // 会话的目录还在不在（2026-12-05）：工作树被删之后，这条会话仍然打得开、历史也
            // 看得见，但发出去的话没有地方落。界面据此把输入框换成一行说明。
            // 每次取帧 stat 一次：一帧最多几次、stat 是微秒级，比为一个随时会被外部改动的
            // 事实做缓存（还要处理缓存失效）便宜得多。
            cwdMissing: !existsSync(ctx.session.current().meta.cwd),
          },
          surfaces,
          sessions: ctx.session.sessions,
          sessionsLoading: ctx.session.loading,
          sessionStates,
          subagents,
          // 收件箱按来源拆两个面（0.6.67）：用户来源画输入框下方的队列条（可编辑 /
          // 撤掉 / 插话），机器来源画输入框上方的只读通知条。两面的 `index` 都是它在
          // 收件箱里的**原始位置**（0 = 队首）——队列条的动作按它定位、渲染层拿它当 key；
          // 拆面时不能重新发号，否则编辑 / 撤掉会打到别的条目上。
          ...splitInbox(ctx.session.current().asyncInbox()),
        }
        snapshot = built
        return built
      },
    }

    ctx.provide('transcript', service)
  },
}

/**
 * 两份条目表的「内容」是否一致：`id`（每次重建都从 1 重新发号）、`ts`（同一份历史
 * 重放两次时刻会差几毫秒）与 `usage`（本轮累计 token，重放历史时造不出来——会话日志
 * 只存消息、不存每次请求的用量）都不算内容，其余字段逐个比。
 *
 * 工具卡里的 `startedAt` / `durationMs` 同样剔掉，理由比 usage 还硬：实时路径记的是
 * 「事件到达宿主那一刻」，重放路径记的是「消息落盘那一刻」，同一件事两边差几毫秒，
 * 留着比必然不等——`replayIsRedundant` 于是永远判 false，重复打开同一条会话每次都
 * 整表重建、条目 id 从头重发，渲染层按 key 对账就会把折叠态与直播尾一起抹掉。
 *
 * 压缩标记 `compaction` 不剔：它由条目正文推出来（摘要的 SUMMARY_BANNER 前缀、通知的
 * 类别），两条路径算出的值必然相同，属于「内容」而不是「现场测出来的量」。
 *
 * 系统提示卡（`prompt`）与上下文注入卡（`parts`）也不剔：hash / 字符数 / 段清单 / 注入
 * 摘要全都是同一份输入确定性地算出来的（段清单来自同一次拼装、注入摘要来自投影的现场
 * 报告），重放从日志里读回的又是同一份视图，两条路径逐字段相同。它们要是带上会变的
 * 东西（时间戳、按当刻进程状态排出来的顺序），这条比对就会永远判不等——所以新增字段
 * 必须保持确定性，这是本类型的第二条硬约束。
 *
 * 唯一的例外是上下文注入卡的 `count`：它数的是「同一份清单在这一轮里重发了几次」，实时
 * 路径按事件累加、重放路径按日志里的落位记录重新数，而日志对连续相同的清单只写一条，
 * 两边数出来的值可能不同（例如实时 6、重开 3）。它是记账读数，不是「注入了什么」，所以
 * 从判等里剔掉——留着会让重复打开同一条会话永远判「内容变了」，整表重建、id 从头重发。
 *
 * 为什么用 JSON 字符串比而不是逐字段写：条目是纯数据、没有函数与循环引用，
 * 序列化顺序由同一段代码产出，键序天然一致；逐字段写要跟着 contract 的六种条目改，
 * 加一个字段就会静静漏比。
 *
 * 导出给探针（`scripts/context-injection-merge-test.mjs`）：这条判等要能被单独验证
 * 「count 不同仍算内容相同」，不必为了测它去搭一整套宿主。
 */
export function sameEntries(left: readonly TranscriptEntry[], right: readonly TranscriptEntry[]): boolean {
  if (left.length !== right.length) return false
  return shape(left) === shape(right)
}

function shape(entries: readonly TranscriptEntry[]): string {
  return JSON.stringify(
    entries.map((entry) => {
      // 用删字段而不是解构：条目是联合类型，`usage` 只有 text/tool 两种成员有，
      // 直接写 `const { usage, ...rest } = entry` 编译器不认（TS2339）。
      const rest: Record<string, unknown> = { ...entry }
      delete rest['id']
      delete rest['ts']
      delete rest['usage']
      // 思考卡里的耗时是现场测出来的（直播首口 delta → 定稿），重放造不出来，
      // 与 ts 同理剔除——否则恢复会话永远判「内容变了」整表重建。
      delete rest['durationMs']
      // 注入次数同理由：见同一个函数上方的说明（实时与重放数出来的值可以不同，
      // 它是记账读数而不是内容）。只删顶层——压缩标记的 `compaction.count` 嵌在里面，
      // 那个是内容（第几次压缩），必须留着比。
      delete rest['count']
      // startedAt / durationMs 嵌在工具卡的 call 里而不是条目顶层，所以得进 call 再删
      if (entry.kind === 'tool') {
        const call: Record<string, unknown> = { ...(rest['call'] as Record<string, unknown>) }
        delete call['startedAt']
        delete call['durationMs']
        rest['call'] = call
      }
      return rest
    }),
  )
}
