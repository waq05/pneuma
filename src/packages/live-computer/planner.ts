/**
 * 实时模型适配器的注册表 + 首版回退规划器（DeepSeek Flash 视觉 + 工具调用）。
 *
 * ## 为什么需要回退规划器
 *
 * 真正的全双工实时音视频模型 API 还没接（`RealtimeModelProvider` 注册表首版为空）。
 * 但实时看屏的效果来自「连续采集 + 看懂当前帧 + 叠加层标注 + 立刻动手」，这条链路
 * 用一次视觉 + 工具调用就能跑通：界面每轮把最新一帧压成 JPEG 传到附件仓库，这里把
 * 帧读成 data URL 发给视觉模型，要求它用 `live_computer` 工具返回「一句话 + 标注 + 动作」。
 *
 * 将来接入真正的实时模型时实现 `RealtimeModelProvider` 并注册进表里，插件会优先用它；
 * 界面、叠加层、执行器与安全层一行都不用改。
 *
 * @module @pneuma/live-computer/planner
 */
import type { LiveModelPlan, LivePlanRequest, RealtimeModelProvider } from '@pneuma/runtime/contract.js'
import type { PlannerEndpoint } from './config.js'
import { ACTION_TYPES, ANNOTATION_TYPES, parseArguments, parsePlanArgs } from './safety.js'

/** 模型必须调用的工具名。 */
export const LIVE_TOOL_NAME = 'live_computer'

/** 默认请求超时：视觉模型看一帧一般 2–10 秒，给 60 秒余量。 */
const PLAN_TIMEOUT_MS = 60_000

/** 实时模型适配器注册表（一个 id 只许注册一次，重复注册当场报错）。 */
export class LiveProviderRegistry {
  private readonly providers = new Map<string, RealtimeModelProvider>()

  /** 注册一个适配器；返回退订函数。 */
  register(provider: RealtimeModelProvider): () => void {
    const id = provider.id.trim()
    if (id === '') throw new Error('实时模型适配器的 id 不能为空')
    if (this.providers.has(id)) throw new Error(`实时模型适配器 ${id} 已经注册过了`)
    this.providers.set(id, provider)
    return () => {
      if (this.providers.get(id) === provider) this.providers.delete(id)
    }
  }

  /** 当前注册的全部适配器（按注册顺序）。 */
  list(): RealtimeModelProvider[] {
    return [...this.providers.values()]
  }

  /** 挑第一个此刻可用的真实时适配器；没有就 null（回退到视觉规划器）。 */
  pickAvailable(): RealtimeModelProvider | null {
    for (const provider of this.providers.values()) {
      try {
        if (provider.available()) return provider
      } catch {
        // available() 抛错按不可用处理
      }
    }
    return null
  }
}

/** 系统提示：坐标口径、动作表、安全边界与观察规则都写死在这里。 */
export function systemPrompt(request: Pick<LivePlanRequest, 'allowlist' | 'disabledActions' | 'context'>): string {
  const allow = request.allowlist.length > 0 ? request.allowlist.join('、') : '（未限制）'
  const disabled = request.disabledActions.length > 0 ? request.disabledActions.join('、') : '（无）'
  const lines = [
    '你是 Puma 的实时看屏操作助手，正在看用户的 Windows 桌面。每轮你会收到当前屏幕的一帧截图和用户的一句话。',
    '你的输出必须是调用 live_computer 工具，包含：say（对用户说的一句简短中文）、annotations（画面标注数组）、actions（要执行的桌面动作数组）。',
    '',
    '## 坐标规则（必须严格遵守）',
    '- 所有坐标都是相对这张截图的归一化整数 0–1000：左上角是 (0,0)，右下角是 (1000,1000)，x 向右、y 向下。',
    '- 不要把像素坐标当输出；不要输出 0–1 的小数。',
    '',
    '## 标注（annotations）',
    '- type 可为：box / rect（x,y,width,height）、circle（圆心 x,y + 直径 width,height）、line / arrow（x,y 到 toX,toY）、text / label（x,y + text）、ink（points 折线点列）。',
    '- 可选 color 为 #rrggbb；不写则用默认橙色。',
    '- 标注要少而准：只标用户需要看的位置，不要把整屏都框满。',
    '',
    '## 动作（actions）',
    '- click / double_click / right_click / middle_click / move：x,y；可选 button=left|right|middle，click 可带 count=2。',
    '- drag：x,y（起点）到 toX,toY（终点），可选 durationMs；scroll：x,y，amount 为滚轮档数（正数向上），axis=vertical|horizontal。',
    '- type：text（要输入的文本，中文可直接输入）；text 也可写作 type 的别名。',
    '- key：key（单个键名，如 enter / tab / esc / f5）；hotkey：key（组合键如 ctrl+c / alt+tab），也支持 modifiers 数组。',
    '- wait：waitMs（等待毫秒）；release：释放挂起键鼠；inspect：只读查看前台窗口；stop / hangup：结束会话。',
    '- confirm：可选动作 {type:"confirm", title, detail} 或顶层字段 confirm:{title,detail}；先让用户确认再执行 actions。',
    '- 顶层可选字段：label（顶部标签，3–5 秒）、clearAnnotations（先清空叠加层）、ingress（指针/键盘动作必须携带：你依据的画面帧标识 epoch:revision / 帧号 / 时间戳；缺省或过期时宿主会拒绝动作与清层）、hold（true 暂停新动作 / false 恢复 Planner Hold）、directive（给用户的短提示，显示在顶部横幅）。',
    '- clearAnnotations 也接受 {ingress} 对象：只有该帧仍新鲜时才清空叠加层。',
    '- 坐标动作的 x,y 一律是上述归一化坐标；一次计划最多 8 个动作，能一步做完就别拆成十步。',
    '',
    '## 行为规则',
    '- 先看清画面再决定：不确定时优先只标注并告诉用户你的判断，不要盲点。',
    '- 「点击成功」不等于「目标达成」：每次只做当前最确定的一步，下一轮再看结果。',
    '- 不要重复上一轮已经失败或没有效果的动作。',
    '- 绝不输入密码、API key、token 等凭据；绝不执行删除、格式化、关机这类危险操作。',
    '- 不要操作与用户指令无关的窗口，不要读取或复述屏幕上的隐私内容。',
    `- 允许操作的应用：${allow}；禁用动作：${disabled}。`,
  ]
  const context = typeof request.context === 'string' ? request.context.trim() : ''
  if (context !== '') lines.push('', '## 会话上下文（用户提供，贯穿本次会话）', context)
  lines.push(
    '',
    '## 观察模式',
    '- 当用户消息以 [OBSERVE] 开头时：只观察，不要返回任何 actions；用 say 说明当前画面状态，必要时用 annotations 标注。',
  )
  return lines.join('\n')
}

/** 工具定义：一个函数承载 say / annotations / actions。 */
export function liveToolDefinition(): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: LIVE_TOOL_NAME,
      description: '实时看屏助手的一步输出：对用户说一句话、在画面上做标注、需要时执行桌面动作。坐标一律是相对截图的归一化整数 0–1000。',
      parameters: {
        type: 'object',
        properties: {
          say: { type: 'string', description: '对用户说的一句简短中文' },
          label: { type: 'string', description: '可选：叠加层顶部短标签（显示 3–5 秒）' },
          clearAnnotations: { type: 'boolean', description: '可选：执行前先清空叠加层已有标注（可配合 ingress 校验新鲜度）' },
          ingress: { type: 'string', description: '指针/键盘动作必须携带：画面帧标识（epoch:revision / 帧号 / 时间戳），缺省或过期时宿主会拒绝动作与清层' },
          hold: { type: 'boolean', description: '可选：请求开启/退出 Planner Hold（true 暂停新动作，false 恢复）' },
          directive: { type: 'string', description: '可选：给用户的短提示，显示在顶部横幅与日志' },
          confirm: {
            type: 'object',
            description: '可选：显式请求用户确认（批准后才执行 actions）',
            properties: {
              title: { type: 'string' },
              detail: { type: 'string' },
            },
          },
          annotations: {
            type: 'array',
            maxItems: 40,
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: [...ANNOTATION_TYPES] },
                x: { type: 'number' },
                y: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
                toX: { type: 'number' },
                toY: { type: 'number' },
                text: { type: 'string' },
                color: { type: 'string' },
                points: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { x: { type: 'number' }, y: { type: 'number' } },
                    required: ['x', 'y'],
                  },
                },
              },
              required: ['type'],
            },
          },
          actions: {
            type: 'array',
            maxItems: 20,
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: [...ACTION_TYPES] },
                x: { type: 'number' },
                y: { type: 'number' },
                toX: { type: 'number' },
                toY: { type: 'number' },
                button: { type: 'string', enum: ['left', 'right', 'middle'] },
                amount: { type: 'number' },
                axis: { type: 'string', enum: ['vertical', 'horizontal'] },
                durationMs: { type: 'number' },
                text: { type: 'string' },
                key: { type: 'string' },
                waitMs: { type: 'number' },
                title: { type: 'string' },
                detail: { type: 'string' },
                sensitive: { type: 'boolean' },
              },
              required: ['type'],
            },
          },
        },
        required: ['say', 'annotations', 'actions'],
      },
    },
  }
}

/** 组装用户消息文本（[OBSERVE] 前缀触发只观察）。 */
export function userPrompt(request: Pick<LivePlanRequest, 'instruction' | 'observe' | 'previousMessage'>): string {
  const lines: string[] = []
  lines.push(request.observe ? `[OBSERVE] 用户没让你动手，只观察当前画面。${request.instruction === '' ? '' : `补充说明：${request.instruction}`}` : request.instruction)
  if (request.previousMessage !== '') lines.push(`上一轮你说过：${request.previousMessage}`)
  return lines.join('\n')
}

/** 从模型响应体里取错误说明。 */
function apiErrorMessage(payload: unknown, fallback: string): string {
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const error = record['error']
    if (error !== null && typeof error === 'object') {
      const message = (error as Record<string, unknown>)['message']
      if (typeof message === 'string' && message !== '') return message.slice(0, 500)
    }
    const message = record['message']
    if (typeof message === 'string' && message !== '') return message.slice(0, 500)
  }
  return fallback
}

/** 把一次响应体解析成规划（优先 tool_calls，其次 JSON 正文，最后纯文字兜底）。 */
export function parsePlannerResponse(payload: unknown): LiveModelPlan {
  if (payload === null || typeof payload !== 'object') {
    return { say: '模型返回了空响应', annotations: [], actions: [] }
  }
  const choices = (payload as Record<string, unknown>)['choices']
  const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined
  const message = first?.['message'] as Record<string, unknown> | undefined
  if (message === undefined) return { say: '模型响应里没有 message', annotations: [], actions: [] }
  const toolCalls = Array.isArray(message['tool_calls']) ? message['tool_calls'] : []
  let toolArgs: unknown = null
  for (const call of toolCalls) {
    if (call === null || typeof call !== 'object') continue
    const record = call as Record<string, unknown>
    const fn = record['function'] as Record<string, unknown> | undefined
    if (fn === undefined) continue
    if (fn['name'] === LIVE_TOOL_NAME || toolArgs === null) {
      toolArgs = fn['arguments']
      if (fn['name'] === LIVE_TOOL_NAME) break
    }
  }
  if (toolArgs !== null) {
    if (parseArguments(toolArgs) === null) {
      return { say: '模型返回的工具参数不是合法 JSON，已忽略这一轮的动作', annotations: [], actions: [] }
    }
    const parsed = parsePlanArgs(toolArgs)
    return {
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
  }
  const content = message['content']
  if (typeof content === 'string' && content.trim() !== '') {
    const parsed = parseArguments(content)
    if (parsed !== null) {
      const plan = parsePlanArgs(parsed)
      return {
        say: plan.say === '' ? '（模型没有说明）' : plan.say,
        annotations: plan.annotations,
        actions: plan.actions,
        ...(plan.label === undefined ? {} : { label: plan.label }),
        ...(plan.clearAnnotations === true ? { clearAnnotations: true } : {}),
        ...(plan.confirm === undefined ? {} : { confirm: plan.confirm }),
        ...(plan.ingress === undefined ? {} : { ingress: plan.ingress }),
        ...(plan.clearIngress === undefined ? {} : { clearIngress: plan.clearIngress }),
        ...(plan.hold === undefined ? {} : { hold: plan.hold }),
        ...(plan.directive === undefined ? {} : { directive: plan.directive }),
      }
    }
    return { say: content.trim().slice(0, 2000), annotations: [], actions: [] }
  }
  return { say: '模型没有返回可用的内容', annotations: [], actions: [] }
}

/** 回退规划器：用视觉模型 + 工具调用完成一次规划。 */
export interface DeepSeekPlanInput extends LivePlanRequest {
  endpoint: PlannerEndpoint
}

/**
 * 发一次视觉规划请求（OpenAI 兼容 `/chat/completions` + `tools`）。
 *
 * 失败时抛一句人能读的错（HTTP 状态、模型错误说明、超时）。返回前已净化：动作 /
 * 标注都过了 `parsePlanArgs`，不会把模型吐的脏形状带到执行层。
 */
export async function deepSeekPlan(input: DeepSeekPlanInput): Promise<LiveModelPlan> {
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  if (input.signal.aborted) controller.abort()
  else input.signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), PLAN_TIMEOUT_MS)
  const url = `${input.endpoint.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const body = {
    model: input.endpoint.model,
    messages: [
      { role: 'system', content: systemPrompt(input) },
      {
        role: 'user',
        content: [
          { type: 'text', text: userPrompt(input) },
          { type: 'image_url', image_url: { url: input.frameDataUrl } },
        ],
      },
    ],
    tools: [liveToolDefinition()],
    tool_choice: 'auto',
    temperature: 0.2,
    max_tokens: 1200,
    stream: false,
  }
  try {
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${input.endpoint.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(input.signal.aborted ? '实时看屏这一轮被取消' : `视觉规划请求超时（${String(PLAN_TIMEOUT_MS / 1000)} 秒）`)
      }
      throw new Error(`视觉规划请求发不出去：${error instanceof Error ? error.message : String(error)}`)
    }
    let payload: unknown = null
    const text = await response.text()
    try {
      payload = JSON.parse(text) as unknown
    } catch {
      payload = null
    }
    if (!response.ok) {
      const detail = apiErrorMessage(payload, text.trim().slice(0, 500) || response.statusText || '（无响应体）')
      throw new Error(`视觉规划请求失败（HTTP ${String(response.status)}）：${detail}`)
    }
    if (payload === null) throw new Error('视觉规划响应不是合法 JSON')
    return parsePlannerResponse(payload)
  } finally {
    clearTimeout(timer)
    input.signal.removeEventListener('abort', onAbort)
  }
}
