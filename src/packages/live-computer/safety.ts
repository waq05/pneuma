/**
 * live-computer 的安全层：模型输出净化、动作风险分级、白名单匹配与坐标换算。
 *
 * 这一层刻意全是纯函数（不碰 koffi、不碰文件）：既能被包级测试逐条钉住，也能在
 * 真实执行前把模型给的脏 JSON 收成有限形状。真正的执行在 `koffi-input.ts`。
 *
 * 安全口径：
 * - **永不代输凭据**：`type` 文本命中密钥形状直接拦（与 computer-use 同一条红线）；
 * - **灾难命令不当普通文本**：`type` 文本被 `classifyCommand` 判 deny 直接拦；
 * - **Win 键永远拒绝**（会切走整个桌面）；系统级热键（alt+f4 / ctrl+shift+esc / ctrl+alt+del）要确认；
 * - **白名单按前台窗口判**：进程名或标题包含规则才算放行，名单为空才不限；
 * - 模型显式标 `sensitive: true` 的动作走确认（设置里 `confirmSensitive` 可关，但上面的硬红线不受它影响）。
 *
 * @module @pneuma/live-computer/safety
 */
import { classifyCommand } from '@pneuma/runtime/core/command-policy.js'
import { redact } from '@pneuma/runtime/core/secrets.js'
import { splitList } from '@pneuma/runtime/core/strings.js'
import type { LiveAction, LiveActionType, LiveAnnotation, LiveAnnotationType, LivePoint, LiveScreenRect } from '@pneuma/runtime/contract.js'

/** 模型可请求的全部动作类型（与契约一字不差）。 */
export const ACTION_TYPES: readonly LiveActionType[] = [
  'click',
  'double_click',
  'right_click',
  'middle_click',
  'move',
  'drag',
  'scroll',
  'type',
  'key',
  'hotkey',
  'wait',
  'release',
  'inspect',
  'stop',
  'hangup',
]

/** 控制/只读动作：不需要应用白名单、不能被禁用清单关掉，也不会被设置成敏感确认。 */
export const CONTROL_ACTION_TYPES: ReadonlySet<LiveActionType> = new Set<LiveActionType>([
  'release',
  'inspect',
  'stop',
  'hangup',
])

/** 不需要应用白名单的只读/控制动作（wait 也不动前台程序）。 */
export const ALLOWLIST_EXEMPT_TYPES: ReadonlySet<LiveActionType> = new Set<LiveActionType>([
  'wait',
  'release',
  'inspect',
  'stop',
  'hangup',
])

/** 依赖当前画面的输入动作：画面帧超过新鲜度窗口时拒绝执行（控制/只读动作始终放行）。 */
export const FRESHNESS_GUARDED_TYPES: ReadonlySet<LiveActionType> = new Set<LiveActionType>([
  'click',
  'double_click',
  'right_click',
  'middle_click',
  'move',
  'drag',
  'scroll',
  'type',
  'key',
  'hotkey',
])

/** 会话内非控制动作的总数上限；达到上限后自动进入 Planner Hold，控制动作仍放行。 */
export const MAX_SESSION_ACTIONS = 200

/** 默认需要逐批确认的输入类动作（点击类仍放行，控制/只读动作始终放行）。 */
export const DEFAULT_CONFIRM_ACTION_TYPES: ReadonlySet<LiveActionType> = new Set<LiveActionType>([
  'type',
  'key',
  'hotkey',
])

/** 模型可请求的全部标注类型。 */
export const ANNOTATION_TYPES: readonly LiveAnnotationType[] = ['box', 'rect', 'line', 'circle', 'arrow', 'text', 'label', 'ink']

/** 设置里可禁用的动作名（点类型的统一归 `click`，键盘统一归 `key`）。 */
export const DISABLABLE_ACTIONS = ['click', 'move', 'drag', 'scroll', 'type', 'key', 'wait'] as const

/** 模型给的一句 `say` 最大长度。 */
const MAX_SAY = 2000
/** 一次规划最多收多少条动作 / 标注。 */
const MAX_ACTIONS = 20
const MAX_ANNOTATIONS = 40
/** 输入文本最大长度（与界面通道单条消息同档）。 */
const MAX_TYPE_TEXT = 20_000
/** ink 点列最大长度。 */
const MAX_INK_POINTS = 200

/** 一次规划的净化结果。 */
export interface ParsedPlan {
  say: string
  annotations: LiveAnnotation[]
  actions: LiveAction[]
  /** 被丢弃的脏字段说明（写进审计，不回给模型当动作）。 */
  notes: string[]
  /** 顶部标签（显示 3–5 秒）。 */
  label?: string
  /** 先清空叠加层已有标注。 */
  clearAnnotations?: boolean
  /** 显式请求用户确认（title / detail）；批准后才执行 actions。 */
  confirm?: { title: string; detail: string }
  /** 模型提供的画面帧标识（epoch:revision / 帧号 / 时间戳毫秒）。 */
  ingress?: string | number
  /** `annotations.clear` 绑定的帧标识（过期则忽略清层）。 */
  clearIngress?: string | number
  /** 请求开启/退出 Planner Hold。 */
  hold?: boolean
  /** 给用户的短提示（顶部横幅 + 日志）。 */
  directive?: string
}

/** 把数字收进 [min, max]；不是有限数给 undefined。 */
function clampNumber(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(max, Math.max(min, value))
}

/** 归一化坐标（0–1000 的整数）。 */
function unit(value: unknown): number | undefined {
  const number = clampNumber(value, 0, 1000)
  return number === undefined ? undefined : Math.round(number)
}

/** 把模型给的 `arguments`（对象或 JSON 字符串，可能裹着 ``` 围栏）解析成对象。 */
export function parseArguments(raw: unknown): Record<string, unknown> | null {
  let value: unknown = raw
  if (typeof value === 'string') {
    let text = value.trim()
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
    if (fenced !== null && fenced[1] !== undefined) text = fenced[1].trim()
    try {
      value = JSON.parse(text) as unknown
    } catch {
      return null
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** 动作类型别名：兼容 `computer.` 前缀、连字符与常见同义名（`text`/`sleep` 等）。 */
const ACTION_ALIASES: Readonly<Record<string, string>> = {
  text: 'type',
  sleep: 'wait',
  doubleclick: 'double_click',
  rightclick: 'right_click',
  middleclick: 'middle_click',
  click: 'click',
  move: 'move',
  drag: 'drag',
  scroll: 'scroll',
  type: 'type',
  key: 'key',
  hotkey: 'hotkey',
  wait: 'wait',
  release: 'release',
  inspect: 'inspect',
  stop: 'stop',
  hangup: 'hangup',
}

/** 归一化 wire 动作类型（去 `computer.` 前缀、转下划线、查别名）。 */
export function normalizeActionType(raw: string): string {
  let value = raw.trim().toLowerCase()
  if (value.startsWith('computer.')) value = value.slice('computer.'.length)
  value = value.replace(/-/g, '_')
  return ACTION_ALIASES[value] ?? value
}

/** 解析一条动作（认不准就丢，并在 notes 里说明）。 */
function parseAction(raw: unknown, index: number, notes: string[]): LiveAction | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    notes.push(`动作 #${String(index + 1)} 不是对象，已丢弃`)
    return null
  }
  const record = raw as Record<string, unknown>
  const rawType = typeof record['type'] === 'string' ? record['type'] : ''
  const normalizedType = normalizeActionType(rawType)
  const explicitButton =
    record['button'] === 'left' || record['button'] === 'right' || record['button'] === 'middle'
      ? record['button']
      : undefined
  const count = clampNumber(record['count'], 1, 3)
  let type = normalizedType
  if (type === 'click') {
    if (explicitButton === 'right') type = 'right_click'
    else if (explicitButton === 'middle') type = 'middle_click'
    else if (count !== undefined && count >= 2) type = 'double_click'
  }
  if (!(ACTION_TYPES as readonly string[]).includes(type)) {
    notes.push(`动作 #${String(index + 1)} 类型不认识（${rawType === '' ? '(空)' : rawType}），已丢弃`)
    return null
  }
  const actionType = type as LiveActionType
  const x = unit(record['x'])
  const y = unit(record['y'])
  const action: LiveAction = { type: actionType }
  if (x !== undefined) action.x = x
  if (y !== undefined) action.y = y
  if (record['sensitive'] === true) action.sensitive = true

  if (
    actionType === 'click' ||
    actionType === 'double_click' ||
    actionType === 'right_click' ||
    actionType === 'middle_click' ||
    actionType === 'move' ||
    actionType === 'scroll'
  ) {
    if (x === undefined || y === undefined) {
      notes.push(`动作 #${String(index + 1)}（${actionType}）缺坐标，已丢弃`)
      return null
    }
  }
  if (actionType === 'drag') {
    const rawToX = record['toX'] ?? record['x2']
    const rawToY = record['toY'] ?? record['y2']
    const toX = unit(rawToX)
    const toY = unit(rawToY)
    if (x === undefined || y === undefined || toX === undefined || toY === undefined) {
      notes.push(`动作 #${String(index + 1)}（drag）缺起点或终点，已丢弃`)
      return null
    }
    action.toX = toX
    action.toY = toY
    const durationMs = clampNumber(record['durationMs'], 0, 5000)
    if (durationMs !== undefined) action.durationMs = Math.round(durationMs)
  }
  if (actionType === 'scroll') {
    const amount = clampNumber(record['amount'], -30, 30)
    action.amount = amount === undefined ? 3 : Math.round(amount) || 3
    const axis = typeof record['axis'] === 'string' ? record['axis'].trim().toLowerCase() : ''
    if (axis === 'horizontal' || axis === 'h' || axis === 'x') action.axis = 'horizontal'
  }
  if (actionType === 'type') {
    const rawText = record['text'] ?? record['content']
    const text = typeof rawText === 'string' ? rawText.slice(0, MAX_TYPE_TEXT) : ''
    if (text === '') {
      notes.push(`动作 #${String(index + 1)}（type）没有文本，已丢弃`)
      return null
    }
    action.text = text
  }
  if (actionType === 'key' || actionType === 'hotkey') {
    const combo = typeof record['combo'] === 'string' ? record['combo'].trim() : ''
    const single =
      typeof record['key'] === 'string'
        ? record['key'].trim()
        : typeof record['name'] === 'string'
          ? record['name'].trim()
          : ''
    const modifiers = Array.isArray(record['modifiers'])
      ? record['modifiers']
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim().toLowerCase())
          .filter((item) => item !== '')
      : []
    let key = combo
    if (key === '' && single !== '') {
      key = modifiers.length > 0 ? `${modifiers.join('+')}+${single}` : single
    }
    if (key === '') {
      notes.push(`动作 #${String(index + 1)}（${actionType}）没有键名，已丢弃`)
      return null
    }
    action.key = key.slice(0, 100)
  }
  if (actionType === 'wait') {
    const seconds = clampNumber(record['seconds'], 0, 30)
    const rawMs = record['waitMs'] ?? record['ms'] ?? record['duration']
    const waitMs =
      rawMs !== undefined
        ? clampNumber(rawMs, 0, 30_000)
        : seconds !== undefined
          ? seconds * 1000
          : 300
    action.waitMs = waitMs === undefined ? 300 : Math.round(waitMs)
  }
  if (explicitButton !== undefined) action.button = explicitButton
  return action
}

/** 解析一条标注。 */
function parseAnnotation(raw: unknown, index: number, notes: string[]): LiveAnnotation | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    notes.push(`标注 #${String(index + 1)} 不是对象，已丢弃`)
    return null
  }
  const record = raw as Record<string, unknown>
  const type = typeof record['type'] === 'string' ? record['type'].trim() : ''
  if (!(ANNOTATION_TYPES as readonly string[]).includes(type)) {
    notes.push(`标注 #${String(index + 1)} 类型不认识（${type === '' ? '(空)' : type}），已丢弃`)
    return null
  }
  const annotation: LiveAnnotation = { type: type as LiveAnnotationType }
  const x = unit(record['x'])
  const y = unit(record['y'])
  if (x !== undefined) annotation.x = x
  if (y !== undefined) annotation.y = y
  const width = unit(record['width'])
  const height = unit(record['height'])
  if (width !== undefined) annotation.width = width
  if (height !== undefined) annotation.height = height
  const toX = unit(record['toX'])
  const toY = unit(record['toY'])
  if (toX !== undefined) annotation.toX = toX
  if (toY !== undefined) annotation.toY = toY
  const text = typeof record['text'] === 'string' ? record['text'].slice(0, 500) : undefined
  if (text !== undefined && text !== '') annotation.text = text
  const color = typeof record['color'] === 'string' && /^#[0-9a-fA-F]{6}$/.test(record['color']) ? record['color'] : undefined
  if (color !== undefined) annotation.color = color
  if (type === 'ink') {
    const rawPoints = record['points']
    if (!Array.isArray(rawPoints)) {
      notes.push(`标注 #${String(index + 1)}（ink）缺 points，已丢弃`)
      return null
    }
    const points: LivePoint[] = []
    for (const item of rawPoints.slice(0, MAX_INK_POINTS)) {
      if (item === null || typeof item !== 'object') continue
      const point = item as Record<string, unknown>
      const px = unit(point['x'])
      const py = unit(point['y'])
      if (px !== undefined && py !== undefined) points.push({ x: px, y: py })
    }
    if (points.length < 2) {
      notes.push(`标注 #${String(index + 1)}（ink）点数不足 2，已丢弃`)
      return null
    }
    annotation.points = points
    return annotation
  }
  if (type === 'box' || type === 'rect') {
    if (x === undefined || y === undefined || width === undefined || height === undefined || width <= 0 || height <= 0) {
      notes.push(`标注 #${String(index + 1)}（${type}）缺 x/y/width/height，已丢弃`)
      return null
    }
  }
  if (type === 'line' || type === 'arrow') {
    if (x === undefined || y === undefined || toX === undefined || toY === undefined) {
      notes.push(`标注 #${String(index + 1)}（${type}）缺端点，已丢弃`)
      return null
    }
  }
  if (type === 'text' || type === 'label') {
    if (annotation.text === undefined) {
      notes.push(`标注 #${String(index + 1)}（${type}）没有文本，已丢弃`)
      return null
    }
    if (x === undefined || y === undefined) {
      annotation.x = annotation.x ?? 20
      annotation.y = annotation.y ?? 20
    }
  }
  return annotation
}

/** 解析帧标识 / ingress：非空字符串（≤120 字）或有限数字。 */
function parseIngress(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const text = value.trim()
    if (text !== '') return text.slice(0, 120)
  }
  return undefined
}

/** 解析 Planner Hold 值（布尔、字符串或 `{ hold / change / mode }` 对象）。 */
function parseHoldValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === 'hold' || text === 'pause' || text === 'paused' || text === 'on' || text === 'true') return true
    if (text === 'resume' || text === 'release' || text === 'running' || text === 'off' || text === 'false') return false
    return undefined
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    for (const key of ['hold', 'plannerHold', 'planner_hold', 'paused']) {
      if (typeof rec[key] === 'boolean') return rec[key] as boolean
    }
    for (const key of ['change', 'mode', 'state', 'action']) {
      const nested = parseHoldValue(rec[key])
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/** 把工具调用实参净化成规划：超量的动作 / 标注截断，非法项丢弃并记 notes。 */
export function parsePlanArgs(raw: unknown): ParsedPlan {
  const record = parseArguments(raw)
  if (record === null) return { say: '', annotations: [], actions: [], notes: ['模型输出不是合法 JSON 对象'] }
  const sayRaw = typeof record['say'] === 'string' ? record['say'].trim().slice(0, MAX_SAY) : ''
  const notes: string[] = []
  const labelRaw = typeof record['label'] === 'string' ? record['label'].trim().slice(0, 200) : ''
  const ingress = parseIngress(record['ingress'] ?? record['frameIngress'])
  const rawClear = record['clearAnnotations'] ?? record['clear_annotations'] ?? record['annotationsClear']
  let clearAnnotations = false
  let clearIngress: string | number | undefined
  if (rawClear === true || rawClear === 'clear' || rawClear === 'clear_overlay') {
    clearAnnotations = true
  } else if (rawClear !== null && typeof rawClear === 'object' && !Array.isArray(rawClear)) {
    const clearRec = rawClear as Record<string, unknown>
    if (clearRec['enabled'] !== false) {
      clearAnnotations = true
      clearIngress = parseIngress(clearRec['ingress'] ?? clearRec['frameIngress'])
    }
  }
  clearIngress = parseIngress(record['clearIngress'] ?? record['clear_ingress']) ?? clearIngress
  let hold: boolean | undefined
  for (const key of ['hold', 'plannerHold', 'planner_hold']) {
    const parsed = parseHoldValue(record[key])
    if (parsed !== undefined) {
      hold = parsed
      break
    }
  }
  const rawSetting = record['plannerSetting'] ?? record['planner_setting']
  let nestedDirective = ''
  if (rawSetting !== undefined) {
    const parsedHold = parseHoldValue(rawSetting)
    if (parsedHold !== undefined) hold = parsedHold
    if (rawSetting !== null && typeof rawSetting === 'object' && !Array.isArray(rawSetting)) {
      const settingRec = rawSetting as Record<string, unknown>
      for (const candidate of [settingRec, settingRec['change'], settingRec['mode']]) {
        if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
          const rec = candidate as Record<string, unknown>
          if (typeof rec['directive'] === 'string' && rec['directive'].trim() !== '') {
            nestedDirective = rec['directive']
            break
          }
        }
      }
    }
  }
  const directiveRaw =
    typeof record['directive'] === 'string' && record['directive'].trim() !== ''
      ? record['directive']
      : nestedDirective !== ''
        ? nestedDirective
        : typeof record['hint'] === 'string'
          ? record['hint']
          : ''
  const directive = directiveRaw.trim().slice(0, 200)
  const parseConfirmValue = (value: unknown): { title: string; detail: string } | null => {
    if (value === true) return { title: '需要你确认', detail: '' }
    if (typeof value === 'string' && value.trim() !== '') {
      return { title: value.trim().slice(0, 200), detail: '' }
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>
      const titleRaw =
        typeof rec['title'] === 'string'
          ? rec['title']
          : typeof rec['text'] === 'string'
            ? rec['text']
            : typeof rec['message'] === 'string'
              ? rec['message']
              : ''
      const detailRaw =
        typeof rec['detail'] === 'string'
          ? rec['detail']
          : typeof rec['reason'] === 'string'
            ? rec['reason']
            : ''
      const title = titleRaw.trim().slice(0, 200) || '需要你确认'
      return { title, detail: detailRaw.trim().slice(0, 500) }
    }
    return null
  }
  let confirm: { title: string; detail: string } | undefined = parseConfirmValue(record['confirm']) ?? undefined
  const actions: LiveAction[] = []
  const rawActions = Array.isArray(record['actions']) ? record['actions'] : []
  if (rawActions.length > MAX_ACTIONS) notes.push(`动作超过 ${String(MAX_ACTIONS)} 条，超出部分已丢弃`)
  for (let index = 0; index < Math.min(rawActions.length, MAX_ACTIONS); index += 1) {
    const item = rawActions[index]
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const itemRecord = item as Record<string, unknown>
      const rawType = typeof itemRecord['type'] === 'string' ? itemRecord['type'] : ''
      if (normalizeActionType(rawType) === 'confirm') {
        if (confirm === undefined) confirm = parseConfirmValue(itemRecord) ?? undefined
        continue
      }
    }
    const action = parseAction(item, index, notes)
    if (action !== null) actions.push(action)
  }
  const annotations: LiveAnnotation[] = []
  const rawAnnotations = Array.isArray(record['annotations']) ? record['annotations'] : []
  if (rawAnnotations.length > MAX_ANNOTATIONS) notes.push(`标注超过 ${String(MAX_ANNOTATIONS)} 条，超出部分已丢弃`)
  for (let index = 0; index < Math.min(rawAnnotations.length, MAX_ANNOTATIONS); index += 1) {
    const annotation = parseAnnotation(rawAnnotations[index], index, notes)
    if (annotation !== null) annotations.push(annotation)
  }
  return {
    say: sayRaw,
    annotations,
    actions,
    notes,
    ...(labelRaw === '' ? {} : { label: labelRaw }),
    ...(clearAnnotations ? { clearAnnotations: true } : {}),
    ...(confirm === undefined ? {} : { confirm }),
    ...(ingress === undefined ? {} : { ingress }),
    ...(clearIngress === undefined ? {} : { clearIngress }),
    ...(hold === undefined ? {} : { hold }),
    ...(directive === '' ? {} : { directive }),
  }
}

/** 规则清单：逗号分隔字符串 → 去空白的数组。 */
export function splitRules(text: string): string[] {
  return splitList(text)
}

/** 动作归属的禁用名（`middle_click` / `double_click` / `right_click` 归 `click`，`hotkey` 归 `key`）。 */
export function disabledNameOf(type: LiveActionType): string {
  if (type === 'double_click' || type === 'right_click' || type === 'middle_click') return 'click'
  if (type === 'hotkey') return 'key'
  return type
}

/** 这个动作有没有被设置里的禁用清单关掉（控制/只读动作不可禁用）。 */
export function isActionDisabled(type: LiveActionType, disabled: ReadonlySet<string>): boolean {
  if (CONTROL_ACTION_TYPES.has(type)) return false
  return disabled.has(type) || disabled.has(disabledNameOf(type))
}

/** 把按键组合拆成小写片段（`Ctrl + C` → ['ctrl','c']）。 */
export function splitCombo(key: string): string[] {
  return key
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '')
}

/** 系统级热键：要用户确认才发。 */
const SYSTEM_HOTKEYS = new Set(['alt+f4', 'ctrl+shift+esc', 'ctrl+alt+del'])
/** Win 键名（永远拒绝）。 */
const WIN_KEYS = new Set(['win', 'meta', 'super', 'cmd', 'command', 'lwin', 'rwin'])

/** 动作风险裁决。 */
export type ActionVerdict = { verdict: 'allow' } | { verdict: 'confirm'; reason: string } | { verdict: 'block'; reason: string }

/** 给审计 / 确认卡用的一句话动作摘要。 */
export function describeAction(action: LiveAction): string {
  const point = action.x !== undefined && action.y !== undefined ? `(${String(action.x)},${String(action.y)})` : ''
  switch (action.type) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'middle_click':
    case 'move':
    case 'scroll':
      return `${action.type}${point}${action.type === 'scroll' ? ` ×${String(action.amount ?? 3)}${action.axis === 'horizontal' ? ' H' : ''}` : ''}`
    case 'drag':
      return `drag${point}→(${String(action.toX ?? '?')},${String(action.toY ?? '?')})`
    case 'type':
      return `type ${JSON.stringify(redact(action.text ?? '').slice(0, 80))}${(action.text ?? '').length > 80 ? '…' : ''}`
    case 'key':
    case 'hotkey':
      return `${action.type} ${redact(action.key ?? '')}`
    case 'wait':
      return `wait ${String(action.waitMs ?? 0)}ms`
    case 'release':
    case 'inspect':
    case 'stop':
    case 'hangup':
      return action.type
  }
}

/**
 * 对一条动作做安全裁决。
 *
 * - 硬红线（block）：Win 键、密钥形状文本（含 key / hotkey）、灾难命令文本——确认也不能放行；
 * - 需确认（confirm）：type / key / hotkey 默认逐批确认（`sensitive:false` 不能绕过）、
 *   系统级热键、模型显式标 sensitive（且 `confirmSensitive` 打开）；
 * - 其余放行（allow），点击类默认放行。
 */
export function classifyAction(action: LiveAction, options: { confirmSensitive: boolean }): ActionVerdict {
  if (CONTROL_ACTION_TYPES.has(action.type)) {
    // 控制/只读动作（释放挂起输入、只读检查、结束会话）始终放行，不受敏感标记影响
    return { verdict: 'allow' }
  }
  if (action.type === 'type') {
    const text = action.text ?? ''
    if (text !== '') {
      if (redact(text) !== text) {
        return { verdict: 'block', reason: '要输入的文本里有密钥形状的字符串（API key、token、私钥、密码这类）；不代用户往外部应用里打凭据' }
      }
      const command = classifyCommand(text)
      if (command.decision === 'deny') {
        return { verdict: 'block', reason: `要输入的文本被策略判成灾难性命令（${command.reason}），拒绝替你敲进别人的输入框` }
      }
    }
  }
  if (action.type === 'key' || action.type === 'hotkey') {
    const keyText = action.key ?? ''
    if (keyText !== '' && redact(keyText) !== keyText) {
      return { verdict: 'block', reason: '按键组合里有密钥形状的字符串（API key、token 这类）；不代用户输入凭据' }
    }
    const parts = splitCombo(keyText)
    if (parts.some((part) => WIN_KEYS.has(part))) {
      return { verdict: 'block', reason: 'Win 键会把桌面整个切走，live-computer 永远拒绝（与 computer-use 同一条红线）' }
    }
    const combo = parts.join('+')
    if (SYSTEM_HOTKEYS.has(combo)) {
      return { verdict: 'confirm', reason: `系统级快捷键 ${combo} 需要你确认` }
    }
  }
  if (action.sensitive === true && options.confirmSensitive) {
    return { verdict: 'confirm', reason: '模型把这一步标成了敏感动作' }
  }
  if (DEFAULT_CONFIRM_ACTION_TYPES.has(action.type)) {
    return {
      verdict: 'confirm',
      reason: `${action.type} 属于输入类动作，默认需要你逐批确认后再执行`,
    }
  }
  return { verdict: 'allow' }
}

/**
 * 前台窗口是否在白名单里。名单为空 = 不限。
 * @param allowlist - 规则片段（进程名或窗口标题片段）
 * @param processName - 前台进程名（例如 `Code.exe`）
 * @param title - 前台窗口标题
 */
export function foregroundAllowed(allowlist: readonly string[], processName: string, title: string): boolean {
  if (allowlist.length === 0) return true
  const haystack = `${processName} ${title}`.toLowerCase()
  return allowlist.some((rule) => {
    const needle = rule.trim().toLowerCase()
    return needle !== '' && haystack.includes(needle)
  })
}

/** 校验并收窄 step 请求里的屏幕矩形。 */
export function parseScreenRect(raw: unknown): LiveScreenRect | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const values = [record['x'], record['y'], record['width'], record['height']]
  if (values.some((value) => typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value as number) > 100_000)) {
    return null
  }
  const width = record['width'] as number
  const height = record['height'] as number
  if (width <= 0 || height <= 0) return null
  return {
    x: Math.round(record['x'] as number),
    y: Math.round(record['y'] as number),
    width: Math.round(width),
    height: Math.round(height),
  }
}

/** 归一化坐标 → 物理屏幕像素（0–1000 → screen 矩形内）。 */
export function normalizedToPhysical(value: number, start: number, size: number): number {
  const ratio = Math.min(1000, Math.max(0, value)) / 1000
  return Math.round(start + ratio * Math.max(0, size - 1))
}

/** 一条动作的归一化坐标 → 物理屏幕坐标（koffi 的 SendInput 用）。 */
export function physicalPoint(x: number, y: number, screen: LiveScreenRect): { x: number; y: number } {
  return {
    x: normalizedToPhysical(x, screen.x, screen.width),
    y: normalizedToPhysical(y, screen.y, screen.height),
  }
}

/** 审计文件路径（`<home>/audit/live-computer.jsonl`；home 来自 ctx.settings.about().home）。 */
export function liveAuditFilePath(home: string): string {
  return `${home.replace(/[\\/]+$/, '')}/audit/live-computer.jsonl`
}
