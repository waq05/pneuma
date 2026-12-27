/**
 * 动态页脚提示（纯模块，参考 Codex `footer.rs` / `passive_hints.rs` 的优先级模型）。
 *
 * Composer 底行不再写死一句 HINT：按当前上下文（模式 / 运行中 / 队列 / 换行 / Vim / 外部
 * 编辑器 / 计划目标 / 上下文占比 / 告警通知 / 后台任务 / 打断键）收集候选提示，按优先级
 * 排序后铺满可用宽度——最多两行；放不下的低优先级提示按项丢弃（整项弃，不截断半句），
 * 禁用的 id 直接过滤。宽度一律按 `displayWidth`（CJK 双宽）计算。
 *
 * 优先级：告警（error / warning / notification） > 审批/计划/搜索/浮层 > 队列/换行/打断
 * > Vim/外部编辑器 > 后台任务 > 常规（上下文占比）。提示文案里的键名从 `keymap` 取：
 * 可传 `buildKeymap()` 结果，也可传简单的 `{ 动作 id 或别名: 标签 }` 映射，缺失时回落内置默认。
 *
 * @module dsc-tui/app/footer-hints
 */
import { sanitizeTerminalText } from './capabilities.js'
import { displayWidth } from './display-width.js'
import type { Keymap } from './keybinding-model.js'

/** 页脚提示所处上下文/模式。 */
export type FooterHintMode = 'normal' | 'search' | 'overlay' | 'approval' | 'plan' | 'composer'

/** 提示所属优先级组（便于排序与测试断言）。 */
export type FooterHintGroup = 'alert' | 'attention' | 'input' | 'editor' | 'background' | 'normal'

/** 一条候选/生效的提示。 */
export interface FooterHintItem {
  readonly id: string
  readonly group: FooterHintGroup
  readonly priority: number
  readonly text: string
  readonly width: number
}

/** 简单标签映射：动作 id 或别名 → 单个标签 / 标签数组（空或 null 视为未覆盖）。 */
export type FooterHintLabelMap = Readonly<
  Record<string, string | readonly string[] | null | undefined>
>

/** 键位来源：`buildKeymap()` 结果或简单标签映射。 */
export type FooterHintKeymap = Keymap | FooterHintLabelMap

/** 构建页脚的上下文。 */
export interface FooterHintContext {
  /** 当前界面模式；省略按 `normal`。 */
  readonly mode?: FooterHintMode
  /** 回合跑动中（显示打断键提示）。 */
  readonly isRunning?: boolean
  /** 待投递队列条数（>0 显示排队提示）。 */
  readonly queueCount?: number
  /** 是否显示换行提示；字符串直接作为提示文案。 */
  readonly newlineHint?: boolean | string
  /** 外部编辑器可用（$VISUAL/$EDITOR）。 */
  readonly externalEditorAvailable?: boolean
  /** Vim 模式名（如 INSERT / NORMAL）。 */
  readonly vimMode?: string | null
  /** 计划模式或计划摘要。 */
  readonly plan?: boolean | string
  /** 计划目标文案。 */
  readonly goal?: string
  /** 上下文占用百分比（0–100）。 */
  readonly contextPercent?: number
  /** 告警文案。 */
  readonly warning?: string
  /** 错误文案。 */
  readonly error?: string
  /** 临时通知文案。 */
  readonly notification?: string
  /** 后台任务数（数字或列表；列表取长度）。 */
  readonly backgroundWorks?: number | readonly unknown[]
  /** 打断提示：false 关闭；字符串自定义文案；true/undefined 用默认键名。 */
  readonly interruptHint?: string | boolean
  /** 键位标签来源。 */
  readonly keymap?: FooterHintKeymap
  /** 显式禁用的提示 id。 */
  readonly disabled?: readonly string[]
  /** 终端宽度（`buildFooterHints` 第二参优先）。 */
  readonly width?: number
}

/** `buildFooterHints` 结果。 */
export interface FooterHintsResult {
  /** 最多两行提示（无候选或全放不下时为空数组）。 */
  lines: string[]
  /** 实际留下的提示（按铺设顺序）。 */
  items: FooterHintItem[]
  /** 放不下或超宽而被丢弃的提示 id。 */
  dropped: string[]
}

/** 提示间分隔符（与状态栏一致的间隔号 + 空格）。 */
export const FOOTER_HINT_SEPARATOR = ' · '
/** 页脚最多行数。 */
export const FOOTER_HINT_MAX_LINES = 2
/** 未给宽度时的默认终端列数。 */
export const FOOTER_HINT_DEFAULT_WIDTH = 80

/** 优先级常量（值越大越先保留）。 */
export const FOOTER_HINT_PRIORITY = {
  error: 100,
  warning: 90,
  notification: 85,
  approval: 80,
  plan: 70,
  goal: 68,
  search: 60,
  overlay: 58,
  queue: 50,
  newline: 45,
  interrupt: 42,
  vim: 40,
  external: 35,
  background: 30,
  context: 12,
} as const

const VALID_MODES: readonly FooterHintMode[] = [
  'normal',
  'search',
  'overlay',
  'approval',
  'plan',
  'composer',
]

/** 清洗动态文案：去 ANSI/控制符/BiDi，压成单行并 trim；空返回 null。 */
function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = sanitizeTerminalText(value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned === '' ? null : cleaned
}

function normalizeLabelValue(value: string | readonly string[] | null | undefined): string | null {
  if (typeof value === 'string') return cleanText(value)
  if (Array.isArray(value)) {
    const labels = value
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item !== '')
    return labels.length === 0 ? null : labels.join(' / ')
  }
  return null
}

function isKeymapWithById(value: FooterHintKeymap): value is Keymap {
  return (
    typeof value === 'object' &&
    value !== null &&
    'byId' in value &&
    typeof (value as { byId?: unknown }).byId === 'object' &&
    (value as { byId?: unknown }).byId !== null
  )
}

/** 取键位显示名：action id → 简单映射别名 → 默认值。 */
function labelOf(
  keymap: FooterHintKeymap | undefined,
  actionId: string,
  alias: string,
  fallback: string,
): string {
  if (keymap === undefined || keymap === null) return fallback
  if (isKeymapWithById(keymap)) {
    const entry = keymap.byId[actionId]
    if (entry !== undefined) {
      const fromLabels = normalizeLabelValue(entry.labels)
      if (fromLabels !== null) return fromLabels
      const fromKeys = normalizeLabelValue(entry.keys.map((key) => key.combo))
      if (fromKeys !== null) return fromKeys
    }
  }
  const map = keymap as FooterHintLabelMap
  for (const key of [actionId, alias]) {
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      const label = normalizeLabelValue(map[key])
      if (label !== null) return label
    }
  }
  return fallback
}

function resolveMode(mode: FooterHintContext['mode']): FooterHintMode {
  if (typeof mode === 'string' && (VALID_MODES as readonly string[]).includes(mode)) return mode
  return 'normal'
}

function makeItem(
  id: string,
  group: FooterHintGroup,
  priority: number,
  text: string | null,
): FooterHintItem | null {
  if (text === null) return null
  return { id, group, priority, text, width: displayWidth(text) }
}

/**
 * 收集当前上下文下所有生效提示（已去禁用、按优先级从高到低稳定排序，未做宽度裁剪）。
 */
export function footerHintItems(context: FooterHintContext = {}): FooterHintItem[] {
  const ctx = context
  const mode = resolveMode(ctx.mode)
  const editing = mode === 'normal' || mode === 'composer'
  const keymap = ctx.keymap
  const items: FooterHintItem[] = []
  const push = (item: FooterHintItem | null): void => {
    if (item !== null) items.push(item)
  }

  // ── 告警：任何模式都优先露出 ──
  push(makeItem('error', 'alert', FOOTER_HINT_PRIORITY.error, cleanText(ctx.error)))
  push(makeItem('warning', 'alert', FOOTER_HINT_PRIORITY.warning, cleanText(ctx.warning)))
  push(
    makeItem('notification', 'alert', FOOTER_HINT_PRIORITY.notification, cleanText(ctx.notification)),
  )

  // ── 关注层：由模式触发 ──
  if (mode === 'approval') {
    const approve = labelOf(keymap, 'approval.approve', 'approve', 'y')
    const allowSession = labelOf(keymap, 'approval.allowSession', 'allowSession', 'a')
    const reject = labelOf(keymap, 'approval.reject', 'reject', 'n')
    const diff = labelOf(keymap, 'approval.toggleDiff', 'toggleDiff', 'v')
    push(
      makeItem(
        'approval',
        'attention',
        FOOTER_HINT_PRIORITY.approval,
        `${approve} 允许 · ${allowSession} 会话允许 · ${reject} 拒绝 · ${diff} 差异`,
      ),
    )
  }

  const planText =
    typeof ctx.plan === 'string' ? cleanText(ctx.plan) : ctx.plan === true ? '计划模式' : null
  if (mode === 'plan' || (editing && ctx.plan !== undefined && ctx.plan !== false)) {
    const text =
      planText !== null
        ? planText.startsWith('计划') || planText.includes('模式')
          ? planText
          : `计划：${planText}`
        : mode === 'plan'
          ? '计划模式'
          : null
    push(makeItem('plan', 'attention', FOOTER_HINT_PRIORITY.plan, text))
  }
  if (mode === 'plan' || editing) {
    const goal = cleanText(ctx.goal)
    push(
      makeItem(
        'goal',
        'attention',
        FOOTER_HINT_PRIORITY.goal,
        goal === null ? null : `目标：${goal}`,
      ),
    )
  }

  if (mode === 'search') {
    const enter = labelOf(keymap, 'composer.submit', 'enter', 'Enter')
    const escape = labelOf(keymap, 'composer.cancel', 'escape', 'Esc')
    push(
      makeItem(
        'search',
        'attention',
        FOOTER_HINT_PRIORITY.search,
        `${enter} 跳转 · ${escape} 退出搜索`,
      ),
    )
  }

  if (mode === 'overlay') {
    const close = labelOf(keymap, 'overlay.close', 'close', 'q/Esc')
    const scroll = labelOf(keymap, 'overlay.scrollUp', 'scroll', '↑↓')
    push(
      makeItem('overlay', 'attention', FOOTER_HINT_PRIORITY.overlay, `${close} 关闭 · ${scroll} 滚动`),
    )
  }

  // ── 输入层：normal / composer ──
  if (editing) {
    const queueCount =
      typeof ctx.queueCount === 'number' && Number.isFinite(ctx.queueCount)
        ? Math.floor(ctx.queueCount)
        : 0
    if (queueCount > 0) {
      push(
        makeItem('queue', 'input', FOOTER_HINT_PRIORITY.queue, `排队 ${String(queueCount)} 条`),
      )
    }

    if (ctx.newlineHint === true) {
      const newline = labelOf(keymap, 'composer.newline', 'newline', 'Shift+Enter')
      push(makeItem('newline', 'input', FOOTER_HINT_PRIORITY.newline, `${newline} 换行`))
    } else if (typeof ctx.newlineHint === 'string') {
      push(
        makeItem('newline', 'input', FOOTER_HINT_PRIORITY.newline, cleanText(ctx.newlineHint)),
      )
    }

    if (ctx.interruptHint !== false && (ctx.interruptHint !== undefined || ctx.isRunning === true)) {
      if (typeof ctx.interruptHint === 'string') {
        push(
          makeItem(
            'interrupt',
            'input',
            FOOTER_HINT_PRIORITY.interrupt,
            cleanText(ctx.interruptHint),
          ),
        )
      } else {
        const interrupt = labelOf(keymap, 'global.interrupt', 'interrupt', 'Ctrl+C')
        push(
          makeItem(
            'interrupt',
            'input',
            FOOTER_HINT_PRIORITY.interrupt,
            `${interrupt} 打断`,
          ),
        )
      }
    }

    const vimMode = cleanText(ctx.vimMode)
    push(
      makeItem('vim', 'editor', FOOTER_HINT_PRIORITY.vim, vimMode === null ? null : `VIM ${vimMode}`),
    )

    if (ctx.externalEditorAvailable === true) {
      const external = labelOf(keymap, 'composer.externalEditor', 'externalEditor', 'Ctrl+G')
      push(
        makeItem(
          'external',
          'editor',
          FOOTER_HINT_PRIORITY.external,
          `${external} 外部编辑器`,
        ),
      )
    }

    const backgroundCount = Array.isArray(ctx.backgroundWorks)
      ? ctx.backgroundWorks.length
      : typeof ctx.backgroundWorks === 'number' && Number.isFinite(ctx.backgroundWorks)
        ? Math.floor(ctx.backgroundWorks)
        : 0
    if (backgroundCount > 0) {
      push(
        makeItem(
          'background',
          'background',
          FOOTER_HINT_PRIORITY.background,
          `⚙ 后台 ${String(backgroundCount)}`,
        ),
      )
    }

    if (
      typeof ctx.contextPercent === 'number' &&
      Number.isFinite(ctx.contextPercent) &&
      ctx.contextPercent >= 0
    ) {
      push(
        makeItem(
          'context',
          'normal',
          FOOTER_HINT_PRIORITY.context,
          `ctx ${String(Math.round(ctx.contextPercent))}%`,
        ),
      )
    }
  }

  const disabled = new Set(
    Array.isArray(ctx.disabled)
      ? ctx.disabled.filter((id): id is string => typeof id === 'string')
      : [],
  )
  const filtered = items.filter((item) => !disabled.has(item.id))
  return filtered
    .map((item, index) => ({ item, index }))
    .sort((a, b) => b.item.priority - a.item.priority || a.index - b.index)
    .map(({ item }) => item)
}

/**
 * 构建页脚提示行：候选按优先级排序后逐项铺进最多两行；超出宽度或两行已满的提示整项
 * 丢弃并记入 `dropped`。没有任何提示（或全部放不下）时 `lines` 为空数组。
 */
export function buildFooterHints(context: FooterHintContext = {}, width?: number): FooterHintsResult {
  const rawWidth = width ?? context.width ?? FOOTER_HINT_DEFAULT_WIDTH
  const limit =
    typeof rawWidth === 'number' && Number.isFinite(rawWidth)
      ? Math.max(0, Math.floor(rawWidth))
      : FOOTER_HINT_DEFAULT_WIDTH
  const candidates = footerHintItems(context)
  const separatorWidth = displayWidth(FOOTER_HINT_SEPARATOR)
  const lineParts: string[][] = []
  const lineWidths: number[] = []
  const kept: FooterHintItem[] = []
  const dropped: string[] = []

  for (const item of candidates) {
    if (item.width <= 0 || item.width > limit) {
      dropped.push(item.id)
      continue
    }
    if (lineParts.length === 0) {
      lineParts.push([item.text])
      lineWidths.push(item.width)
      kept.push(item)
      continue
    }
    const current = lineParts.length - 1
    const currentWidth = lineWidths[current] ?? 0
    if (currentWidth + separatorWidth + item.width <= limit) {
      lineParts[current]!.push(item.text)
      lineWidths[current] = currentWidth + separatorWidth + item.width
      kept.push(item)
      continue
    }
    if (lineParts.length < FOOTER_HINT_MAX_LINES) {
      lineParts.push([item.text])
      lineWidths.push(item.width)
      kept.push(item)
      continue
    }
    dropped.push(item.id)
  }

  return {
    lines: lineParts.map((parts) => parts.join(FOOTER_HINT_SEPARATOR)),
    items: kept,
    dropped,
  }
}

/**
 * 拼成展示文本：不给宽度时把所有生效提示按优先级拼成一行（不裁剪，便于测试/快照）；
 * 给宽度时返回 `buildFooterHints` 的最多两行（换行连接）。
 */
export function footerHintText(context: FooterHintContext = {}, width?: number): string {
  if (typeof width === 'number' && Number.isFinite(width)) {
    return buildFooterHints(context, width).lines.join('\n')
  }
  return footerHintItems(context)
    .map((item) => item.text)
    .join(FOOTER_HINT_SEPARATOR)
}
