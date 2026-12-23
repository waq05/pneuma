/**
 * llm 插件：provide `llm` 服务（端点路由 + 模型热切换的唯一状态持有者）。
 * 逻辑迁自 v2 adapter/core-runtime 的 route/setModel 段；提示文本改由
 * runtime 插件经 transcript 呈现，本插件只做校验与状态。
 *
 * 思考档位怎么发、这个模型收不收图，都由 config.yaml 里那一行的能力声明决定
 * （见 core/model-caps.ts）；界面上选了模型不支持的档位会在这里被拦住。
 *
 * @module dsc/plugins/llm
 */
import type { Plugin, Context } from '@deepseek-ai/cordis'
import type { ModelInfo, DscCoreConfig } from '@pneuma/runtime/core/config.js'
import { DEFAULT_CAPS, clampEffort, effortToWire, hasEffortLevel, THINKING_LEVEL_LABELS, type ModelCaps } from '@pneuma/runtime/core/model-caps.js'
import { OPENAI_COMPLETIONS_API, streamChat, type LlmAdapter, type ToolOrphanReport } from '@pneuma/runtime/core/llm.js'
import type { EffortLevel, ModelChoiceView, Modality } from '@pneuma/runtime/contract.js'
import type { LlmRoute, LlmService } from '@pneuma/runtime/services/types.js'
import type { Session } from '@pneuma/runtime/core/session.js'

/**
 * 会话状态条目：`llm-output-cap`（0.9.1，DSH SDK 的 `initialize.maxTokens`）。
 *
 * 为什么单独一格、不塞进 `model`：`setModel` 走 `appendState('model', ...)`，最后一条
 * 生效、整份替换；把上限写进同一份记录，下一次切模型就被清掉了。
 * 写 `null` = 用户/客户端撤掉上限，读回时按「没有上限」算。
 */
declare module '@pneuma/runtime/core/session.js' {
  interface SessionStateMap {
    'llm-output-cap': { maxTokens: number } | null
  }
}

/** 请求侧清洗提醒的账：会话 id → 上次报过的报告形状（同形状不重复报，形状变了再报一次）。 */
const sanitizeNotices = new Map<string, string>()

/**
 * 当前会话 id；读不到（没有会话、最小假 ctx）就当没有。
 * 请求归因头靠它兜底：拿不到会话 id 时省略那个头，比编一个稳。
 */
function currentSessionId(ctx: Context): string | undefined {
  try {
    return ctx.session.current().meta.id
  } catch {
    return undefined
  }
}

/** 历史有协议残留、请求侧兜底清洗过：给用户说一声（同一个会话同一种残留只报一次）。 */
function noticeSanitize(ctx: Context, report: ToolOrphanReport): void {
  const sid = ctx.session.current().meta.id
  const shape = `${String(report.droppedResults)}/${String(report.droppedCalls)}/${String(report.droppedMessages)}/${String(report.reordered)}`
  if (sanitizeNotices.get(sid) === shape) return
  sanitizeNotices.set(sid, shape)
  const parts: string[] = []
  if (report.droppedResults > 0) parts.push(`丢弃重复/孤儿的工具结果 ${String(report.droppedResults)} 条`)
  if (report.droppedCalls > 0) parts.push(`剔掉没有回应的工具调用 ${String(report.droppedCalls)} 个`)
  if (report.droppedMessages > 0) parts.push(`整条删除已无内容的回复 ${String(report.droppedMessages)} 条`)
  if (report.reordered > 0) parts.push(`把 ${String(report.reordered)} 条插队的消息移回工具结果之后`)
  ctx.emit(
    'dsc/notice',
    `会话日志里有协议残留（多半来自上一次中断），这次请求已自动清洗：${parts.join('、')}。只影响发给模型的这一份，日志文件不动。`,
  )
}

export const llmPlugin: Plugin.Object<DscCoreConfig> = {
  name: 'llm',
  inject: ['session'],
  provide: 'llm',
  apply(ctx, config) {
    /**
     * 模型与思考档位**按会话**存（2026-10-28，与权限同一批）：值在会话 `model` 状态条目里，
     * 不再有进程级 currentProvider/currentModel。后台 agent 用自己的会话取路由，
     * 不会因为用户看着别的会话就换模型。
     *
     * `lastSelected` 只服务一件事：新建会话没记过模型时沿用「上一次选的那一组」，
     * 保持 /model 热切换的老手感；恢复老会话没有记录时按配置默认走。
     */
    let lastSelected = {
      provider: config.defaultProvider,
      model: config.defaultModel,
      // 'default' = 不发思考字段（跟随端点默认行为）
      effort: 'default' as EffortLevel,
    }
    // T39：启动会话记过模型就先恢复它；没记过才用配置默认。
    const startupSaved = ctx.session.current().state('model')
    if (startupSaved !== undefined && findModel(startupSaved.provider, startupSaved.model) !== undefined) {
      lastSelected = {
        provider: startupSaved.provider,
        model: startupSaved.model,
        effort: clampEffort(capsFor(startupSaved.provider, startupSaved.model), startupSaved.effort ?? 'default'),
      }
    }
    // 新建会话（没有 filePath）没记过模型时，把上一次选的写进去；恢复老会话只在有记录时用记录。
    ctx.on('dsc/session-open', ({ session, filePath }) => {
      if (session.state('model') !== undefined) {
        ctx.emit('dsc/changed')
        return
      }
      if (filePath !== undefined) return
      // 没选过档位时用偏好的新会话默认（设置里改「思考强度」会同时记成默认）
      const effort = lastSelected.effort === 'default'
        ? ((ctx.get('settings')?.prefs().defaultEffort ?? 'default') as EffortLevel)
        : lastSelected.effort
      session.appendState('model', { provider: lastSelected.provider, model: lastSelected.model, effort })
      ctx.emit('dsc/changed')
    })
    /** 协议适配器表：id → 适配器。内置 openai-completions 预注册，插件可补新的协议。 */
    const adapters = new Map<string, LlmAdapter>([
      [OPENAI_COMPLETIONS_API, { id: OPENAI_COMPLETIONS_API, stream: streamChat }],
    ])

    function findModel(providerName: string, modelName: string): ModelInfo | undefined {
      // provider 表可能缺（最小假 ctx 的测试/插件环境），空表按查不到算
      return (config.providers ?? {})[providerName]?.models.find((model) => model.id === modelName)
    }

    /** 这个模型声明了什么能力；查不到（老配置、临时路由）按旧行为算。 */
    function capsFor(providerName: string, modelName: string): ModelCaps {
      return findModel(providerName, modelName) ?? DEFAULT_CAPS
    }

    /**
     * 按给定的端点/模型/档位组一份请求路由，不动当前选择。
     * 子智能体拿它跑角色自己指定的模型，父会话不受影响。
     * 档位在这个模型上不存在时退回「默认」（不发字段），而不是把端点不认识的值发出去。
     */
    function routeFor(providerName: string, modelName: string, effort: EffortLevel): LlmRoute {
      const provider = (config.providers ?? {})[providerName]
      if (provider === undefined) {
        throw new Error(
          `没有名为 ${providerName} 的模型端点（检查 ~/.dsc/config.yaml 的 providers 段与对应 API key 环境变量）`,
        )
      }
      const model = findModel(providerName, modelName)
      const wire = effortToWire(capsFor(providerName, modelName), clampEffort(capsFor(providerName, modelName), effort))
      return {
        api: provider.api ?? OPENAI_COMPLETIONS_API,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: modelName,
        maxTokens: model?.maxTokens,
        // 工具结果预算等按实际路由取窗口（最小窗口收紧），别拿当前查看会话的模型算。
        contextWindow: model?.contextWindow ?? 128_000,
        temperature: config.temperature,
        thinking: wire.thinking,
        reasoningEffort: wire.reasoningEffort,
        // 显式缓存断点：只有端点自己声明了才带（缺省不带 = DeepSeek 请求体逐字节不变）
        ...(provider.cacheControl === true ? { cacheControl: true } : {}),
      }
    }

    /** 某个会话生效的三项：会话记过且模型还在配置里就用它，否则回落配置默认。 */
    interface EffectiveModel {
      provider: string
      model: string
      effort: EffortLevel
    }
    const effectiveOf = (session: Session): EffectiveModel => {
      // 最小假会话（探针）没有 state：按配置默认算，别把一次判定炸掉。
      const saved = typeof session.state === 'function' ? session.state('model') : undefined
      const provider = saved !== undefined && findModel(saved.provider, saved.model) !== undefined ? saved.provider : config.defaultProvider
      const model = saved !== undefined && findModel(saved.provider, saved.model) !== undefined ? saved.model : config.defaultModel
      const fallbackEffort = (ctx.get('settings')?.prefs().defaultEffort ?? 'default') as EffortLevel
      const effort = clampEffort(capsFor(provider, model), saved?.effort ?? fallbackEffort)
      return { provider, model, effort }
    }
    const windowOf = (effective: EffectiveModel): number => findModel(effective.provider, effective.model)?.contextWindow ?? 128_000

    /**
     * 某条会话的输出上限（0.9.1）：没有上限、或状态里是 `null` 时返回 null。
     *
     * 与 `effectiveOf` 同一套防御：最小假会话（探针）没有 state，按「没设上限」算。
     */
    const outputCapOf = (session: Session): number | null => {
      const saved = typeof session.state === 'function' ? session.state('llm-output-cap') : undefined
      const value = saved?.maxTokens
      return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
    }

    /**
     * 把会话的输出上限并进路由：与模型声明的上限取更小的那个，模型没声明就直接用上限。
     *
     * 生效入口：`route()`（当前会话）、`routeForSession()`（默认生效，压缩摘要可显式
     * 关掉）、带 `session` 的 `routeTo()`（工牌指定模型的子代理）。
     * `routeTo()` 不传 session 时不叠——那些调用方只想要「这个端点/模型」本身。
     */
    const withOutputCap = (route: LlmRoute, session: Session): LlmRoute => {
      const cap = outputCapOf(session)
      if (cap === null) return route
      return { ...route, maxTokens: route.maxTokens === undefined ? cap : Math.min(route.maxTokens, cap) }
    }

    const service: LlmService = {
      get provider() {
        return effectiveOf(ctx.session.current()).provider
      },
      get model() {
        return effectiveOf(ctx.session.current()).model
      },
      get effort() {
        return effectiveOf(ctx.session.current()).effort
      },
      get contextWindow() {
        return windowOf(effectiveOf(ctx.session.current()))
      },
      get inputModalities(): Modality[] {
        const effective = effectiveOf(ctx.session.current())
        return capsFor(effective.provider, effective.model).modalities
      },
      route(): LlmRoute {
        const session = ctx.session.current()
        const effective = effectiveOf(session)
        return withOutputCap(routeFor(effective.provider, effective.model, effective.effort), session)
      },
      routeForSession(session, options): LlmRoute {
        const effective = effectiveOf(session)
        const route = routeFor(effective.provider, effective.model, effective.effort)
        // 压缩摘要传 withOutputCap: false：上限只该 caps 对话模型的输出，摘要被压到
        // 几个 token 会把历史压坏（比「上限不生效」更糟）。
        return options?.withOutputCap === false ? route : withOutputCap(route, session)
      },
      providerOf(session) {
        return effectiveOf(session).provider
      },
      modelOf(session) {
        return effectiveOf(session).model
      },
      effortOf(session) {
        return effectiveOf(session).effort
      },
      contextWindowOf(session) {
        return windowOf(effectiveOf(session))
      },
      routeTo(provider, model, effort, session): LlmRoute {
        const route = routeFor(provider, model, effort)
        // 传了会话才叠上限：SDK 创建的子代理按规范继承父会话的上限；老调用点不传，
        // 语义不变（只按这个端点/模型组路由）。
        return session === undefined ? route : withOutputCap(route, session)
      },
      registerAdapter(adapter) {
        if (adapters.has(adapter.id)) {
          throw new Error(`协议适配器 ${adapter.id} 已经注册过（内置与插件不允许重名，换个 id）`)
        }
        adapters.set(adapter.id, adapter)
        return () => {
          if (adapters.get(adapter.id) === adapter) adapters.delete(adapter.id)
        }
      },
      stream(api, request, handlers) {
        const adapter = adapters.get(api)
        if (adapter === undefined) {
          const known = [...adapters.keys()].map((id) => (id === api ? `「${id}」` : id)).join('、')
          throw new Error(
            `端点声明的协议 ${api} 没有对应的适配器（已注册：${known}）。\n` +
              '检查 config.yaml 里这个端点的 api 字段，或启用提供该协议的插件。',
          )
        }
        // 会话归因（opencode Go 要求每条会话带一个稳定 id）：这里是所有模型请求的
        // **唯一汇聚点**——回合轮次、压缩、标题、审批、子智能体都从这条缝过，
        // 默认值在这里补一次全体受益。调用方手里有更准的会话（后台 agent 跑的
        // 不是「当前查看的会话」，见 core/loop）会自己填，填了就听它的。
        return adapter.stream(
          { ...request, sessionId: request.sessionId ?? currentSessionId(ctx) },
          {
            ...handlers,
            onSanitize: (report) => noticeSanitize(ctx, report),
            // 成功请求的追踪号只在这里留下一行：所有模型请求都从这条缝过，
            // 放在这里一次就够，不必让回合环、压缩、标题各记一遍。
            onRequestDebug: (debug) => {
              const id = debug.requestId ?? debug.cfRay
              if (id !== undefined) {
                ctx.logger.debug('llm %s request-id %s', api, id)
                // 同时落进请求所属会话的日志（note 记录）：事后按会话回查「那一次请求」靠这一条。
                // note 不进提示词、不上界面，也不改请求体，只占日志一行；后台/队友请求按
                // request.sessionId 归属，解析不到就不写，避免污染当前查看会话的日志与 mtime。
                const sessionId = request.sessionId
                const agent = ctx.get('agent') as
                  | { sessionById?: (sessionId: string) => { appendNote?: (id: string, text: string) => void } | undefined }
                  | undefined
                const owner =
                  sessionId === undefined || sessionId === ''
                    ? ctx.session.current()
                    : (agent?.sessionById?.(sessionId) ??
                      (sessionId === ctx.session.current().meta.id ? ctx.session.current() : null))
                owner?.appendNote?.('llm/request-id', `${api} ${id}`)
              }
              handlers.onRequestDebug?.(debug)
            },
          },
        )
      },
      setEffort(effort) {
        const session = ctx.session.current()
        const current = effectiveOf(session)
        const caps = capsFor(current.provider, current.model)
        if (!hasEffortLevel(caps, effort)) {
          const declared =
            caps.thinkingLevels.length === 0
              ? '这个模型没声明思考能力，只有「默认」可选'
              : `这个模型只支持：${caps.thinkingLevels.map((level) => THINKING_LEVEL_LABELS[level]).join('、')}`
          const wanted = effort === 'default' ? '默认' : THINKING_LEVEL_LABELS[effort]
          throw new Error(`思考档位「${wanted}」用不了 —— ${declared}（在设置 → 模型里给它勾上）`)
        }
        session.appendState('model', { provider: current.provider, model: current.model, effort })
        lastSelected = { provider: current.provider, model: current.model, effort }
        ctx.emit('dsc/changed')
      },
      setOutputCap(maxTokens, session) {
        const target = session ?? ctx.session.current()
        if (maxTokens === null) {
          // 写 null 而不是「删键」：日志是 append-only，只有最后一条 null 才能盖掉
          // 之前那份上限；重启后重放到这一条，读出来就是「没有上限」。
          target.appendState('llm-output-cap', null)
          ctx.emit('dsc/changed')
          return
        }
        if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
          throw new Error(`输出上限必须是正整数：实际 ${String(maxTokens)}`)
        }
        target.appendState('llm-output-cap', { maxTokens })
        ctx.emit('dsc/changed')
      },
      setModel(provider, model) {
        const target = (config.providers ?? {})[provider]
        if (target === undefined) {
          throw new Error(
            `没有名为 ${provider} 的端点；可用：${Object.keys(config.providers ?? {}).join('、') || '（无）'}`,
          )
        }
        if (!target.models.some((entry) => entry.id === model)) {
          throw new Error(
            `端点 ${provider} 没有模型 ${model}；可用：${target.models.map((entry) => entry.id).join('、')}`,
          )
        }
        // 原来选的档位在新模型上未必存在，退回「默认」比留着发不出去的值强
        const effort = clampEffort(capsFor(provider, model), effectiveOf(ctx.session.current()).effort)
        // 记进当前会话——恢复会话时优先用它，后台 agent 也按自己的记录取路由
        ctx.session.current().appendState('model', { provider, model, effort })
        lastSelected = { provider, model, effort }
        ctx.emit('dsc/changed')
      },
      parseModelRef(ref) {
        // 长端点名优先：「command/deepseek/deepseek-v4.1-flash」必须命中 command，
        // 而不是被前缀更短的「deepseek/」抢走（那会把模型名连斜杠一起切碎）。
        const names = Object.keys(config.providers ?? {}).sort((a, b) => b.length - a.length)
        for (const name of names) {
          if (ref.startsWith(`${name}/`)) return { provider: name, model: ref.slice(name.length + 1) }
        }
        return { provider: effectiveOf(ctx.session.current()).provider, model: ref }
      },
      listModels(): ModelChoiceView[] {
        const choices: ModelChoiceView[] = []
        // `config.providers` 可能整段没有（全新安装、还没配端点）：这里以前直接
        // `Object.values(config.providers)`，于是「设置 → 模型」与任何列模型的调用点
        // （如子智能体的授权模型清单）在 listModels() 时抛 TypeError，整页设置打不开。
        // 同一文件别处都写了 `?? {}`，这里补齐。
        for (const provider of Object.values(config.providers ?? {})) {
          for (const model of provider.models) {
            const extra = model.modalities.filter((modality: Modality) => modality !== 'text')
            choices.push({
              value: `${provider.name}/${model.id}`,
              provider: provider.name,
              // 一级菜单按显示名画（用户填了 `displayName` 就用它，没填等于端点名）；
              // 二级列表里仍按模型「自己的」id 画，不替它加前缀。
              providerDisplayName: provider.displayName === '' ? provider.name : provider.displayName,
              model: model.id,
              description: [
                provider.displayName,
                `${Math.round(model.contextWindow / 1000)}k 上下文`,
                extra.length > 0 ? extra.map((modality) => (modality === 'image' ? '照片' : '视频')).join('·') : '',
                model.thinkingLevels.length > 0 ? `思考 ${model.thinkingLevels.length} 档` : '无思考档位',
              ]
                .filter((part: string) => part !== '')
                .join(' · '),
              contextWindow: model.contextWindow,
              thinkingLevels: model.thinkingLevels,
              modalities: model.modalities,
            })
          }
        }
        return choices
      },
    }

    ctx.provide('llm', service)
  },
}
