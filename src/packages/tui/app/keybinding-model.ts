/**
 * 键位注册表与解析（纯函数，不碰 React / ink）。
 *
 * - `KEY_ACTIONS`：所有可配置动作及其默认键位，按上下文分组（global/chat/composer/editor/
 *   list/overlay/picker/approval）。`global` 动作在所有上下文都生效，其余上下文互相隔离。
 * - `parseKeyCombo`：解析 `Ctrl/Alt/Shift/Meta` + 键名，规范化顺序与别名（Esc/Enter/PgUp/
 *   PageUp/↑ 等）；无效返回 null。
 * - `matchKeyCombo`：把 ink 风格按键事件与动作/键位串/解析结果/键位表条目匹配；带上下文时
 *   同时校验上下文（global 通配，特定上下文仅自身）。
 * - `buildKeymap(overrides)`：应用用户覆盖（`string` / `string[]` / `null` 解绑），解析非法
 *   组合并做冲突检测，返回键位表与 warnings。
 * - `keymapConflicts`：同一 combo 在同一有效上下文里命中多个动作即冲突（global 与特定上下文
 *   重叠也算，因为 global 在该上下文同样生效；两个不同特定上下文共用 combo 不算冲突）。
 *
 * @module dsc-tui/app/keybinding-model
 */

/** 键位上下文。 */
export type KeyContext =
  | 'global'
  | 'chat'
  | 'composer'
  | 'editor'
  | 'list'
  | 'overlay'
  | 'picker'
  | 'approval'

export const KEY_CONTEXTS: readonly KeyContext[] = [
  'global',
  'chat',
  'composer',
  'editor',
  'list',
  'overlay',
  'picker',
  'approval',
]

/** 一个可配置动作。 */
export interface KeyBindingAction {
  readonly id: string
  readonly title: string
  readonly context: KeyContext
  readonly defaultKeys: readonly string[]
  readonly description?: string
  readonly group?: string
}

/** 解析后的组合键（键名已规范化为小写/别名，修饰键布尔值。）。 */
export interface ParsedKeyCombo {
  readonly key: string
  readonly ctrl: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly meta: boolean
  /** 规范化展示串，也是冲突比较的键：如 `Ctrl+Shift+Enter`、`?`、`/settings`。 */
  readonly combo: string
}

/** ink 风格按键事件（字段都可选；给 `key` 可直接指定规范化键名）。 */
export interface KeyEventLike {
  readonly input?: string
  readonly key?: string
  readonly ctrl?: boolean
  readonly alt?: boolean
  readonly shift?: boolean
  readonly meta?: boolean
  readonly return?: boolean
  readonly escape?: boolean
  readonly tab?: boolean
  readonly backspace?: boolean
  readonly delete?: boolean
  readonly upArrow?: boolean
  readonly downArrow?: boolean
  readonly leftArrow?: boolean
  readonly rightArrow?: boolean
  readonly pageUp?: boolean
  readonly pageDown?: boolean
  readonly home?: boolean
  readonly end?: boolean
  /** 当前所在上下文（可选；给了才做上下文校验）。 */
  readonly context?: KeyContext
}

/** 带用户覆盖的键位表条目。 */
export interface KeymapEntry {
  readonly action: KeyBindingAction
  /** 生效的组合键（解析后；已去重）。 */
  readonly keys: readonly ParsedKeyCombo[]
  /** 生效组合的规范化展示串。 */
  readonly labels: readonly string[]
  /** 是否由用户覆盖（含显式解绑）。 */
  readonly overridden: boolean
}

export interface KeymapConflict {
  readonly combo: string
  /** 冲突发生的有效上下文（global 与特定上下文重叠时记特定上下文）。 */
  readonly context: KeyContext
  readonly actionIds: readonly string[]
  readonly message: string
}

export interface KeymapWarning {
  readonly code: 'unknown-action' | 'invalid-combo' | 'conflict'
  readonly message: string
  readonly actionId?: string
  readonly actionIds?: readonly string[]
  readonly combo?: string
  readonly context?: KeyContext
}

export interface Keymap {
  readonly entries: readonly KeymapEntry[]
  readonly warnings: readonly KeymapWarning[]
  readonly conflicts: readonly KeymapConflict[]
  readonly byId: Readonly<Record<string, KeymapEntry>>
}

/** 用户覆盖表：动作 id → 单键位串 / 键位串数组 / null 或 [] 解绑。 */
export type KeybindingOverrides = Readonly<
  Record<string, readonly string[] | string | null | undefined>
>

export type KeyBindingLike = string | ParsedKeyCombo | KeyBindingAction | KeymapEntry

const MODIFIER_ALIASES: Readonly<Record<string, 'ctrl' | 'alt' | 'shift' | 'meta'>> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  ctl: 'ctrl',
  alt: 'alt',
  option: 'alt',
  opt: 'alt',
  shift: 'shift',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
  super: 'meta',
  win: 'meta',
  windows: 'meta',
}

const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: 'escape',
  escape: 'escape',
  return: 'enter',
  enter: 'enter',
  cr: 'enter',
  lf: 'enter',
  del: 'delete',
  delete: 'delete',
  ins: 'insert',
  insert: 'insert',
  bs: 'backspace',
  backspace: 'backspace',
  tab: 'tab',
  space: 'space',
  spacebar: 'space',
  ' ': 'space',
  空格: 'space',
  pgup: 'pageup',
  pageup: 'pageup',
  'page-up': 'pageup',
  page_up: 'pageup',
  pgdn: 'pagedown',
  pgdown: 'pagedown',
  pagedown: 'pagedown',
  'page-down': 'pagedown',
  page_down: 'pagedown',
  up: 'up',
  arrowup: 'up',
  uparrow: 'up',
  '↑': 'up',
  down: 'down',
  arrowdown: 'down',
  downarrow: 'down',
  '↓': 'down',
  left: 'left',
  arrowleft: 'left',
  leftarrow: 'left',
  '←': 'left',
  right: 'right',
  arrowright: 'right',
  rightarrow: 'right',
  '→': 'right',
  home: 'home',
  end: 'end',
  plus: '+',
}

const KEY_LABELS: Readonly<Record<string, string>> = {
  enter: 'Enter',
  escape: 'Esc',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  space: '空格',
  pageup: 'PgUp',
  pagedown: 'PgDn',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  home: 'Home',
  end: 'End',
}

/**
 * 键名规范化：小写、展开别名（Esc/Enter/PgUp/方向箭头等）。
 * 支持单字符、F1–F12、`/command` 与自定义多字符 token；无法识别返回 ''。
 */
function canonicalKey(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const lowered = trimmed.toLowerCase()
  const alias = KEY_ALIASES[lowered]
  if (alias !== undefined) return alias
  if (/^f([1-9]|1[0-2])$/.test(lowered)) return lowered
  if (trimmed.length === 1) return lowered
  if (lowered.startsWith('/')) return lowered
  if (/^[a-z0-9_.-]+$/.test(lowered)) return lowered
  return ''
}

/** 键名的界面显示名（Enter/Esc/PgUp/↑/空格 等）。 */
export function keyLabel(key: string): string {
  const canonical = canonicalKey(key) || key.trim().toLowerCase()
  const label = KEY_LABELS[canonical]
  if (label !== undefined) return label
  if (/^f([1-9]|1[0-2])$/.test(canonical)) return canonical.toUpperCase()
  if (canonical.length === 1) return canonical.toUpperCase()
  return canonical
}

function comboDisplay(parts: {
  key: string
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
}): string {
  const chunks: string[] = []
  if (parts.ctrl) chunks.push('Ctrl')
  if (parts.alt) chunks.push('Alt')
  if (parts.shift) chunks.push('Shift')
  if (parts.meta) chunks.push('Meta')
  chunks.push(keyLabel(parts.key))
  return chunks.join('+')
}

/**
 * 解析组合键串：支持 `Ctrl/Alt/Shift/Meta`（及 Control/Option/Cmd 等别名）+ 键名，
 * 规范化为固定修饰键顺序 `Ctrl+Alt+Shift+Meta+Key`。无效（空、只有修饰键、多个键、
 * 未知键名）返回 null。
 */
export function parseKeyCombo(combo: string): ParsedKeyCombo | null {
  if (typeof combo !== 'string') return null
  const raw = combo.trim()
  if (raw === '') return null
  let parts: string[]
  if (raw === '+') parts = ['+']
  else if (raw.endsWith('++')) parts = [...raw.slice(0, -2).split('+'), '+']
  else parts = raw.split('+')

  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  let keyRaw: string | null = null
  for (const part of parts) {
    const token = part.trim()
    if (token === '') return null
    const modifier = MODIFIER_ALIASES[token.toLowerCase()]
    if (modifier !== undefined) {
      if (modifier === 'ctrl') ctrl = true
      else if (modifier === 'alt') alt = true
      else if (modifier === 'shift') shift = true
      else meta = true
      continue
    }
    if (keyRaw !== null) return null
    keyRaw = token
  }
  if (keyRaw === null) return null
  const key = canonicalKey(keyRaw)
  if (key === '') return null
  return {
    key,
    ctrl,
    alt,
    shift,
    meta,
    combo: comboDisplay({ key, ctrl, alt, shift, meta }),
  }
}

function formatOneBinding(combo: string): string {
  const parsed = parseKeyCombo(combo)
  return parsed !== null ? parsed.combo : combo.trim()
}

/**
 * 把组合键格式化成展示名；数组用 ` / ` 连接（如 `Shift+Enter / Ctrl+J`）。
 * 无法解析的串原样（trim 后）返回，不抛错。
 */
export function formatKeyBinding(
  binding: string | ParsedKeyCombo | readonly (string | ParsedKeyCombo)[],
): string {
  if (typeof binding === 'string') return formatOneBinding(binding)
  if (Array.isArray(binding)) {
    return (binding as readonly (string | ParsedKeyCombo)[])
      .map((item) => (typeof item === 'string' ? formatOneBinding(item) : item.combo))
      .join(' / ')
  }
  return (binding as ParsedKeyCombo).combo
}

function isLetterKey(key: string): boolean {
  return key.length === 1 && /[a-z]/i.test(key)
}

function isPrintableSymbolKey(key: string): boolean {
  return key.length === 1 && !isLetterKey(key)
}

function combosMatch(binding: ParsedKeyCombo, event: ParsedKeyCombo): boolean {
  if (binding.key !== event.key) return false
  if (binding.ctrl !== event.ctrl) return false
  if (binding.alt !== event.alt) return false
  if (binding.meta !== event.meta) return false
  if (binding.shift === event.shift) return true
  // 非字母单字符（? [ ] / 等）的输入字符本身已区分大小写/Shift，忽略 shift 位
  return !binding.shift && isPrintableSymbolKey(binding.key)
}

function normalizeEvent(event: KeyEventLike): ParsedKeyCombo | null {
  const input = typeof event.input === 'string' ? event.input : ''
  let key = ''
  let uppercaseLetter = false
  if (typeof event.key === 'string' && event.key.trim() !== '') {
    key = canonicalKey(event.key)
  } else if (event.return === true) key = 'enter'
  else if (event.escape === true) key = 'escape'
  else if (event.tab === true) key = 'tab'
  else if (event.backspace === true) key = 'backspace'
  else if (event.delete === true) key = 'delete'
  else if (event.upArrow === true) key = 'up'
  else if (event.downArrow === true) key = 'down'
  else if (event.leftArrow === true) key = 'left'
  else if (event.rightArrow === true) key = 'right'
  else if (event.pageUp === true) key = 'pageup'
  else if (event.pageDown === true) key = 'pagedown'
  else if (event.home === true) key = 'home'
  else if (event.end === true) key = 'end'
  else if (input === '\r' || input === '\n') key = 'enter'
  else if (input === '\t') key = 'tab'
  else if (input === '\x1b') key = 'escape'
  else if (input === '\x7f' || input === '\b') key = 'backspace'
  else if (input === ' ') key = 'space'
  else if (input !== '') {
    if (input.startsWith('/') && input.length > 1) key = input.toLowerCase()
    else {
      key = canonicalKey(input)
      uppercaseLetter = input.length === 1 && /[A-Z]/.test(input)
    }
  }
  if (key === '') return null
  const ctrl = event.ctrl === true
  const alt = event.alt === true
  const meta = event.meta === true
  const shift = event.shift === true || uppercaseLetter
  return { key, ctrl, alt, shift, meta, combo: comboDisplay({ key, ctrl, alt, shift, meta }) }
}

function contextMatches(actionContext: KeyContext, resolved: KeyContext | undefined): boolean {
  if (resolved === undefined) return true
  return actionContext === resolved || actionContext === 'global'
}

function isParsedComboLike(value: object): value is ParsedKeyCombo {
  const record = value as Partial<Record<string, unknown>>
  return (
    typeof record.key === 'string' &&
    typeof record.combo === 'string' &&
    record.defaultKeys === undefined &&
    record.keys === undefined
  )
}

function isKeymapEntryLike(value: object): value is KeymapEntry {
  const record = value as Partial<Record<string, unknown>>
  return typeof record.action === 'object' && record.action !== null && Array.isArray(record.keys)
}

/**
 * 事件是否命中绑定。
 *
 * `binding` 支持单键位串、`parseKeyCombo` 结果、`KeyBindingAction`（用 defaultKeys）与
 * `KeymapEntry`（用生效覆盖后的 keys）。上下文取第三参或 `event.context`：给了就要求
 * action.context 等于它或是 `global`；不给则不校验上下文（只比按键）。
 */
export function matchKeyCombo(
  event: KeyEventLike,
  binding: KeyBindingLike,
  context?: KeyContext,
): boolean {
  const parsedEvent = normalizeEvent(event)
  if (parsedEvent === null) return false
  const resolvedContext = context ?? event.context
  if (typeof binding === 'string') {
    const parsed = parseKeyCombo(binding)
    return parsed !== null && combosMatch(parsed, parsedEvent)
  }
  if (typeof binding !== 'object' || binding === null) return false
  if (isKeymapEntryLike(binding)) {
    if (!contextMatches(binding.action.context, resolvedContext)) return false
    return binding.keys.some((key) => combosMatch(key, parsedEvent))
  }
  if (isParsedComboLike(binding)) return combosMatch(binding, parsedEvent)
  const action = binding as KeyBindingAction
  if (!contextMatches(action.context, resolvedContext)) return false
  return action.defaultKeys.some((key) => {
    const parsed = parseKeyCombo(key)
    return parsed !== null && combosMatch(parsed, parsedEvent)
  })
}

/** 键位注册表：覆盖现有 TUI 快捷键、输入框编辑键、斜杠命令与外部编辑器入口。 */
export const KEY_ACTIONS: readonly KeyBindingAction[] = [
  // ── 全局 ──
  {
    id: 'global.interrupt',
    title: '中断当前回合 / 退出',
    context: 'global',
    defaultKeys: ['Ctrl+C'],
    description: '运行中打断回合；空闲时退出（由界面决定是否二次确认）',
    group: '全局',
  },
  {
    id: 'global.transcript',
    title: '打开/关闭回看全文',
    context: 'global',
    defaultKeys: ['Ctrl+O'],
    group: '全局',
  },
  {
    id: 'global.toggleThinking',
    title: '展开/折叠思考块',
    context: 'global',
    defaultKeys: ['Ctrl+T'],
    group: '全局',
  },
  {
    id: 'composer.command.settings',
    title: '打开设置',
    context: 'composer',
    defaultKeys: ['/settings'],
    description: '输入并发送 /settings 命令',
    group: '命令',
  },
  {
    id: 'composer.command.theme',
    title: '切换主题',
    context: 'composer',
    defaultKeys: ['/theme'],
    description: '输入并发送 /theme 命令',
    group: '命令',
  },
  {
    id: 'composer.command.keymap',
    title: '查看/修改键位',
    context: 'composer',
    defaultKeys: ['/keymap'],
    description: '输入并发送 /keymap 命令',
    group: '命令',
  },
  {
    id: 'composer.command.statusline',
    title: '配置状态栏',
    context: 'composer',
    defaultKeys: ['/statusline'],
    description: '输入并发送 /statusline 命令',
    group: '命令',
  },
  {
    id: 'composer.command.model',
    title: '切换模型',
    context: 'composer',
    defaultKeys: ['/model'],
    group: '命令',
  },

  // ── chat ──
  {
    id: 'chat.help',
    title: '快捷键帮助',
    context: 'chat',
    defaultKeys: ['?'],
    group: '会话',
  },
  {
    id: 'chat.scrollUp',
    title: '向上滚动一行',
    context: 'chat',
    defaultKeys: ['Up', 'k'],
    group: '会话',
  },
  {
    id: 'chat.scrollDown',
    title: '向下滚动一行',
    context: 'chat',
    defaultKeys: ['Down', 'j'],
    group: '会话',
  },
  {
    id: 'chat.pageUp',
    title: '向上翻页',
    context: 'chat',
    defaultKeys: ['PgUp'],
    group: '会话',
  },
  {
    id: 'chat.pageDown',
    title: '向下翻页',
    context: 'chat',
    defaultKeys: ['PgDn'],
    group: '会话',
  },
  {
    id: 'chat.scrollTop',
    title: '跳到会话顶部',
    context: 'chat',
    defaultKeys: ['Ctrl+Home'],
    group: '会话',
  },
  {
    id: 'chat.scrollBottom',
    title: '回到会话底部',
    context: 'chat',
    defaultKeys: ['Ctrl+End'],
    group: '会话',
  },
  {
    id: 'chat.prevTurn',
    title: '跳到上一轮',
    context: 'chat',
    defaultKeys: ['['],
    group: '会话',
  },
  {
    id: 'chat.nextTurn',
    title: '跳到下一轮',
    context: 'chat',
    defaultKeys: [']'],
    group: '会话',
  },
  {
    id: 'chat.search',
    title: '搜索会话内容',
    context: 'chat',
    defaultKeys: ['Ctrl+F'],
    group: '会话',
  },
  {
    id: 'chat.escape',
    title: '取消 / 回到底部',
    context: 'chat',
    defaultKeys: ['Esc'],
    group: '会话',
  },
  {
    id: 'chat.toggleDetail',
    title: '展开/折叠计划或差异',
    context: 'chat',
    defaultKeys: ['v'],
    group: '会话',
  },
  {
    id: 'chat.copyMode',
    title: '进入 Vim 复制模式',
    context: 'chat',
    defaultKeys: ['Alt+V'],
    description: 'h/j/k/l 移动、w/b 词、v 整行、y 复制、Esc 退出',
    group: '会话',
  },
  {
    id: 'chat.toggleBookmark',
    title: '在当前阅读位置加/删书签',
    context: 'chat',
    defaultKeys: ['Alt+B'],
    group: '会话',
  },
  {
    id: 'chat.prevBookmark',
    title: '跳到上一个书签',
    context: 'chat',
    defaultKeys: ['Alt+P'],
    group: '会话',
  },
  {
    id: 'chat.nextBookmark',
    title: '跳到下一个书签',
    context: 'chat',
    defaultKeys: ['Alt+N'],
    group: '会话',
  },
  {
    id: 'chat.selectLeft',
    title: '选区向左扩展',
    context: 'chat',
    defaultKeys: ['Shift+Left'],
    group: '选区',
  },
  {
    id: 'chat.selectRight',
    title: '选区向右扩展',
    context: 'chat',
    defaultKeys: ['Shift+Right'],
    group: '选区',
  },
  {
    id: 'chat.selectUp',
    title: '选区向上扩展',
    context: 'chat',
    defaultKeys: ['Shift+Up'],
    group: '选区',
  },
  {
    id: 'chat.selectDown',
    title: '选区向下扩展',
    context: 'chat',
    defaultKeys: ['Shift+Down'],
    group: '选区',
  },
  {
    id: 'chat.selectLineStart',
    title: '选区扩展到行首',
    context: 'chat',
    defaultKeys: ['Shift+Home'],
    group: '选区',
  },
  {
    id: 'chat.selectLineEnd',
    title: '选区扩展到行尾',
    context: 'chat',
    defaultKeys: ['Shift+End'],
    group: '选区',
  },
  {
    id: 'background.stop',
    title: '停止第一个后台作业/终端',
    context: 'chat',
    defaultKeys: ['Alt+K'],
    group: '后台',
  },
  {
    id: 'queue.edit',
    title: '编辑第一条排队消息',
    context: 'chat',
    defaultKeys: ['Alt+E'],
    group: '队列',
  },
  {
    id: 'queue.remove',
    title: '撤回第一条排队消息',
    context: 'chat',
    defaultKeys: ['Alt+X'],
    group: '队列',
  },
  {
    id: 'queue.steer',
    title: '把第一条排队消息插话',
    context: 'chat',
    defaultKeys: ['Alt+S'],
    group: '队列',
  },

  // ── composer ──
  {
    id: 'composer.submit',
    title: '发送消息',
    context: 'composer',
    defaultKeys: ['Enter'],
    group: '输入',
  },
  {
    id: 'composer.newline',
    title: '输入换行',
    context: 'composer',
    defaultKeys: ['Shift+Enter', 'Ctrl+J'],
    group: '输入',
  },
  {
    id: 'composer.cancel',
    title: '关闭补全/历史搜索',
    context: 'composer',
    defaultKeys: ['Esc'],
    group: '输入',
  },
  {
    id: 'composer.complete',
    title: '补全候选项',
    context: 'composer',
    defaultKeys: ['Tab'],
    group: '输入',
  },
  {
    id: 'composer.paste',
    title: '粘贴剪贴板/图片',
    context: 'composer',
    defaultKeys: ['Ctrl+V'],
    group: '输入',
  },
  {
    id: 'composer.externalEditor',
    title: '用外部编辑器编辑',
    context: 'composer',
    defaultKeys: ['Ctrl+G'],
    description: '以 $VISUAL/$EDITOR 打开临时文件，写回后替换草稿',
    group: '输入',
  },
  {
    id: 'composer.toggleVim',
    title: '切换 Vim 模式',
    context: 'composer',
    defaultKeys: ['Alt+M'],
    group: '输入',
  },
  {
    id: 'composer.historySearch',
    title: '反向搜索历史',
    context: 'composer',
    defaultKeys: ['Ctrl+R'],
    group: '输入',
  },
  {
    id: 'composer.historyPrev',
    title: '上一条历史',
    context: 'composer',
    defaultKeys: ['Up'],
    group: '输入',
  },
  {
    id: 'composer.historyNext',
    title: '下一条历史',
    context: 'composer',
    defaultKeys: ['Down'],
    group: '输入',
  },
  {
    id: 'composer.moveLeft',
    title: '光标左移',
    context: 'composer',
    defaultKeys: ['Left'],
    group: '编辑',
  },
  {
    id: 'composer.moveRight',
    title: '光标右移',
    context: 'composer',
    defaultKeys: ['Right'],
    group: '编辑',
  },
  {
    id: 'composer.moveWordLeft',
    title: '光标左移一个词',
    context: 'composer',
    defaultKeys: ['Ctrl+Left', 'Alt+Left'],
    group: '编辑',
  },
  {
    id: 'composer.moveWordRight',
    title: '光标右移一个词',
    context: 'composer',
    defaultKeys: ['Ctrl+Right', 'Alt+Right'],
    group: '编辑',
  },
  {
    id: 'composer.lineStart',
    title: '移到行首',
    context: 'composer',
    defaultKeys: ['Home', 'Ctrl+A'],
    group: '编辑',
  },
  {
    id: 'composer.lineEnd',
    title: '移到行尾',
    context: 'composer',
    defaultKeys: ['End', 'Ctrl+E'],
    group: '编辑',
  },
  {
    id: 'composer.deleteBackward',
    title: '删除前一个字素',
    context: 'composer',
    defaultKeys: ['Backspace'],
    group: '编辑',
  },
  {
    id: 'composer.deleteForward',
    title: '删除后一个字素',
    context: 'composer',
    defaultKeys: ['Delete'],
    group: '编辑',
  },
  {
    id: 'composer.killToLineStart',
    title: '删除到行首',
    context: 'composer',
    defaultKeys: ['Ctrl+U'],
    group: '编辑',
  },
  {
    id: 'composer.killToLineEnd',
    title: '删除到行尾',
    context: 'composer',
    defaultKeys: ['Ctrl+K'],
    group: '编辑',
  },
  {
    id: 'composer.killWordBack',
    title: '删除前一个词',
    context: 'composer',
    defaultKeys: ['Ctrl+W'],
    group: '编辑',
  },
  {
    id: 'composer.undo',
    title: '撤销',
    context: 'composer',
    defaultKeys: ['Ctrl+Z'],
    group: '编辑',
  },
  {
    id: 'composer.redo',
    title: '重做',
    context: 'composer',
    defaultKeys: ['Ctrl+Shift+Z'],
    group: '编辑',
  },
  {
    id: 'composer.yank',
    title: '粘贴最近一次 kill（yank）',
    context: 'composer',
    defaultKeys: ['Ctrl+Y'],
    group: '编辑',
  },

  // ── 其余斜杠命令 ──
  {
    id: 'composer.command.agents',
    title: '查看子代理',
    context: 'composer',
    defaultKeys: ['/agents'],
    group: '命令',
  },
  {
    id: 'composer.command.copy',
    title: '复制最后回复',
    context: 'composer',
    defaultKeys: ['/copy'],
    group: '命令',
  },
  {
    id: 'composer.command.help',
    title: '帮助',
    context: 'composer',
    defaultKeys: ['/help'],
    group: '命令',
  },
  {
    id: 'composer.command.exit',
    title: '退出',
    context: 'composer',
    defaultKeys: ['/exit'],
    group: '命令',
  },

  // ── 内嵌编辑面 ──
  {
    id: 'editor.save',
    title: '保存并关闭',
    context: 'editor',
    defaultKeys: ['Ctrl+S'],
    group: '编辑面',
  },
  {
    id: 'editor.cancel',
    title: '取消编辑',
    context: 'editor',
    defaultKeys: ['Esc'],
    group: '编辑面',
  },
  {
    id: 'editor.newline',
    title: '换行',
    context: 'editor',
    defaultKeys: ['Enter'],
    group: '编辑面',
  },

  // ── list ──
  {
    id: 'list.up',
    title: '上一项',
    context: 'list',
    defaultKeys: ['Up', 'k'],
    group: '列表',
  },
  {
    id: 'list.down',
    title: '下一项',
    context: 'list',
    defaultKeys: ['Down', 'j'],
    group: '列表',
  },
  {
    id: 'list.pageUp',
    title: '上一页',
    context: 'list',
    defaultKeys: ['PgUp'],
    group: '列表',
  },
  {
    id: 'list.pageDown',
    title: '下一页',
    context: 'list',
    defaultKeys: ['PgDn'],
    group: '列表',
  },
  {
    id: 'list.home',
    title: '第一项',
    context: 'list',
    defaultKeys: ['Home'],
    group: '列表',
  },
  {
    id: 'list.end',
    title: '最后一项',
    context: 'list',
    defaultKeys: ['End'],
    group: '列表',
  },
  {
    id: 'list.select',
    title: '确认选择',
    context: 'list',
    defaultKeys: ['Enter'],
    group: '列表',
  },
  {
    id: 'list.toggle',
    title: '切换多选',
    context: 'list',
    defaultKeys: ['Space'],
    group: '列表',
  },
  {
    id: 'list.filter',
    title: '筛选列表',
    context: 'list',
    defaultKeys: ['/'],
    group: '列表',
  },
  {
    id: 'list.close',
    title: '关闭列表',
    context: 'list',
    defaultKeys: ['Esc', 'q'],
    group: '列表',
  },

  // ── overlay ──
  {
    id: 'overlay.close',
    title: '关闭浮层',
    context: 'overlay',
    defaultKeys: ['q', 'Esc'],
    group: '浮层',
  },
  {
    id: 'overlay.scrollUp',
    title: '向上滚动一行',
    context: 'overlay',
    defaultKeys: ['Up', 'k'],
    group: '浮层',
  },
  {
    id: 'overlay.scrollDown',
    title: '向下滚动一行',
    context: 'overlay',
    defaultKeys: ['Down', 'j'],
    group: '浮层',
  },
  {
    id: 'overlay.pageUp',
    title: '向上翻页',
    context: 'overlay',
    defaultKeys: ['PgUp'],
    group: '浮层',
  },
  {
    id: 'overlay.pageDown',
    title: '向下翻页',
    context: 'overlay',
    defaultKeys: ['PgDn'],
    group: '浮层',
  },
  {
    id: 'overlay.prevTurn',
    title: '上一轮',
    context: 'overlay',
    defaultKeys: ['['],
    group: '浮层',
  },
  {
    id: 'overlay.nextTurn',
    title: '下一轮',
    context: 'overlay',
    defaultKeys: [']'],
    group: '浮层',
  },
  {
    id: 'overlay.scrollTop',
    title: '到顶部',
    context: 'overlay',
    defaultKeys: ['Ctrl+Home'],
    group: '浮层',
  },
  {
    id: 'overlay.scrollBottom',
    title: '到底部',
    context: 'overlay',
    defaultKeys: ['Ctrl+End'],
    group: '浮层',
  },
  {
    id: 'overlay.search',
    title: '搜索浮层内容',
    context: 'overlay',
    defaultKeys: ['Ctrl+F'],
    group: '浮层',
  },
  {
    id: 'overlay.help',
    title: '快捷键帮助',
    context: 'overlay',
    defaultKeys: ['?'],
    group: '浮层',
  },

  // ── picker ──
  {
    id: 'picker.up',
    title: '上一项',
    context: 'picker',
    defaultKeys: ['Up', 'k'],
    group: '选择器',
  },
  {
    id: 'picker.down',
    title: '下一项',
    context: 'picker',
    defaultKeys: ['Down', 'j'],
    group: '选择器',
  },
  {
    id: 'picker.pageUp',
    title: '上一页',
    context: 'picker',
    defaultKeys: ['PgUp'],
    group: '选择器',
  },
  {
    id: 'picker.pageDown',
    title: '下一页',
    context: 'picker',
    defaultKeys: ['PgDn'],
    group: '选择器',
  },
  {
    id: 'picker.home',
    title: '第一项',
    context: 'picker',
    defaultKeys: ['Home'],
    group: '选择器',
  },
  {
    id: 'picker.end',
    title: '最后一项',
    context: 'picker',
    defaultKeys: ['End'],
    group: '选择器',
  },
  {
    id: 'picker.select',
    title: '确认选择',
    context: 'picker',
    defaultKeys: ['Enter'],
    group: '选择器',
  },
  {
    id: 'picker.close',
    title: '关闭选择器',
    context: 'picker',
    defaultKeys: ['Esc', 'q'],
    group: '选择器',
  },
  {
    id: 'picker.nextTab',
    title: '下一个标签页',
    context: 'picker',
    defaultKeys: ['Tab'],
    group: '选择器',
  },
  {
    id: 'picker.prevTab',
    title: '上一个标签页',
    context: 'picker',
    defaultKeys: ['Shift+Tab'],
    group: '选择器',
  },

  // ── approval ──
  {
    id: 'approval.approve',
    title: '允许一次',
    context: 'approval',
    defaultKeys: ['y'],
    group: '审批',
  },
  {
    id: 'approval.allowSession',
    title: '本会话允许',
    context: 'approval',
    defaultKeys: ['a'],
    group: '审批',
  },
  {
    id: 'approval.allowAlways',
    title: '永久允许',
    context: 'approval',
    defaultKeys: ['p'],
    group: '审批',
  },
  {
    id: 'approval.reject',
    title: '拒绝',
    context: 'approval',
    defaultKeys: ['n', 'Esc'],
    group: '审批',
  },
  {
    id: 'approval.toggleDiff',
    title: '展开/收起差异',
    context: 'approval',
    defaultKeys: ['v'],
    group: '审批',
  },
]

function normalizeOverride(value: readonly string[] | string | null | undefined): readonly string[] {
  if (value === null || value === undefined) return []
  if (typeof value === 'string') return [value]
  return value
}

/**
 * 冲突检测：同一 combo 在某个有效上下文里命中 ≥2 个不同动作即冲突。
 *
 * 规则：
 * - 两个相同 `context` 的动作共用 combo → 冲突（context 即该上下文）；
 * - 一个 `global` + 一个特定上下文动作共用 combo → 在该特定上下文冲突；
 * - 两个 `global` 动作共用 combo → 只报一条 context=`global` 的冲突；
 * - 两个不同特定上下文（如 chat 与 composer）共用 combo → 不冲突。
 */
export function keymapConflicts(
  source: readonly KeymapEntry[] | readonly KeyBindingAction[] | Keymap,
): KeymapConflict[] {
  let entries: readonly KeymapEntry[]
  if (Array.isArray(source)) {
    const list = source as readonly (KeymapEntry | KeyBindingAction)[]
    const first = list[0]
    if (first !== undefined && 'defaultKeys' in first) {
      entries = (list as readonly KeyBindingAction[]).map((action) => {
        const keys = action.defaultKeys
          .map((raw) => parseKeyCombo(raw))
          .filter((parsed): parsed is ParsedKeyCombo => parsed !== null)
        return { action, keys, labels: keys.map((key) => key.combo), overridden: false }
      })
    } else {
      entries = list as readonly KeymapEntry[]
    }
  } else {
    entries = (source as Keymap).entries
  }
  const groups = new Map<string, KeymapEntry[]>()
  const order: string[] = []
  for (const entry of entries) {
    for (const key of entry.keys) {
      let group = groups.get(key.combo)
      if (group === undefined) {
        group = []
        groups.set(key.combo, group)
        order.push(key.combo)
      }
      group.push(entry)
    }
  }
  const conflicts: KeymapConflict[] = []
  for (const combo of order) {
    const group = groups.get(combo)!
    for (const context of KEY_CONTEXTS) {
      const active = group.filter(
        (entry) => entry.action.context === context || entry.action.context === 'global',
      )
      if (active.length < 2) continue
      // 特定上下文里只有多个 global 互相冲突时，留给 global 那一轮报告，不重复
      if (context !== 'global' && !active.some((entry) => entry.action.context === context)) continue
      const seen = new Set<string>()
      const actionIds: string[] = []
      for (const entry of active) {
        if (seen.has(entry.action.id)) continue
        seen.add(entry.action.id)
        actionIds.push(entry.action.id)
      }
      if (actionIds.length < 2) continue
      const label = context === 'global' ? '全局' : context
      conflicts.push({
        combo,
        context,
        actionIds,
        message: `键位 ${combo} 在 ${label} 上下文冲突：${actionIds.join('、')}`,
      })
    }
  }
  return conflicts
}

/**
 * 构建键位表：应用用户覆盖、解析键位、检测冲突并汇总 warnings。
 *
 * 覆盖语义：
 * - `overrides[id] = 'Ctrl+Enter'` 或 `['Ctrl+Enter']`：完全替换默认键位；
 * - `null` 或 `[]`：解绑（该动作无键位）；
 * - 未出现的 id：用默认键位；
 * - 未知 id：warning `unknown-action`（忽略）；
 * - 无法解析的键位串：warning `invalid-combo`（跳过该项）；
 * - 冲突：`conflicts` 与 warnings（`code: 'conflict'`）各一份。
 */
export function buildKeymap(overrides: KeybindingOverrides = {}): Keymap {
  const warnings: KeymapWarning[] = []
  const knownIds = new Set(KEY_ACTIONS.map((action) => action.id))
  for (const id of Object.keys(overrides)) {
    if (!knownIds.has(id)) {
      warnings.push({
        code: 'unknown-action',
        actionId: id,
        message: `未知动作「${id}」的键位覆盖已忽略`,
      })
    }
  }
  const entries: KeymapEntry[] = []
  for (const action of KEY_ACTIONS) {
    const hasOverride =
      Object.prototype.hasOwnProperty.call(overrides, action.id) && overrides[action.id] !== undefined
    const rawKeys = hasOverride ? normalizeOverride(overrides[action.id]) : action.defaultKeys
    const keys: ParsedKeyCombo[] = []
    const seen = new Set<string>()
    for (const raw of rawKeys) {
      if (typeof raw !== 'string') {
        warnings.push({
          code: 'invalid-combo',
          actionId: action.id,
          context: action.context,
          message: `动作「${action.id}」的键位不是字符串，已忽略`,
        })
        continue
      }
      const parsed = parseKeyCombo(raw)
      if (parsed === null) {
        warnings.push({
          code: 'invalid-combo',
          actionId: action.id,
          combo: raw,
          context: action.context,
          message: `动作「${action.id}」的键位「${raw}」无法解析，已忽略`,
        })
        continue
      }
      if (seen.has(parsed.combo)) continue
      seen.add(parsed.combo)
      keys.push(parsed)
    }
    entries.push({
      action,
      keys,
      labels: keys.map((key) => key.combo),
      overridden: hasOverride,
    })
  }
  const conflicts = keymapConflicts(entries)
  for (const conflict of conflicts) {
    warnings.push({
      code: 'conflict',
      actionId: conflict.actionIds[0],
      actionIds: conflict.actionIds,
      combo: conflict.combo,
      context: conflict.context,
      message: conflict.message,
    })
  }
  const byId: Record<string, KeymapEntry> = {}
  for (const entry of entries) byId[entry.action.id] = entry
  return { entries, warnings, conflicts, byId }
}
