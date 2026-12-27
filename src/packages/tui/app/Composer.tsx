/**
 * 输入行：ink 6 移除了 TextInput，这里用 useInput 自实现受控输入。
 *
 * 批次三起是「光标模型」：value + caret 两个状态，支持 ←→/Home/End 移动、
 * Ctrl+A/E/U/K/W 编辑键、Shift+Enter / Ctrl+J 换行（多行输入）、粘贴整段插入
 * （粘贴里的换行不再压平——PasteBurst-lite）。
 *
 * 补全面板两类：
 * - `/` 命令补全（命令阶段列命令、`/model ` 参数阶段列模型），仅在行首生效；
 * - `@` 文件提及补全（core/mention 的定位与排序，文件清单经 dock 的 fs-list
 *   异步拉一次缓存），任意位置生效、优先于命令补全。
 * ↑↓ 选择、Tab 补全、Esc 关闭（内容一变自动恢复）；Enter 提交前做命令唯一前缀展开。
 *
 * 历史持久化在 history-store（~/.dsc/.tui-history，新的在前，多行压平存）。
 *
 * @module dsc/app/Composer
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Text, useStdin, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX, MutableRefObject, ReactNode } from 'react'
import type { ModelChoiceView } from '@pneuma/runtime/contract.js'
import { completionsFor, expandCommand, inputClaimOf } from '@pneuma/commands-core/commands-completion.js'
import type { CompletionItem } from '@pneuma/runtime/services/types.js'
import {
  collectWorkspaceFiles,
  insertMention,
  mentionQueryAt,
  rankMentionCandidates,
  type MentionQuery,
} from '@pneuma/runtime/core/mention.js'
import { useParkedCursor } from './cursor.js'
import { absoluteLeft, useClickRegion, measuredSpan, type RegisterClick } from './click.js'
import { routeKey } from './key-router.js'
import { buildKeymap, type Keymap } from './keybinding-model.js'
import {
  createVimState,
  vimReduce,
  type VimReduceResult,
  type VimState,
} from './vim-mode.js'
import {
  clampComposerDragRow,
  composerWindowStart,
  expandSelection,
  layoutComposerLines,
  pointToIndex,
  selectionForDoubleClick,
  selectionForDrag,
  selectionForTripleClick,
  selectionRange,
  selectionText,
  setSelection,
  type ComposerSelection,
} from './composer-selection.js'
import { externalEditorOutcome, openInExternalEditor } from './external-editor.js'
import { composerOwnsEscape } from './input-ownership.js'
import { detectCapabilities } from './capabilities.js'
import { suspendTerminalForEditor, type TerminalHandoffStdin, type TerminalHandoffStdout } from './terminal-handoff.js'
import {
  focusInputKind,
  isBracketedPasteEnd,
  isBracketedPasteStart,
  MAX_BRACKETED_PASTE_CHARS,
  sanitizePastedText,
} from './terminal-input.js'
import { useTuiInput, type TuiInputKey } from './use-tui-input.js'
import { createRichHistory, historyTexts, recordRichEntry } from './rich-history.js'
import { readDraft, saveDraft } from './draft-store.js'
import {
  createHistorySearch,
  updateQuery,
  cycleMatch,
  accept as acceptHistorySearch,
  cancel as cancelHistorySearch,
  type HistorySearchState,
} from './history-search.js'
import {
  createPasteBurst,
  flushPasteBurst,
  observePasteKey,
  pasteBurstFlushAt,
  type PasteBurstState,
} from './paste-burst.js'
import {
  breakEditGroup,
  createTextAreaHistory,
  deleteBackward,
  deleteForward,
  killToEnd,
  killToStart,
  killWordBack,
  moveLineEnd,
  moveLineStart,
  moveLeft,
  moveRight,
  moveWordLeft,
  moveWordRight,
  nextGrapheme,
  prevGrapheme,
  redo,
  recordEdit,
  undo,
  yank,
  type EditKind,
  type TextAreaState,
} from './textarea-model.js'
import { displayWidth } from './display-width.js'
import { loadHistory, recordHistory } from './history-store.js'
import { settingsWindowStart } from './settings-model.js'
import { SuggestionCard, type SuggestionRow } from './SuggestionCard.js'
import { useTick } from './ticker.js'
import { ACCENT, BORDER, GAP, PAD, PALETTE, STATUS_COLOR, TEXT, mixHex } from './theme.js'

/** 补全面板视口行数：候选再多也只画这行窗口，聊天区不被挤没（选中越缘窗口跟滑）。
 *  5 行对齐 dsh-TUI 的命令面板（用户截图口径）。 */
const PANEL_ROWS = 5

/**
 * 补全面板最坏情况下占的行数：上边框 1 + 窗口行 + 底边页脚 1 + 下边框 1。
 *
 * 首页（`Home`）要按它给整块版面**预留高度**：面板一开，输入框上方凭空多出 8 行，
 * 按「输入框只有 3 行」算的版面就会超出可用高度，ink 的 flex 会把带边框的输入盒压扁——
 * 表现是上下两根边框挤到同一行、文字压在边框上（2026-11 用户实机截图）。对话页不需要
 * 预留：那里面板往上顶的是会话流，不用保位置。
 */
export const PANEL_RESERVE_ROWS = PANEL_ROWS + 3

/** fs-list 透传回包的最小形状（desktop-dock 插件定义，这里只认形状）。 */
export type DirLister = (dir: string) => Promise<{ entries: { name: string; dir: boolean }[] }>

/** 输入框上方的图片附件芯片（Ctrl+V 剪贴板贴图；路径不进正文，提交时统一读取）。 */
export interface ComposerAttachment {
  id: number
  path: string
  name: string
  /** 只有本进程落在临时目录的 PNG 才允许清理；用户原图（FileDrop）为 false。 */
  temp?: boolean
}

export interface ComposerProps {
  disabled: boolean
  /**
   * 输入框（连同补全卡片）的总宽，单位列。
   *
   * 必须由调用方给：首页的输入框是居中的定宽卡片（`Home` 按 dsh 的
   * `min(内容列-4, 72)` 算，宽屏封顶 72 列），对话页是整幅内容宽。补全卡片要跟输入框
   * 同宽才能读作「挂在框上的下拉」，而 Composer 自己拿不到父盒的列数。
   */
  width: number
  /** 可切换模型列表（/model 参数阶段的候选）。 */
  models: readonly ModelChoiceView[]
  /** 占位提示（输入为空时以暗淡色显示，例如计划卡的「带反馈退回」模式）。 */
  placeholder?: string
  /** false = 关掉 `/` 命令补全面板（反馈这类自由文本模式用，Esc 的语义归上层）。 */
  completionsEnabled?: boolean
  /** 工作区文件清单的来源（@ 提及补全；dock 不可用时可以不传，@ 补全退化为空）。 */
  lister?: DirLister
  /**
   * 已授权的工作区根（多根 @ 补全）。给了它就走多根遍历（第一个是会话 cwd，
   * 其余来自配置的 `workspaceRoots`），不再用 `lister` 逐目录拉；候选里其它根的
   * 文件以绝对路径插入，工具能直接打开。
   */
  roots?: readonly string[]
  /** 补全面板开合变化（App 需要：Esc 打断与「关面板」的分流）。 */
  onPanelOpenChange?: (open: boolean) => void
  /** 草稿变化上报（App 的双击 Esc 撤回要判断输入框是否为空）。 */
  onDraftChange?: (text: string) => void
  /**
   * 外部灌入的草稿（token 变化即生效）：双击 Esc 撤回把上一轮的原话放回来编辑、
   * 剪贴板读到的是文本时并入草稿。
   */
  preset?: { text: string; token: number }
  /** 图片附件芯片（App 持有状态；省略 = 不渲染芯片行）。 */
  attachments?: ComposerAttachment[]
  onRemoveAttachment?: (id: number) => void
  onPreviewAttachment?: (id: number) => void
  /** 输入框左侧 ⌸ 会话列表按钮（对齐 dsh 的 home 按钮；省略 = 不渲染）。 */
  onOpenSessions?: () => void
  /** 空白草稿按 `?` 打开快捷键指南（省略 = 当普通字符输入）。 */
  onHelp?: () => void
  /** 会话草稿持久化键（App 传当前会话 id；省略 = 不持久化，组件测试不受影响）。 */
  draftKey?: string
  /** `$` 技能提及候选（App 从 runtime.listSkills 投影；省略 = 不启用）。 */
  skills?: readonly { name: string; description: string }[]
  /** 输入框下方的一行上下文提示（可选；省略不占行）。 */
  footerHint?: string
  /** 键位表（App 注入覆盖后的表；省略用默认键位）。 */
  keymap?: Keymap
  /** Vim 输入模式（/vim 或 Alt+M 切换；关闭时保持原有编辑语义）。 */
  vimMode?: boolean
  /** 外部编辑器/状态提示回调（App 传 setNotice）。 */
  onNotice?: (text: string) => void
  /** 输入框内选区文本变化（空串 = 无选区；App 据此优先复制）。 */
  onSelectionChange?: (text: string) => void
  /** 外部要求清掉输入框选区（modal 开关/点击转录区时自增）。 */
  selectionResetKey?: number
  /** 输入框鼠标点选/拖选开关（缺省 true；false 时不注册输入框命中区）。 */
  mouseSelection?: boolean
  /** 插件槽位（tui.composer.footer）：页脚扩展内容（省略不占行）。 */
  footerExtras?: ReactNode
  /** 回合跑动中：❯ 提示符变暗（dsh 同语义）。 */
  working?: boolean
  /** 界面动效总开关（TUI 设置 → 动效）。 */
  animations?: boolean
  /** inline/raw 模式（不进备用屏）：外部编辑器交接时不写备用屏/鼠标协议。 */
  rawMode?: boolean
  /**
   * 输入归属回执：Composer 每次渲染更新这个回调，返回 true 表示当前 Esc 由 Composer
   * 消费（子状态/搜索/外编/Vim…），App 看到后不再重复处理 Esc。
   */
  escapeClaimRef?: MutableRefObject<(() => boolean) | null>
  /** 外部编辑器占用变化（App 据此忽略全局按键）。 */
  onExternalEditorBusyChange?: (busy: boolean) => void
  /** 父级处于独占文本输入态（如计划反馈）：Esc 归父级取消，Composer 不抢。 */
  escapeOwnedByParent?: boolean
  /** 切到 max 档的一次性点火；seq 变化重播，1050ms 后停回静态边框色。 */
  ignition?: { seq: number; style: number; startedAt: number } | null
  registerClick?: RegisterClick
  onSubmit: (text: string) => void
}

/** 附件芯片：主体点击 = 预览，尾部的 ✕ 点击 = 摘下。 */
function AttachmentChip({
  att,
  onRemove,
  onPreview,
  registerClick,
}: {
  att: ComposerAttachment
  onRemove?: (id: number) => void
  onPreview?: (id: number) => void
  registerClick?: RegisterClick
}): JSX.Element {
  const bodyRef = useRef<DOMElement | null>(null)
  const closeRef = useRef<DOMElement | null>(null)
  useClickRegion(
    bodyRef,
    onPreview === undefined ? undefined : registerClick,
    onPreview === undefined
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const span = measuredSpan(bodyRef.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          onPreview(att.id)
          return true
        },
  )
  useClickRegion(
    closeRef,
    onRemove === undefined ? undefined : registerClick,
    onRemove === undefined
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const span = measuredSpan(closeRef.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          onRemove(att.id)
          return true
        },
  )
  return (
    <Box>
      <Box ref={bodyRef}>
        <Text color={ACCENT} wrap="truncate-end">
          [图#{att.id}] {att.name}
        </Text>
      </Box>
      <Box ref={closeRef}>
        <Text {...TEXT.label} color={STATUS_COLOR.failed}>
          {' '}
          ✕
        </Text>
      </Box>
    </Box>
  )
}

/** 斜杠参数的静态候选（策略/审阅者/思考强度；`/model` 已由 commands-core 提供）。 */
const SLASH_ARG_OPTIONS: Record<string, { title: string; options: readonly string[] }> = {
  policy: { title: '权限模式', options: ['readonly', 'auto-edit', 'guarded', 'full-access'] },
  reviewer: { title: '审阅者', options: ['user', 'auto-review'] },
  effort: { title: '思考强度', options: ['default', 'off', 'low', 'high', 'max'] },
}

function slashArgumentCompletions(input: string): CompletionItem[] {
  const match = /^\/(policy|reviewer|effort)\s+(\S*)$/.exec(input)
  if (match === null) return []
  const command = match[1] ?? ''
  const arg = (match[2] ?? '').toLowerCase()
  const spec = SLASH_ARG_OPTIONS[command]
  if (spec === undefined) return []
  return spec.options
    .filter((option) => option.startsWith(arg))
    .map((option) => ({
      insert: `/${command} ${option}`,
      label: option,
      description: spec.title,
    }))
}

/** 目标偏移落在字素中间时吸到它前面最近的边界（Shift+上下移动用）。 */
function graphemeBoundaryAtOrBefore(value: string, target: number): number {
  const pos = Math.max(0, Math.min(target, value.length))
  if (pos <= 0 || pos >= value.length) return pos
  const next = nextGrapheme(value, pos)
  const start = prevGrapheme(value, next)
  return start === pos ? pos : start
}

/** 逻辑行上下移动，尽量保持行内 UTF-16 列偏移（Shift+Up/Down 选区扩展用）。 */
function verticalCaretTarget(value: string, caret: number, delta: -1 | 1): number {
  const lineStart = caret === 0 ? 0 : value.lastIndexOf('\n', caret - 1) + 1
  const lineEndRaw = value.indexOf('\n', caret)
  const lineEnd = lineEndRaw === -1 ? value.length : lineEndRaw
  const column = caret - lineStart
  if (delta < 0) {
    if (lineStart === 0) return caret
    const prevEnd = lineStart - 1
    const prevStart = prevEnd === 0 ? 0 : value.lastIndexOf('\n', prevEnd - 1) + 1
    const target = prevStart + Math.min(column, prevEnd - prevStart)
    return graphemeBoundaryAtOrBefore(value, target)
  }
  if (lineEnd >= value.length) return caret
  const nextStart = lineEnd + 1
  const nextEndRaw = value.indexOf('\n', nextStart)
  const nextEnd = nextEndRaw === -1 ? value.length : nextEndRaw
  const target = nextStart + Math.min(column, nextEnd - nextStart)
  return graphemeBoundaryAtOrBefore(value, target)
}

export function Composer({
  disabled,
  width,
  models,
  placeholder,
  completionsEnabled = true,
  lister,
  roots,
  onPanelOpenChange,
  onDraftChange,
  preset,
  attachments,
  onRemoveAttachment,
  onPreviewAttachment,
  onOpenSessions,
  onHelp,
  draftKey,
  skills,
  footerHint,
  footerExtras,
  keymap: keymapProp,
  vimMode = false,
  onNotice,
  onSelectionChange,
  selectionResetKey = 0,
  mouseSelection = true,
  working = false,
  animations = true,
  rawMode = false,
  escapeClaimRef,
  onExternalEditorBusyChange,
  escapeOwnedByParent = false,
  ignition = null,
  registerClick,
  onSubmit,
}: ComposerProps): JSX.Element {
  const [value, setValue] = useState('')
  /** 值与光标的同步镜像：计时器/同批多键/连续回调一律读 ref，避免闭包旧值。 */
  const valueRef = useRef('')
  const caretRef = useRef(0)
  const historyRef = useRef(createTextAreaHistory())
  const killRef = useRef('')
  const burstRef = useRef<PasteBurstState>(createPasteBurst())
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [historySearch, setHistorySearch] = useState<HistorySearchState | null>(null)
  const historySearchRef = useRef<HistorySearchState | null>(null)
  historySearchRef.current = historySearch
  const [vimState, setVimState] = useState<VimState>(() => createVimState(vimMode ? 'insert' : 'normal'))
  const vimStateRef = useRef(vimState)
  vimStateRef.current = vimState
  const [composerSelection, setComposerSelectionState] = useState<ComposerSelection | null>(null)
  const composerSelectionRef = useRef<ComposerSelection | null>(null)
  const dragAnchorRef = useRef<number | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const composerClickRef = useRef<{ col: number; row: number; at: number; count: number }>({
    col: -1,
    row: -1,
    at: 0,
    count: 0,
  })
  const [externalBusy, setExternalBusy] = useState(false)
  const externalBusyRef = useRef(false)
  const externalAbortRef = useRef<AbortController | null>(null)
  const richHistoryRef = useRef<ReturnType<typeof createRichHistory> | null>(null)
  if (richHistoryRef.current === null) {
    richHistoryRef.current = createRichHistory(loadHistory(), { sessionKey: draftKey })
  }
  const loadedDraftKeyRef = useRef<string | undefined>(undefined)
  const effectiveKeymap = useMemo(() => keymapProp ?? buildKeymap(), [keymapProp])
  const notify = onNotice ?? ((): void => {})
  const setComposerSelection = (next: ComposerSelection | null): void => {
    composerSelectionRef.current = next
    setComposerSelectionState(next)
  }
  useEffect(() => {
    setVimState(createVimState(vimMode ? 'insert' : 'normal'))
    vimStateRef.current = createVimState(vimMode ? 'insert' : 'normal')
    dragAnchorRef.current = null
    setComposerSelection(null)
    historyRef.current = breakEditGroup(historyRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vimMode])
  // 外部要求清选区（modal 开关 / 点击转录区）：同步清 ref，避免后续 Ctrl+C 复制到隐藏旧选区。
  useEffect(() => {
    if (composerSelectionRef.current !== null || dragAnchorRef.current !== null) {
      historyRef.current = breakEditGroup(historyRef.current)
    }
    dragAnchorRef.current = null
    setComposerSelection(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionResetKey])
  useEffect(() => {
    if (!disabled) return
    if (composerSelectionRef.current !== null || dragAnchorRef.current !== null) {
      historyRef.current = breakEditGroup(historyRef.current)
    }
    dragAnchorRef.current = null
    setComposerSelection(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled])
  useEffect(() => {
    onSelectionChange?.(selectionText(value, composerSelection))
  }, [value, composerSelection, onSelectionChange])
  const { stdout } = useStdout()
  const { stdin } = useStdin()
  // 光标形状：输入态用竖条（DECSCUSR 6），退出时 App 统一复位为默认块。
  useEffect(() => {
    if (stdout?.isTTY !== true) return
    try {
      stdout.write('\x1b[6 q')
    } catch {
      // 终端不支持光标形状就忽略
    }
  }, [stdout])
  const interactiveAnimations = animations && stdout?.isTTY === true
  const [ignitionDone, setIgnitionDone] = useState(0)
  useEffect(() => {
    if (ignition === null || !interactiveAnimations) return undefined
    const timer = setTimeout(() => {
      setIgnitionDone(ignition.seq)
    }, 1050)
    return () => clearTimeout(timer)
  }, [ignition, interactiveAnimations])
  const ignitionActive = interactiveAnimations && ignition !== null && ignitionDone !== ignition.seq
  const ignitionFrame = useTick(55, ignitionActive)
  const ignitionColor =
    ignitionActive && ignition !== null
      ? mixHex(
          BORDER.active,
          [PALETTE.brand, PALETTE.ice, PALETTE.merged][ignition.style % 3] ?? PALETTE.ice,
          0.5 + 0.5 * Math.sin(ignitionFrame * 0.8),
        )
      : null
  const frameColor = disabled ? BORDER.frame : (ignitionColor ?? BORDER.active)
  const [caret, setCaret] = useState(0)
  valueRef.current = value
  caretRef.current = caret
  const [history, setHistory] = useState<string[]>(() =>
    historyTexts(richHistoryRef.current ?? createRichHistory(loadHistory(), { sessionKey: draftKey })),
  )
  const [historyIndex, setHistoryIndex] = useState(-1)
  const [completionIndex, setCompletionIndex] = useState(0)
  /** @ 提及的工作区文件清单：第一次敲 @ 时拉一次，进程内缓存。 */
  const [mentionFiles, setMentionFiles] = useState<string[]>([])
  const mentionLoaded = useRef(false)
  const mentionRootsKey = roots?.join('\u0000') ?? ''
  /** Esc 关闭面板后记住被抑制的输入；内容一变自动恢复。 */
  const [suppressedFor, setSuppressedFor] = useState<string | null>(null)

  /** 光标处的 @ 提及查询（null = 不在 @ 补全态）。 */
  const mention = useMemo(() => mentionQueryAt(value, caret), [value, caret])
  /** 光标处的 `$技能` 提及查询（用于替换当前 token）。 */
  const dollarMention = useMemo(() => {
    const before = value.slice(0, caret)
    const match = /\$([^\s$]*)$/.exec(before)
    if (match === null) return null
    return { token: match[1] ?? '', start: before.length - match[0].length }
  }, [value, caret])

  const completions = useMemo<CompletionItem[]>(() => {
    if (value === suppressedFor) return []
    if (mention !== null) {
      return rankMentionCandidates(mentionFiles, mention.token, 8).map((path) => ({
        insert: path,
        label: path,
        description: '文件提及',
      }))
    }
    if (dollarMention !== null && skills !== undefined && skills.length > 0) {
      const q = dollarMention.token.toLowerCase()
      const matched = skills
        .filter((skill) => skill.name.toLowerCase().includes(q) || skill.description.toLowerCase().includes(q))
        .slice(0, 8)
      if (matched.length > 0) {
        return matched.map((skill) => ({
          insert: `$${skill.name} `,
          label: `$${skill.name}`,
          description: skill.description,
        }))
      }
    }
    if (!completionsEnabled) return []
    const slashed = slashArgumentCompletions(value)
    if (slashed.length > 0) return slashed
    // 命令候选全量（内置 + 插件 + 技能命令，40+ 条）；面板只画 PANEL_ROWS 行窗口，
    // 选中项越缘窗口跟着滑（settingsWindowStart 焦点跟随语义，与设置页同款）。
    return completionsFor(value, models)
  }, [value, suppressedFor, mention, dollarMention, mentionFiles, skills, completionsEnabled, models])

  const panelOpen = completions.length > 0
  const panelOpenRef = useRef(panelOpen)
  panelOpenRef.current = panelOpen
  /** 括弧粘贴状态：`[200~` 后累积输入，`[201~` 一次性插入。 */
  const pasteRef = useRef<{ active: boolean; buffer: string }>({ active: false, buffer: '' })
  // 把「Esc 归不归 Composer」的判定同步给 App 的单一入口（App 不再广播式重复处理）。
  if (escapeClaimRef !== undefined) {
    escapeClaimRef.current = () =>
      !escapeOwnedByParent &&
      composerOwnsEscape({
        disabled,
        externalEditorBusy: externalBusyRef.current,
        historySearch: historySearchRef.current !== null,
        hasSelection: composerSelectionRef.current !== null,
        vimMode,
        panelOpen: panelOpenRef.current,
      })
  }
  useEffect(
    () => () => {
      if (escapeClaimRef !== undefined) escapeClaimRef.current = null
    },
    [escapeClaimRef],
  )
  const safeIndex = Math.max(0, Math.min(completionIndex, completions.length - 1))
  /** 面板视口：候选超过 PANEL_ROWS 时只画选中项附近的窗口（纯派生，无新状态）。 */
  const panelStart = settingsWindowStart(safeIndex, PANEL_ROWS, completions.length)
  const panelVisible = completions.slice(panelStart, panelStart + PANEL_ROWS)
  /** 卡片标题的类别：三类候选共用一套行样式，只有标题与右栏内容不同。 */
  const panelKind =
    mention !== null
      ? '文件'
      : dollarMention !== null
        ? '技能'
        : value.startsWith('/model ')
          ? '模型'
          : '命令'
  /** 窗口之外还有几条：底边只报这个（`↑2 · ↓4`），0 的那一侧不画（dsh 同款）。 */
  const panelAbove = panelStart
  const panelBelow = completions.length - (panelStart + panelVisible.length)
  const panelFooter = [panelAbove > 0 ? `↑${String(panelAbove)}` : '', panelBelow > 0 ? `↓${String(panelBelow)}` : '']
    .filter((part) => part !== '')
    .join(' · ')
  /**
   * 候选行 → 卡片行：左栏只放要敲的 token，右栏放中文说明。
   * 命令候选的 label 是 `/名字 参数占位`：名字取第一段，**参数占位不进面板**（宿主
   * 补全时已经补了空格，接着打参数即可；这也是 2026-10-29 定下的旧规矩）。模型候选的
   * label 就是「端点/模型名」，文件提及的候选名本身就是路径。
   */
  const panelRows: SuggestionRow[] = panelVisible.map((item, position) => {
    const selected = panelStart + position === safeIndex
    if (mention !== null) return { key: item.label, name: item.label, description: '', selected }
    if (dollarMention !== null) {
      return { key: item.label, name: item.label, description: item.description, selected }
    }
    return {
      key: item.label,
      name: item.label.split(' ')[0] ?? item.label,
      description: item.description,
      selected,
    }
  })

  useEffect(() => {
    onPanelOpenChange?.(panelOpen)
  }, [panelOpen, onPanelOpenChange])

  /** 会话/工作区变化后重拉 @ 候选（旧工作区文件清单不能复用）。 */
  useEffect(() => {
    mentionLoaded.current = false
    setMentionFiles([])
  }, [mentionRootsKey, lister, draftKey])

  /** 第一次需要 @ 候选时才拉工作区文件清单（异步递归，失败当空表——补全只是锦上添花）。 */
  useEffect(() => {
    if (mention === null || mentionLoaded.current) return
    const multi = roots !== undefined && roots.length > 0
    if (!multi && lister === undefined) return
    mentionLoaded.current = true
    const load = multi
      ? collectWorkspaceFiles(roots).then((entries) => entries.map((entry) => entry.path))
      : collectWorkspaceFiles(lister as DirLister)
    void load
      .then((files) => setMentionFiles(files))
      .catch(() => setMentionFiles([]))
  }, [mention, lister, roots])

  // 草稿上报（App 判断「输入框为空」的依据）；preset 灌入（撤回文本回框）。
  useEffect(() => {
    onDraftChange?.(value)
  }, [value, onDraftChange])
  useEffect(() => {
    if (preset === undefined || preset.token === 0) return
    const before = { value: valueRef.current, caret: caretRef.current }
    const after = { value: preset.text, caret: preset.text.length }
    const previousSelection = composerSelectionRef.current
    const range =
      previousSelection === null ? null : selectionRange(valueRef.current, previousSelection)
    historyRef.current = recordEdit(historyRef.current, before, after, 'other')
    valueRef.current = after.value
    caretRef.current = after.caret
    dragAnchorRef.current = null
    setComposerSelection(null)
    if (range !== null && range.end > range.start) {
      // 外部灌入文本替换草稿时旧选区已失效（E-08）。
      historyRef.current = breakEditGroup(historyRef.current)
    }
    setValue(after.value)
    setCaret(after.caret)
    setCompletionIndex(0)
    setHistoryIndex(-1)
    setSuppressedFor(null)
  }, [preset])
  // 会话草稿：切会话取回（空草稿也要清掉上一个会话残留）；输入变化节流写盘；
  // 切会话/卸载时把当前 key 的最新值同步写盘（不丢最后 120ms 的输入）。
  useEffect(() => {
    if (draftKey === undefined) return undefined
    const draft = readDraft(draftKey)
    valueRef.current = draft
    caretRef.current = draft.length
    setValue(draft)
    setCaret(draft.length)
    setHistoryIndex(-1)
    setCompletionIndex(0)
    setComposerSelection(null)
    dragAnchorRef.current = null
    // 换草稿/会话：撤销栈、kill buffer、Vim 状态都不能跨会话残留（E-08）。
    historyRef.current = createTextAreaHistory()
    killRef.current = ''
    burstRef.current = createPasteBurst()
    setHistorySearch(null)
    const nextVim = createVimState(vimMode ? 'insert' : 'normal')
    vimStateRef.current = nextVim
    setVimState(nextVim)
    setSuppressedFor(null)
    loadedDraftKeyRef.current = draftKey
    return () => {
      if (loadedDraftKeyRef.current === draftKey) {
        saveDraft(draftKey, valueRef.current)
        loadedDraftKeyRef.current = undefined
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey])
  useEffect(() => {
    if (draftKey === undefined || loadedDraftKeyRef.current !== draftKey) return undefined
    // 切会话首帧：load effect 已把 valueRef 指向新会话草稿，旧渲染闭包的 value 不能写进新 key。
    if (value !== valueRef.current) return undefined
    const timer = setTimeout(() => saveDraft(draftKey, value), 120)
    return () => clearTimeout(timer)
  }, [draftKey, value])
  // 切会话/卸载：取消外部编辑器并 abort，避免旧会话回包覆盖新会话草稿。
  useEffect(
    () => () => {
      externalAbortRef.current?.abort()
      externalAbortRef.current = null
    },
    [draftKey],
  )
  useEffect(
    () => () => {
      if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current)
    },
    [],
  )

  // 输入框内容宽度与可见窗口（文本按显示宽度硬折行，最多 8 行，滚轮浏览保留光标原位）
  const inputBoxRef = useRef<DOMElement | null>(null)
  const homeRef = useRef<DOMElement | null>(null)
  // Vim 模式提示与外部编辑器提示也占输入框内的列，折行与点击原点必须计入。
  const vimPrefix = vimMode
    ? `-- ${vimState.mode.toUpperCase()}${vimState.operator !== null ? ` ${vimState.operator}` : ''}${vimState.count !== '' ? ` (${vimState.count})` : ''} -- `
    : ''
  const externalPrefix = externalBusy ? '外部编辑器打开中… ' : ''
  // 列原点：边框 1 + padding 1 + 「⌸ 」2（可选）+ 模式/外编前缀 +「❯ 」2
  const promptCols =
    2 +
    (onOpenSessions !== undefined ? 2 : 0) +
    displayWidth(vimPrefix) +
    displayWidth(externalPrefix)
  const valueWidth = Math.max(4, width - 2 - PAD.inline * 2 - promptCols)
  const valueWidthRef = useRef(valueWidth)
  valueWidthRef.current = valueWidth
  const composerLines = useMemo(() => layoutComposerLines(value, valueWidth), [value, valueWidth])
  const MAX_COMPOSER_ROWS = 8
  const caretLineIndex = useMemo(() => {
    const found = composerLines.findIndex((line, index) => {
      const next = composerLines[index + 1]
      // 折行边界 caret===line.end 且 next.start===caret 时归下一行；逻辑换行换行符仍归本行尾。
      return caret >= line.start && caret <= line.end && !(caret === line.end && next !== undefined && next.start === caret)
    })
    return found < 0 ? Math.max(0, composerLines.length - 1) : found
  }, [composerLines, caret])
  const maxScroll = Math.max(0, composerLines.length - MAX_COMPOSER_ROWS)
  const viewStart = Math.min(scrollTop, maxScroll)
  const viewStartRef = useRef(viewStart)
  viewStartRef.current = viewStart
  useEffect(() => {
    setScrollTop((current) => {
      const max = Math.max(0, composerLines.length - MAX_COMPOSER_ROWS)
      const start = Math.min(current, max)
      if (caretLineIndex >= start && caretLineIndex < start + MAX_COMPOSER_ROWS) return start
      return composerWindowStart(caretLineIndex, composerLines.length, MAX_COMPOSER_ROWS)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caretLineIndex, composerLines.length, valueWidth])
  const firstVisibleLine = composerLines[viewStart]
  const lastVisibleLine = composerLines[Math.min(composerLines.length - 1, viewStart + MAX_COMPOSER_ROWS - 1)]
  const displayStartOffset = firstVisibleLine?.start ?? 0
  const displayEndOffset = lastVisibleLine?.end ?? value.length
  const visibleValue = value.slice(displayStartOffset, displayEndOffset)
  const caretLine = composerLines[Math.min(caretLineIndex, composerLines.length - 1)]
  const caretCol = caretLine === undefined ? 0 : displayWidth(value.slice(caretLine.start, Math.min(caret, caretLine.end)))
  useParkedCursor(inputBoxRef, caretLineIndex - viewStart, caretCol, !disabled, promptCols)
  const pointForMouse = (col: number, row: number, top: number): number => {
    const left = absoluteLeft(inputBoxRef.current) ?? 0
    const x = col - (left + 1 + PAD.inline + promptCols)
    const y = row - (top + 1) + viewStartRef.current
    return pointToIndex(valueRef.current, x, y, valueWidthRef.current, composerLines)
  }
  useClickRegion(
    homeRef,
    onOpenSessions === undefined ? undefined : registerClick,
    onOpenSessions === undefined
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          const span = measuredSpan(homeRef.current)
          if (span === null || col < span.left || col >= span.left + span.width) return false
          onOpenSessions()
          return true
        },
  )
  useClickRegion(
    inputBoxRef,
    disabled || !mouseSelection ? undefined : registerClick,
    disabled || !mouseSelection
      ? undefined
      : (col, row, top, height, shift) => {
          // 上下边框行不属于文本区，避免点边框把光标映到隐藏行。
          if (row <= top || row >= top + height - 1) return false
          const index = pointForMouse(col, row, top)
          const now = Date.now()
          const previous = composerClickRef.current
          const count =
            previous.col === col && previous.row === row && now - previous.at < 450
              ? Math.min(3, previous.count + 1)
              : 1
          composerClickRef.current = { col, row, at: now, count }
          historyRef.current = breakEditGroup(historyRef.current)
          if (shift === true) {
            // Shift+点击：anchor 取当前 caret，扩选到点击处（E-09）。
            const anchor = caretRef.current
            const existing = composerSelectionRef.current
            if (index === anchor) {
              dragAnchorRef.current = null
              setComposerSelection(null)
            } else {
              const base =
                existing === null
                  ? setSelection(null, anchor, anchor, 'char')
                  : setSelection(existing, anchor, anchor, existing.mode)
              dragAnchorRef.current = anchor
              setComposerSelection(expandSelection(base, index))
            }
            caretRef.current = index
            setCaret(index)
            return true
          }
          if (count > 1) {
            const selection =
              count >= 3
                ? selectionForTripleClick(valueRef.current, index)
                : selectionForDoubleClick(valueRef.current, index)
            dragAnchorRef.current = selection.anchor
            setComposerSelection(selection)
            const active = selectionRange(valueRef.current, selection).end
            caretRef.current = active
            setCaret(active)
            return true
          }
          dragAnchorRef.current = index
          setComposerSelection(null)
          caretRef.current = index
          setCaret(index)
          return true
        },
    disabled || !mouseSelection
      ? undefined
      : {
          drag: true,
          dragMove: (col, row, top, height) => {
            // 夹到输入框内容行（排除上下边框），避免拖到下边框时选到视口外一行。
            const clampedRow = clampComposerDragRow(row, top, height)
            const index = pointForMouse(col, clampedRow, top)
            const anchor = dragAnchorRef.current ?? index
            setComposerSelection(selectionForDrag(anchor, index, 'char'))
            caretRef.current = index
            setCaret(index)
            historyRef.current = breakEditGroup(historyRef.current)
            return true
          },
          wheel: (_col, _row, _top, _height, delta) => {
            if (composerLines.length <= MAX_COMPOSER_ROWS) return false
            composerClickRef.current = { col: -1, row: -1, at: 0, count: 0 }
            setScrollTop((current) =>
              Math.max(0, Math.min(Math.max(0, composerLines.length - MAX_COMPOSER_ROWS), current + delta)),
            )
            return true
          },
        },
  )

  /** 修改输入并把光标带到位：同步 ref + 记录撤销栈（同批多键/定时器都读最新 ref）。 */
  const update = (
    next: string,
    nextCaret: number,
    kind: EditKind = 'other',
    options?: { group?: string | null; breakGroup?: boolean },
  ): void => {
    const clamped = Math.max(0, Math.min(nextCaret, next.length))
    const before: TextAreaState = { value: valueRef.current, caret: caretRef.current }
    const after: TextAreaState = { value: next, caret: clamped }
    historyRef.current = recordEdit(historyRef.current, before, after, kind, options)
    valueRef.current = next
    caretRef.current = clamped
    setValue(next)
    setCaret(clamped)
    setCompletionIndex(0)
    setComposerSelection(null)
  }

  const insert = (text: string, kind: EditKind = 'type'): void => {
    const current = valueRef.current
    const activeSelection = composerSelectionRef.current
    if (activeSelection !== null) {
      const range = selectionRange(current, activeSelection)
      const caret = caretRef.current
      // 防御（F-49）：只有选区覆盖或邻接 caret 时才替换；否者视作陈旧选区清掉。
      if (range.end > range.start && caret >= range.start && caret <= range.end) {
        historyRef.current = breakEditGroup(historyRef.current)
        update(
          current.slice(0, range.start) + text + current.slice(range.end),
          range.start + text.length,
          kind,
        )
        return
      }
      if (range.end > range.start) {
        dragAnchorRef.current = null
        setComposerSelection(null)
        historyRef.current = breakEditGroup(historyRef.current)
      }
    }
    const at = caretRef.current
    update(current.slice(0, at) + text + current.slice(at), at + text.length, kind)
  }

  const moveCaretTo = (state: TextAreaState): void => {
    caretRef.current = state.caret
    setCaret(state.caret)
    if (composerSelectionRef.current !== null || dragAnchorRef.current !== null) {
      dragAnchorRef.current = null
      setComposerSelection(null)
    }
    historyRef.current = breakEditGroup(historyRef.current)
  }

  /** 有选区时按标准把光标折叠到选区左 / 右端并清选区（←→ / Ctrl+←→）。 */
  const collapseSelectionTo = (side: 'start' | 'end'): boolean => {
    const selection = composerSelectionRef.current
    if (selection === null) return false
    const range = selectionRange(valueRef.current, selection)
    if (range.end <= range.start) {
      dragAnchorRef.current = null
      setComposerSelection(null)
      historyRef.current = breakEditGroup(historyRef.current)
      return false
    }
    const target = side === 'start' ? range.start : range.end
    caretRef.current = target
    setCaret(target)
    dragAnchorRef.current = null
    setComposerSelection(null)
    historyRef.current = breakEditGroup(historyRef.current)
    return true
  }

  const clearSelectionState = (): void => {
    if (composerSelectionRef.current !== null || dragAnchorRef.current !== null) {
      dragAnchorRef.current = null
      setComposerSelection(null)
      historyRef.current = breakEditGroup(historyRef.current)
    }
  }

  /** Shift+方向 / Shift+Home/End / Ctrl+Shift+方向：保留 anchor、移动 active（E-09）。 */
  const applyKeyboardSelection = (key: TuiInputKey): void => {
    const value = valueRef.current
    const current: TextAreaState = { value, caret: caretRef.current }
    const word = key.ctrl === true || key.meta === true
    let next: number
    if (key.leftArrow === true) {
      next = word ? moveWordLeft(current).caret : moveLeft(current).caret
    } else if (key.rightArrow === true) {
      next = word ? moveWordRight(current).caret : moveRight(current).caret
    } else if (key.upArrow === true || key.downArrow === true) {
      next = verticalCaretTarget(value, current.caret, key.upArrow === true ? -1 : 1)
    } else if (key.home === true) {
      next = moveLineStart(current).caret
    } else {
      next = moveLineEnd(current).caret
    }
    const existing = composerSelectionRef.current
    const anchor = existing === null ? caretRef.current : existing.anchor
    if (next === anchor) {
      dragAnchorRef.current = null
      setComposerSelection(null)
    } else {
      const base =
        existing === null ? setSelection(null, anchor, anchor, 'char') : existing
      dragAnchorRef.current = anchor
      setComposerSelection(expandSelection(base, next))
    }
    caretRef.current = next
    setCaret(next)
    historyRef.current = breakEditGroup(historyRef.current)
  }

  /** Tab / Enter（面板开时）：把选中候选项填进输入框。 */
  const applyCompletion = (): boolean => {
    const item = completions[safeIndex]
    if (item === undefined) return false
    setHistoryIndex(-1)
    if (mention !== null) {
      const next = insertMention(valueRef.current, mention, item.insert)
      update(next.text, next.caret, 'other')
    } else if (dollarMention !== null) {
      const before = valueRef.current.slice(0, dollarMention.start)
      const next = before + item.insert + valueRef.current.slice(caretRef.current)
      update(next, before.length + item.insert.length, 'other')
    } else {
      update(item.insert, item.insert.length, 'other')
    }
    return true
  }

  /** 挂一次 paste-burst flush 定时器（到点把缓冲文本整块插入）。 */
  const scheduleBurstFlush = (): void => {
    if (flushTimerRef.current !== null) clearTimeout(flushTimerRef.current)
    const at = pasteBurstFlushAt(burstRef.current)
    if (at === null) return
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null
      const outcome = flushPasteBurst(burstRef.current, Date.now())
      burstRef.current = outcome.burst
      if ((outcome.action === 'flush' || outcome.action === 'insert') && outcome.text !== undefined && outcome.text !== '') {
        insert(outcome.text, outcome.action === 'flush' ? 'paste' : 'type')
      }
    }, Math.max(0, at - Date.now()))
    ;(flushTimerRef.current as { unref?: () => void }).unref?.()
  }

  /** 把尚未结算的 paste burst 立刻插入（非字符键/提交前调用，避免旧缓冲晚到插到后面）。 */
  const flushPendingBurst = (): void => {
    if (burstRef.current.buffer.length === 0) return
    const outcome = flushPasteBurst(burstRef.current, Date.now())
    burstRef.current = outcome.burst
    if (
      (outcome.action === 'flush' || outcome.action === 'insert') &&
      outcome.text !== undefined &&
      outcome.text !== ''
    ) {
      insert(outcome.text, outcome.action === 'flush' ? 'paste' : 'type')
    }
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
  }

  /** Ink 按键 → Vim 状态机键名。 */
  const vimTokenOf = (input: string, key: TuiInputKey): string => {
    if (key.escape) return 'Escape'
    if (key.return) return 'Enter'
    if (key.tab) return 'Tab'
    if (key.backspace) return 'Backspace'
    if (key.delete) return 'Delete'
    if (key.leftArrow) return 'ArrowLeft'
    if (key.rightArrow) return 'ArrowRight'
    if (key.upArrow) return 'ArrowUp'
    if (key.downArrow) return 'ArrowDown'
    if (key.ctrl && input.toLowerCase() === 'r') return 'Ctrl+R'
    if (input === '') return ''
    return input
  }

  /** 把 vimReduce 的结果落进 Composer 状态/撤销栈（纯 vim 状态不直接碰 React）。 */
  const applyVimResult = (result: VimReduceResult): void => {
    let nextModel = result.model
    const current: TextAreaState = { value: valueRef.current, caret: caretRef.current }
    if (result.action?.type === 'undo' || result.action?.type === 'redo') {
      const historyResult =
        result.action.type === 'undo'
          ? undo(current, historyRef.current)
          : redo(current, historyRef.current)
      historyRef.current = historyResult.history
      nextModel = historyResult.state
    } else if (result.action?.type === 'edit') {
      if (nextModel.value !== current.value || nextModel.caret !== current.caret) {
        const editKind: EditKind =
          result.action.kind === 'paste'
            ? 'paste'
            : result.action.kind === 'delete'
              ? 'delete'
              : result.action.kind === 'replace'
                ? 'other'
                : 'type'
        historyRef.current = recordEdit(historyRef.current, current, nextModel, editKind)
      }
    } else if (result.action?.type === 'yank') {
      // 只有默认寄存器影响 Ctrl+Y 的 kill buffer；命名寄存器 / 黑洞寄存器不碰默认。
      if (result.action.register === '"') killRef.current = result.action.text
    }
    if (result.action === null || result.action.type === 'yank') {
      // Vim 移动 / 模式切换 / yank 等都打断撤销合并组（E-07）。
      historyRef.current = breakEditGroup(historyRef.current)
    }
    valueRef.current = nextModel.value
    caretRef.current = nextModel.caret
    setValue(nextModel.value)
    setCaret(nextModel.caret)
    setCompletionIndex(0)
    setHistoryIndex(-1)
    vimStateRef.current = result.state
    setVimState(result.state)
    setSuppressedFor(null)
    if ((result.state.mode === 'visual' || result.state.mode === 'visual-line') && result.state.visualAnchor !== null) {
      setComposerSelection({
        anchor: result.state.visualAnchor,
        active: nextModel.caret,
        mode: result.state.mode === 'visual-line' ? 'line' : 'char',
      })
    } else {
      setComposerSelection(null)
    }
  }

  /** Ctrl+G：暂停 Ink/交还终端给 $VISUAL/$EDITOR，退出后写回（内容有变化才提示写回）。 */
  const launchExternalEditor = (): void => {
    if (externalBusyRef.current) return
    externalBusyRef.current = true
    setExternalBusy(true)
    onExternalEditorBusyChange?.(true)
    const controller = new AbortController()
    externalAbortRef.current = controller
    const caps = detectCapabilities(process.env, { isTTY: stdout?.isTTY === true })
    const run = async (): Promise<void> => {
      try {
        // 先让「外部编辑器打开中…」那一帧落到备用屏，再把终端交还给编辑器。
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        if (controller.signal.aborted) return
        const release = suspendTerminalForEditor({
          stdin: stdin as unknown as TerminalHandoffStdin,
          stdout: stdout as unknown as TerminalHandoffStdout,
          rawMode,
          supportsBracketedPaste: caps.supportsBracketedPaste,
          supportsFocusEvents: caps.supportsFocusEvents,
          supportsKittyKeyboard: caps.supportsKittyKeyboard,
        })
        try {
          const result = await openInExternalEditor({
            text: valueRef.current,
            platform: process.platform,
            env: process.env,
            signal: controller.signal,
            timeoutMs: 10 * 60_000,
          })
          if (controller.signal.aborted) return
          const outcome = externalEditorOutcome(result, valueRef.current)
          if (outcome.apply && outcome.text !== undefined) {
            update(outcome.text, outcome.text.length, 'other')
          }
          notify(outcome.notice)
        } finally {
          release()
        }
      } catch (cause: unknown) {
        if (!controller.signal.aborted) {
          notify(`外部编辑器打开失败：${cause instanceof Error ? cause.message : String(cause)}`)
        }
      } finally {
        if (externalAbortRef.current === controller) {
          externalAbortRef.current = null
          externalBusyRef.current = false
          setExternalBusy(false)
        }
        onExternalEditorBusyChange?.(false)
      }
    }
    void run()
  }

  useTuiInput((input, key) => {
    if (disabled) return
    // 焦点上报序列（DECSET 1004）：App 顶层维护 focus 状态，这里只消费、绝不当文字。
    if (focusInputKind(input) !== null) return
    // 外部编辑器占用期间不接收输入（Esc 取消），避免边等边改被回包覆盖。
    if (externalBusyRef.current) {
      if (key.escape) externalAbortRef.current?.abort()
      return
    }
    // 括弧粘贴（DECSET 2004）：Ink 把 `[200~` / 正文 / `[201~` 拆成事件广播给每个
    // useInput。这里消费起止标记并累积正文，结束时整段按粘贴插入；App 顶层在粘贴期间
    // 忽略键盘动作，避免正文里的按键触发全局快捷键或重复插入。
    if (pasteRef.current.active) {
      if (isBracketedPasteEnd(input)) {
        const raw = pasteRef.current.buffer
        pasteRef.current = { active: false, buffer: '' }
        const text = sanitizePastedText(raw)
        if (text !== '') insert(text, 'paste')
        return
      }
      const remaining = MAX_BRACKETED_PASTE_CHARS - pasteRef.current.buffer.length
      if (remaining > 0) pasteRef.current.buffer += input.slice(0, remaining)
      return
    }
    if (isBracketedPasteStart(input)) {
      flushPendingBurst()
      pasteRef.current = { active: true, buffer: '' }
      return
    }
    if (isBracketedPasteEnd(input)) return
    // 父级独占输入态（如计划反馈）：Esc 由 App 取消，Composer 不抢。
    if (escapeOwnedByParent && key.escape) return
    // SGR 鼠标事件（App 顶层已消费，这里兜底吞掉）绝不能当成打字灌进输入框。
    if (/^\[<\d+;\d+;\d+[Mm]$/.test(input)) return
    const plainChar =
      !key.ctrl &&
      !key.meta &&
      !key.tab &&
      !key.escape &&
      !key.return &&
      !key.backspace &&
      !key.delete &&
      !key.leftArrow &&
      !key.rightArrow &&
      !key.upArrow &&
      !key.downArrow &&
      !key.pageUp &&
      !key.pageDown &&
      !key.home &&
      !key.end &&
      input !== '' &&
      !input.includes('\r') &&
      !input.includes('\n')
    if (!plainChar) flushPendingBurst()
    const keyAction = routeKey(effectiveKeymap, 'composer', input, key)

    // 反向历史搜索（Ctrl+R）：独占按键，Enter 采纳、Esc 还原草稿、Ctrl+R 循环匹配。
    if (historySearch !== null) {
      if (keyAction === 'composer.historySearch') {
        setHistorySearch((current) => (current === null ? current : cycleMatch(current, key.shift ? -1 : 1)))
        return
      }
      if (key.escape || keyAction === 'composer.cancel') {
        const result = cancelHistorySearch(historySearch)
        valueRef.current = result.value
        caretRef.current = result.value.length
        setValue(result.value)
        setCaret(result.value.length)
        setHistorySearch(null)
        return
      }
      if (keyAction === 'composer.submit' || key.return) {
        const result = acceptHistorySearch(historySearch)
        setHistorySearch(null)
        if (result.value !== '') update(result.value, result.value.length, 'other')
        return
      }
      if (key.backspace || key.delete) {
        setHistorySearch((current) =>
          current === null
            ? current
            : updateQuery(
                current,
                deleteBackward({ value: current.query, caret: current.query.length }).value,
              ),
        )
        return
      }
      if (!key.ctrl && !key.meta) {
        const printable = input.replace(/[\r\n\t]+/g, '')
        if (printable !== '') {
          setHistorySearch((current) =>
            current === null ? current : updateQuery(current, current.query + printable),
          )
        }
      }
      return
    }

    if (keyAction === 'composer.externalEditor') {
      launchExternalEditor()
      return
    }
    // `?` 空草稿帮助走键位表的 chat.help（可被 /keymap set 覆盖），不再硬编码 '?'。
    if (
      onHelp !== undefined &&
      valueRef.current === '' &&
      !panelOpen &&
      routeKey(effectiveKeymap, 'chat', input, key) === 'chat.help'
    ) {
      onHelp()
      return
    }
    // Esc 优先清输入框选区（Vim visual 交状态机处理）。
    if (
      key.escape &&
      !panelOpen &&
      composerSelectionRef.current !== null &&
      !(vimMode && vimState.mode !== 'insert')
    ) {
      clearSelectionState()
      return
    }
    // Vim 模式：normal / visual / replace 全部交状态机；insert 态保留通用编辑/补全/历史。
    if (vimMode && vimState.mode !== 'insert') {
      // 带 Ctrl/Alt(Meta) 的组合键归 App 全局键位路由（Alt+M/V/B/E/X/S、Ctrl+F/O 等），
      // 只放行 Vim 自己的 Ctrl+R 重做；Shift+方向/Home/End 留给 App 的转录选区。
      const shiftSelect =
        key.shift === true &&
        (key.leftArrow === true ||
          key.rightArrow === true ||
          key.upArrow === true ||
          key.downArrow === true ||
          key.home === true ||
          key.end === true)
      const ctrlOrMeta = (key.ctrl === true || key.meta === true) && key.escape !== true
      const vimCtrlR = key.ctrl === true && key.meta !== true && input.toLowerCase() === 'r'
      if (shiftSelect || (ctrlOrMeta && !vimCtrlR)) return
      // 终端整块送入的多字素文本（无括弧粘贴的粘贴 / IME 提交）：整段插入，不能逐字符
      // 当 normal 命令执行（粘贴 `dd` 不该删行、粘贴 `u` 不该撤销）。
      if (
        !key.ctrl &&
        !key.meta &&
        !key.escape &&
        !key.return &&
        !key.tab &&
        !key.backspace &&
        !key.delete &&
        !key.leftArrow &&
        !key.rightArrow &&
        !key.upArrow &&
        !key.downArrow &&
        !key.pageUp &&
        !key.pageDown &&
        !key.home &&
        !key.end &&
        input !== '' &&
        (input.includes('\n') || Array.from(input).length > 1)
      ) {
        const pasted = sanitizePastedText(input)
        if (pasted !== '') insert(pasted, 'paste')
        return
      }
      let token = vimTokenOf(input, key)
      // 方向键/Home/End 在 normal/visual 映射到 Vim motion（replace 保持原键交状态机）。
      if (vimState.mode !== 'replace') {
        if (key.leftArrow) token = 'h'
        else if (key.rightArrow) token = 'l'
        else if (key.upArrow) token = 'k'
        else if (key.downArrow) token = 'j'
        else if (key.home) token = '0'
        else if (key.end) token = '$'
      }
      if (token !== '') {
        const special =
          token === 'Escape' ||
          token === 'Enter' ||
          token === 'Tab' ||
          token === 'Backspace' ||
          token === 'Delete' ||
          token === 'Ctrl+R' ||
          token.startsWith('Arrow')
        const keys = !special && Array.from(token).length > 1 ? Array.from(token) : [token]
        for (const one of keys) {
          applyVimResult(
            vimReduce(vimStateRef.current, one, {
              value: valueRef.current,
              caret: caretRef.current,
            }),
          )
        }
      }
      return
    }
    if (vimMode && key.escape && !panelOpen) {
      applyVimResult(vimReduce(vimStateRef.current, 'Escape', { value: valueRef.current, caret: caretRef.current }))
      return
    }
    // 草稿非空时的键盘选区（Shift+方向 / Home / End / Ctrl+Shift+方向）：保留 anchor 移动 active。
    if (
      !panelOpen &&
      key.shift === true &&
      (key.leftArrow === true ||
        key.rightArrow === true ||
        key.upArrow === true ||
        key.downArrow === true ||
        key.home === true ||
        key.end === true)
    ) {
      applyKeyboardSelection(key)
      return
    }
    // Ctrl+R 打开历史搜索（空白/任意草稿都能开；Esc 还原草稿）。
    if (keyAction === 'composer.historySearch') {
      setHistorySearch(createHistorySearch(history, valueRef.current))
      return
    }
    // 撤销 / 重做（Ctrl+Z / Ctrl+Shift+Z），Ctrl+Y 粘贴最近一次 kill。
    if (keyAction === 'composer.undo') {
      const current: TextAreaState = { value: valueRef.current, caret: caretRef.current }
      const result = undo(current, historyRef.current)
      historyRef.current = result.history
      valueRef.current = result.state.value
      caretRef.current = result.state.caret
      setValue(result.state.value)
      setCaret(result.state.caret)
      setCompletionIndex(0)
      dragAnchorRef.current = null
      setComposerSelection(null)
      return
    }
    if (keyAction === 'composer.redo') {
      const current: TextAreaState = { value: valueRef.current, caret: caretRef.current }
      const result = redo(current, historyRef.current)
      historyRef.current = result.history
      valueRef.current = result.state.value
      caretRef.current = result.state.caret
      setValue(result.state.value)
      setCaret(result.state.caret)
      setCompletionIndex(0)
      dragAnchorRef.current = null
      setComposerSelection(null)
      return
    }
    if (keyAction === 'composer.yank') {
      if (killRef.current !== '') {
        insert(killRef.current, 'paste')
      }
      return
    }

    // 补全面板打开时，导航键归面板（不与历史翻阅冲突）
    if (panelOpen) {
      if (key.upArrow) {
        setCompletionIndex((current) => Math.max(0, Math.min(current, completions.length - 1) - 1))
        return
      }
      if (key.downArrow) {
        setCompletionIndex((current) =>
          Math.min(completions.length - 1, Math.min(current, completions.length - 1) + 1),
        )
        return
      }
      if (keyAction === 'composer.complete' || key.tab) {
        applyCompletion()
        return
      }
      if (keyAction === 'composer.cancel' || key.escape) {
        setSuppressedFor(valueRef.current)
        return
      }
      if (keyAction === 'composer.submit') {
        // @ 提及：Enter 采纳候选；命令/模型：Enter 采纳（唯一前缀展开在下面统一做）。
        if (mention !== null) {
          applyCompletion()
          return
        }
      }
    }

    if (keyAction === 'composer.submit') {
      // paste burst 的 Enter 抑制：粘贴后极短窗口内的回车不提交（文本先冲出）。
      const burstOutcome = observePasteKey(burstRef.current, { now: Date.now(), isReturn: true })
      burstRef.current = burstOutcome.burst
      if (burstOutcome.action === 'suppressEnter') {
        if (burstOutcome.text !== undefined && burstOutcome.text !== '') insert(burstOutcome.text, 'paste')
        scheduleBurstFlush()
        return
      }
      if (burstOutcome.text !== undefined && burstOutcome.text !== '') {
        insert(burstOutcome.text, burstOutcome.action === 'flush' ? 'paste' : 'type')
      }
      if (panelOpen && mention !== null) return // 上面已处理
      // 面板打开时 Enter 采用当前选中项（`/mo`+Enter → `/model `），否则按前缀展开。
      const typed = valueRef.current.trim()
      const chosen = panelOpen ? completions[safeIndex]?.insert : undefined
      const text = expandCommand((chosen ?? typed).trim())
      if (text === '') return
      // 要收输入的命令（`/review`）：回车只补成 `/review ` 并停手，让用户在框里写要求；
      // 再按一次回车才带着写好的要求提交。走 update 是为了顺带把补全面板选中项归零。
      const claim = inputClaimOf(text)
      if (claim !== null) {
        update(claim.insert, claim.insert.length, 'other')
        return
      }
      const attachmentMeta = attachments?.map((att) => ({ kind: 'image', name: att.name, path: att.path }))
      richHistoryRef.current = recordRichEntry(
        richHistoryRef.current ?? [],
        {
          text,
          ...(attachmentMeta !== undefined && attachmentMeta.length > 0 ? { attachments: attachmentMeta } : {}),
          ...(draftKey === undefined ? {} : { sessionKey: draftKey }),
        },
        { ...(draftKey === undefined ? {} : { sessionKey: draftKey }) },
      )
      setHistory((previous) => recordHistory(previous, text))
      setHistoryIndex(-1)
      setSuppressedFor(null)
      update('', 0, 'submit')
      historyRef.current = createTextAreaHistory()
      burstRef.current = createPasteBurst()
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      if (draftKey !== undefined) saveDraft(draftKey, '')
      onSubmit(text)
      return
    }
    // 换行：Shift+Enter 或 Ctrl+J（ink 把 Shift+Enter 交成 key.return + key.shift）。
    if (keyAction === 'composer.newline') {
      insert('\n', 'type')
      return
    }
    if (keyAction === 'composer.deleteBackward' || keyAction === 'composer.deleteForward') {
      const forward = keyAction === 'composer.deleteForward'
      const activeSelection = composerSelectionRef.current
      if (activeSelection !== null) {
        const range = selectionRange(valueRef.current, activeSelection)
        const caret = caretRef.current
        if (range.end > range.start && caret >= range.start && caret <= range.end) {
          update(
            valueRef.current.slice(0, range.start) + valueRef.current.slice(range.end),
            range.start,
            'delete',
            { group: 'selectionDelete' },
          )
          return
        }
        if (range.end > range.start) {
          // 陈旧选区（caret 已被移到别处）：清掉再按普通退格走。
          dragAnchorRef.current = null
          setComposerSelection(null)
          historyRef.current = breakEditGroup(historyRef.current)
        }
      }
      const state: TextAreaState = { value: valueRef.current, caret: caretRef.current }
      const next = forward ? deleteForward(state) : deleteBackward(state)
      if (next.value !== state.value || next.caret !== state.caret) {
        update(next.value, next.caret, 'delete', {
          group: forward ? 'deleteForward' : 'deleteBackward',
        })
      }
      return
    }
    if (keyAction === 'composer.moveLeft') {
      if (collapseSelectionTo('start')) return
      moveCaretTo(moveLeft({ value: valueRef.current, caret: caretRef.current }))
      return
    }
    if (keyAction === 'composer.moveRight') {
      if (collapseSelectionTo('end')) return
      moveCaretTo(moveRight({ value: valueRef.current, caret: caretRef.current }))
      return
    }
    if (keyAction === 'composer.moveWordLeft') {
      if (collapseSelectionTo('start')) return
      moveCaretTo(moveWordLeft({ value: valueRef.current, caret: caretRef.current }))
      return
    }
    if (keyAction === 'composer.moveWordRight') {
      if (collapseSelectionTo('end')) return
      moveCaretTo(moveWordRight({ value: valueRef.current, caret: caretRef.current }))
      return
    }
    if (keyAction === 'composer.lineStart') {
      moveCaretTo(moveLineStart({ value: valueRef.current, caret: caretRef.current }))
      return
    }
    if (keyAction === 'composer.lineEnd') {
      moveCaretTo(moveLineEnd({ value: valueRef.current, caret: caretRef.current }))
      return
    }
    if (keyAction === 'composer.killToLineStart') {
      const result = killToStart({ value: valueRef.current, caret: caretRef.current })
      killRef.current = result.killed
      update(result.state.value, result.state.caret, 'delete', { group: 'killBackward' })
      return
    }
    if (keyAction === 'composer.killToLineEnd') {
      const result = killToEnd({ value: valueRef.current, caret: caretRef.current })
      killRef.current = result.killed
      update(result.state.value, result.state.caret, 'delete', { group: 'killForward' })
      return
    }
    if (keyAction === 'composer.killWordBack') {
      const result = killWordBack({ value: valueRef.current, caret: caretRef.current })
      killRef.current = result.killed
      update(result.state.value, result.state.caret, 'delete', { group: 'killBackward' })
      return
    }
    if (keyAction === 'composer.historyPrev' && valueRef.current === '' && history.length > 0) {
      const next = historyIndex < 0 ? 0 : Math.min(historyIndex + 1, history.length - 1)
      setHistoryIndex(next)
      const recalled = history[next] ?? ''
      update(recalled, recalled.length, 'other')
      return
    }
    if (keyAction === 'composer.historyNext' && historyIndex >= 0) {
      const next = historyIndex - 1
      setHistoryIndex(next)
      const recalled = next < 0 ? '' : history[next] ?? ''
      update(recalled, recalled.length, 'other')
      return
    }
    if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) return
    if (key.tab || key.escape) return
    if (key.ctrl || key.meta) return
    // 粘贴整段 / 单字符统一交 paste burst（retro 缓冲与批量文本按到达顺序合并，emoji 按字素判）。
    const printable = input.includes('\n') ? input.replace(/\r/g, '') : input.replace(/[\r\n]+/g, '')
    if (printable !== '') {
      setHistoryIndex(-1)
      const outcome = observePasteKey(burstRef.current, { input: printable, now: Date.now() })
      burstRef.current = outcome.burst
      if ((outcome.action === 'insert' || outcome.action === 'flush') && outcome.text !== undefined) {
        insert(outcome.text, outcome.action === 'flush' ? 'paste' : 'type')
      } else if (outcome.action === 'defer') scheduleBurstFlush()
    }
  })

  return (
    <Box flexDirection="column" gap={GAP.none} width={width}>
      {panelOpen ? (
        <SuggestionCard
          title={`${panelKind} · 共 ${completions.length} 项`}
          rows={panelRows}
          columns={width}
          {...(panelFooter === '' ? {} : { footer: panelFooter })}
        />
      ) : null}
      {attachments !== undefined && attachments.length > 0 ? (
        <Box gap={PAD.field} flexWrap="wrap">
          {attachments.map((att) => (
            <AttachmentChip
              key={att.id}
              att={att}
              onRemove={onRemoveAttachment}
              onPreview={onPreviewAttachment}
              registerClick={registerClick}
            />
          ))}
        </Box>
      ) : null}
      {historySearch !== null ? (
        <Box>
          <Text color={ACCENT}>反向搜索：</Text>
          <Text {...TEXT.body}>{historySearch.query === '' ? '（输入关键词）' : historySearch.query}</Text>
          <Text {...TEXT.secondary}>
            {' · '}
            {historySearch.matches.length} 匹配
            {historySearch.selectedIndex >= 0 ? ` · ${historySearch.selectedIndex + 1}/${historySearch.matches.length}` : ''}
            {' · '}
            {historySearch.preview.replace(/\s+/g, ' ').slice(0, 80)}
          </Text>
        </Box>
      ) : null}
      <Box ref={inputBoxRef} borderStyle="round" borderColor={frameColor} paddingX={PAD.inline}>
        {onOpenSessions !== undefined ? (
          <Box ref={homeRef}>
            <Text {...TEXT.secondary}>⌸ </Text>
          </Box>
        ) : null}
        {vimMode ? <Text {...TEXT.secondary}>{vimPrefix}</Text> : null}
        {externalBusy ? <Text {...TEXT.secondary}>{externalPrefix}</Text> : null}
        <Text color={working && !disabled ? BORDER.frame : ACCENT}>
          ❯{' '}
        </Text>
        {value === '' && placeholder !== undefined ? (
          <Text {...TEXT.secondary}>{placeholder}</Text>
        ) : (
          <Text {...TEXT.body}>
            {(() => {
              if (composerSelection === null) return visibleValue
              const range = selectionRange(value, composerSelection)
              if (range.end <= range.start) return visibleValue
              const start = Math.max(0, Math.max(range.start, displayStartOffset) - displayStartOffset)
              const end = Math.max(start, Math.min(visibleValue.length, Math.min(range.end, displayEndOffset) - displayStartOffset))
              if (end <= start) return visibleValue
              return (
                <>
                  {visibleValue.slice(0, start)}
                  <Text inverse>{visibleValue.slice(start, end)}</Text>
                  {visibleValue.slice(end)}
                </>
              )
            })()}
          </Text>
        )}
      </Box>
      {footerHint === undefined ? null : (
        <Text {...TEXT.secondary} wrap="truncate-end">
          {footerHint}
        </Text>
      )}
      {footerExtras === undefined || footerExtras === null ? null : footerExtras}
    </Box>
  )
}
