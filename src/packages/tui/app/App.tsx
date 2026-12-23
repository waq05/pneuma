/**
 * 顶层界面：快照订阅（useSyncExternalStore）+ 键盘路由 + 鼠标层 + 恒定帧布局。
 *
 * 布局（0.6.56）：根盒高度恒为「终端行数 − 1」并 overflow hidden——ink 的帧写带尾随
 * 换行，帧高一旦随内容变化终端就会滚动（「↑↓ 跳回底部」的根源）；固定帧之后任何
 * 状态下重绘都从屏顶原位擦写、零滚动。聊天区是 flexGrow 的滚动视口：底对齐、老的
 * 条目从顶上裁掉（只丢历史不丢最新），滚轮 / PgUp·PgDn 以条为单位回看，滚动时在
 * 输入框上方挂一条可点击的「回到底部」提示；选择器与模型浮层独占整屏、列表行与
 * 屏幕行一一对应，点击即命中。
 *
 * 键盘优先级：Ctrl+C（打断/退出）→ 审批卡（四档）→ 提问卡（模态作答）→ 计划反馈
 * 输入 → 计划评审卡（批准/拒绝/带反馈）→ 图片预览浮层 → 子代理浮层 → 回看浮层
 * （Ctrl+O）→ 会话选择器 → 模型/模式/技能浮层 → Esc（打断 / 双击撤回上一轮）→ PgUp/PgDn
 * 滚动 → Ctrl+O/Ctrl+T → 其余交给 Composer（↑↓ 在输入框里仍是历史回忆，对齐
 * dsh-TUI）。
 *
 * 鼠标（0.6.56）：进程存活期间开启 SGR 跟踪（DECSET 1000+1006），卸载时关闭。
 * ink 的按键解析不认识 SGR 序列，剥掉 ESC 头后以 `'[<b;x;yM|m'` 原样进 useInput——
 * 在最顶层拦截：滚轮按状态路由（浮层/聊天/两个选择器）；左键点击派发给命中区注册表
 * （卡片页脚按钮、提问选项、回底提示条、附件芯片、后台芯片、图片行——组件用 yoga
 * 绝对行自报几何，见 click.ts），列表则用构造行号直接映射。跟踪开着时终端原生选区
 * 要走 Shift+拖拽，全终端 TUI 通例。
 *
 * 光标停靠（0.6.57）：App 包一层 stdout.write，帧（含 `\x1b[2K`）写完追加一条
 * CUP 把物理光标送回 Composer 声明的 caret（cursor.ts）——Windows Terminal 的
 * IME 拼音预览因此画在输入框里；无声明时隐藏光标。
 *
 * @module dsc-tui/app/App
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { allowedWorkspaceRoots } from '@pneuma/runtime/core/config.js'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Box, Text, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX, ReactNode } from 'react'
import type {
  ArchivedSessionView,
  DscRuntime,
  ManagedWorktreeView,
  ModelConfigView,
  MotionPrefsView,
  SessionSummary,
  SettingsField,
  SettingsSectionView,
  SettingsValue,
  SettingsValues,
  StatusBarPrefsView,
  TranscriptEntry,
  UiCollapseTiming,
  UiFoldedReplies,
  UiProcessFold,
  UsageStatsView,
} from '@pneuma/runtime/contract.js'
import { DEFAULT_MOTION_PREFS, DEFAULT_STATUS_BAR_PREFS, normalizeMotionPrefs, normalizeStatusBarPrefs } from '@pneuma/runtime/contract.js'
// 命令派发口由宿主注入（依赖方向：终端界面在 tui 包内，不能反过来 import 命令功能包）。
import type { CommandContext } from '@pneuma/runtime/services/types.js'
import { AGENTS_OVERLAY_CHROME_ROWS, AgentsOverlay, buildAgentRows, type AgentsPrompt } from './AgentsOverlay.js'
import { absoluteLeft, absoluteTop, measuredHeight, measuredWidth, useClickRegion, type ClickEntry, type RegisterClick } from './click.js'
import { ApprovalCard, APPROVAL_CONTENT_WINDOW, approvalContentHeight, type ApprovalAction } from './ApprovalCard.js'
import { AskCard, SKIPPED_ANSWER, unansweredQuestions, withAskNote, type AskNotes } from './AskCard.js'
import { useTick } from './ticker.js'
import { cleanupClipboardTempFile, readClipboardImage, type ClipboardResult } from './clipboard-image.js'
import { ChatView } from './ChatView.js'
import { Composer, PANEL_RESERVE_ROWS, type ComposerAttachment, type DirLister } from './Composer.js'
import { renderImageBlock, type ImageSource } from './image-blocks.js'
import { HINT } from './keymap.js'
import { copyText } from './clipboard.js'
import { linkOpenPolicy, openLink } from './links.js'
import { ModelPicker } from './ModelPicker.js'
import { parseMouse } from './mouse.js'
import { PlanReviewCard, type PlanAction } from './PlanReviewCard.js'
import { clearPointer, publishPointer } from './pointer.js'
import { PresetPicker } from './PresetPicker.js'
import { PreviewOverlay } from './PreviewOverlay.js'
import { SessionPicker } from './SessionPicker.js'
import { previewPageOfEntries } from './session-preview.js'
import { SETTINGS_CHROME, SETTINGS_LIST_TOP, SettingsOverlay } from './SettingsOverlay.js'
import { SkillsPicker } from './SkillsPicker.js'
import { TRANSCRIPT_CHROME, TranscriptOverlay } from './TranscriptOverlay.js'
import type { TranscriptViewportApi } from './TranscriptViewport.js'
import { useCoalescedSnapshot } from './snapshot-subscribe.js'
import {
  buildSettingsRows,
  checksSelected,
  filterSettingsRows,
  focusableRows,
  isFocusableRow,
  settingsWindowStart,
  tableRecordsOf,
  type SettingsGroupRef,
  type SettingsRow,
} from './settings-model.js'
import { filterItems, listMoveIndex } from './list-selection.js'
import { shortId, StatusBar, type StatusBarLayout } from './StatusBar.js'
import { StatusCard, statusCardLines } from './StatusCard.js'
import { ActivityLine, type ActivityLineStatus } from './ActivityLine.js'
import { RAIL_MIN_COLUMNS, RAIL_WIDTH } from './scroll-model.js'
import { QueueStrip } from './QueueStrip.js'
import { SearchBar } from './SearchBar.js'
import {
  SideAskOverlay,
  sideAskContentWidth,
  sideAskLines,
  sideAskViewportLines,
  type SideAskState,
} from './SideAskOverlay.js'
import { MAX_PROTOCOL_BYTES, detectImageProtocol, resolveImageRenderer } from './image-protocol.js'
import { decodePngToRgba } from './png-decode.js'
import { UsageOverlay, usageCardLines } from './UsageOverlay.js'
import { WorktreeOverlay, worktreeActiveSessions, worktreeDeleteAllowed, worktreeDeleteNeedsForce } from './WorktreeOverlay.js'
import { stepMatch, type SearchMatch } from './transcript-search.js'
import { createSearchPager } from './transcript-search-pager.js'
import { TaskStrips } from './TaskStrips.js'
import { Home } from './Home.js'
import { modelSetupOf, type ModelSetupKind } from './model-setup.js'
import { displayTextOf } from './error-humanize.js'
import { KEYS } from './keymap.js'
import { extractImages, readImageAsDataUrl } from './attach.js'
import { ACCENT, BORDER, GAP, PAD, PALETTE, STATUS_COLOR, TEXT, activeTheme, applyTheme, setThemeColorLevel } from './theme.js'
import { detectColorLevel, pointerShapeSequence } from './terminal-enhancements.js'
import { detectAmbiguousWide } from './text-direction.js'
import { setAmbiguousWidthMode } from './display-width.js'
import { listThemes, normalizeThemeName, setCustomThemes, TUI_THEMES } from './theme-presets.js'
import { parseThemeJson, resolveAutoTheme, serializeTheme } from './theme-io.js'
import { buildFooterHints } from './footer-hints.js'
import { createReadingStore, type ReadingStore } from './reading-position.js'
import type { ScrollAnchor } from './scroll-model.js'
import {
  normalizeStatusLineConfig,
  readStatusLinePrefs,
  runStatusProvider,
  STATUS_SEGMENT_ALIASES,
  statusLinePrefsPatch,
} from './statusline-config.js'
import { readTuiPrefs, saveTuiPrefs } from './tui-prefs.js'
import { buildKeymap } from './keybinding-model.js'
import { routeKey } from './key-router.js'
import { reduceCopyMode, startCopyMode, type CopyModeState } from './transcript-vim.js'
import { KeymapOverlay, keymapRows } from './KeymapOverlay.js'
import { ThemePicker } from './ThemePicker.js'
import {
  bracketedPasteDisable,
  bracketedPasteEnable,
  detectCapabilities,
  focusDisable,
  focusEnable,
  mouseDisable,
  mouseEnable,
} from './capabilities.js'
import { notifyTerminal } from './notifications.js'
import { createTitleRenderer, type TitleController } from './terminal-title.js'
import { focusInputKind, isBracketedPasteEnd, isBracketedPasteStart } from './terminal-input.js'
import { useTuiInput } from './use-tui-input.js'
import { backspaceGrapheme } from './textarea-model.js'

/** 双击 Ctrl+C 的判定窗口。 */
const EXIT_WINDOW_MS = 2000
/** 双击 Esc 撤回上一轮的判定窗口（对齐 dsh 的 3 秒）。 */
const REWIND_WINDOW_MS = 3000
/** ask 插件默认等用户作答的上限（`src/packages/ask/index.ts` DEFAULT_WAIT_MS = 15 分钟）。 */
const ASK_DEFAULT_WAIT_MS = 900_000
/** 稳定的空条目表（避免 `agentEntries ?? []` 每次渲染换引用导致搜索 effect 反复重启）。 */
const EMPTY_ENTRIES: TranscriptEntry[] = []
/** 记录表文本列的 `pattern` 校验：正则写坏了按通过处理（最终校验在宿主 save）。 */
const matchesSettingsPattern = (pattern: string, value: string): boolean => {
  try {
    return new RegExp(pattern).test(value)
  } catch {
    return true
  }
}
/** 子代理转录跟活的节流：队友在写的时候最多每 400ms 重放一次它的运行记录。 */
const PEEK_REFRESH_MS = 400
/** 子代理只读转录的提示行（比主回看多一句「只读」）。 */
const PEEK_HINT = HINT.peek
/**
 * 首页 Tips 行：键名一律从 keymap 取（改键位时这行跟着变），与旧的欢迎页那两行
 * 提示同源；首页只留这一条常驻，`@` 提文件/多行输入这类说明交给 `/help`。
 */
const HOME_TIPS = `/help 看命令 · 双击 ${KEYS.escape} 撤回上一轮 · ${KEYS.transcript} 回看全文 · ${KEYS.thinking} 展开思考 · ${KEYS.paste} 贴图`
/** 首页输入框的占位提示（对齐 dsh 落地页的「说点什么」口吻）。 */
const HOME_PLACEHOLDER = '说点什么，或输入 / 看命令…'
/**
 * 空会话里 system 条目的上限：启动期只写几条横幅（迁移说明 / 启动提示 / 会话横幅 /
 * 远程待命…）。超过这个数说明是 resume/重放回来的历史，哪怕全是 system 注记也不该当首页。
 */
const STARTUP_ENTRY_BUDGET = 8
/** 选择器框的固定行数：上下边框 2 + 标题 1 + 筛选行 1 + 提示行 1（改名行与提示行 1:1 互换）。 */
const PICKER_CHROME = 5

/** 工作区显示名：最后一段路径（dsh 会话总管的 rail 同款；盘根/空目录给兜底文案）。 */
const workspaceLabel = (cwd: string): string => {
  if (cwd === '') return '(无目录)'
  const base = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? cwd
  return base === '' ? cwd : base
}

/**
 * 「已离开最新」提示条（0.6.59 对齐 dsh 的 pill）：蓝底深字，整枚可点回底。
 *
 * **浮在转录区最后一行上、不占净高度**（`marginTop={-1}` 把它从页脚里"借"的那一行还回去）：
 * 占一行会让聊天区高度随它出现/消失变化——刻度栏每滚一下就上下挪一行、滚回底部还差一行
 * 到不了（两处都是用户报障）。负 margin 让页脚总高与没有胶囊时**完全相同**，而胶囊照旧
 * 画在输入框上方那一行（ink 6.8 的 Box 没有 `bottom`/`top`，absolute 定位放不到底部）。
 *
 * **靠右**（本批改的）：原先贴左，它盖住的正是每一行的**行首**——回看时最要紧的那一列。
 * 右缘留出 `RAIL_WIDTH` 列，正好把刻度列让开（胶囊出现时人正在回看，刻度列正是要看的东西）。
 */
function TailIndicator({
  hidden,
  unseen,
  onJump,
  registerClick,
}: {
  hidden: number
  /** 阅读期间来了新内容（流式增量 / 新条目）：胶囊显示「新活动」。 */
  unseen?: boolean
  onJump: () => void
  registerClick: RegisterClick | undefined
}): JSX.Element {
  const ref = useRef<DOMElement | null>(null)
  useClickRegion(ref, registerClick, (col, row, top, height) => {
    if (row < top || row >= top + height) return false
    onJump()
    return true
  })
  return (
    <Box ref={ref} marginTop={-1} paddingRight={RAIL_WIDTH} justifyContent="flex-end">
      <Text backgroundColor={PALETTE.pillBg} color={PALETTE.pillText} bold>
        {HINT.backToBottom}
        {unseen === true ? ' · 新活动' : hidden > 99 ? ` · ${hidden} 条新` : ''}
        {' '}
      </Text>
    </Box>
  )
}

/** 读取预览图片协议的原始字节（本地路径 / data URL；超上限返回 null 回退字符画）。 */
function readPreviewImageBytes(source: ImageSource): Uint8Array | null {
  try {
    if (source.path !== undefined) {
      if (statSync(source.path).size > MAX_PROTOCOL_BYTES) return null
      return readFileSync(source.path)
    }
    if (source.dataUrl !== undefined) {
      const comma = source.dataUrl.indexOf(',')
      if (comma < 0) return null
      const payload = source.dataUrl.slice(comma + 1)
      // 先按 base64 长度估算，避免超限大字符串先分配巨量 Buffer 再判断。
      if (payload.length > Math.ceil((MAX_PROTOCOL_BYTES * 4) / 3) + 8) return null
      const raw = Buffer.from(payload, 'base64')
      return raw.byteLength > MAX_PROTOCOL_BYTES ? null : raw
    }
  } catch {
    return null
  }
  return null
}

/** 会话阅读位置/书签存档路径（TUI 私有，落在 DSC_HOME）。 */
function readingFilePath(): string {
  return join(process.env.DSC_HOME ?? join(homedir(), '.dsc'), 'tui-reading.json')
}

/** 安装/刷新运行期自定义主题（序列化 JSON 字符串 → 解析成功才登记）。 */
function installCustomThemes(serialized: readonly string[] | undefined): void {
  const themes = []
  for (const text of serialized ?? []) {
    const result = parseThemeJson(text)
    if (result.ok) themes.push(result.theme)
  }
  setCustomThemes(themes)
}

export function App({
  runtime,
  clipboardReader,
  imageRenderer,
  tuiNoticeExtras,
  tuiStatusBarExtras,
  tuiComposerFooterExtras,
  tuiToolCardExtras,
  tuiActivityExtras,
  tuiTranscriptRowExtras,
  snapshotMs,
  dispatchCommand,
  rawMode = false,
  draftsEnabled = false,
  clipboardCopier,
}: {
  runtime: DscRuntime
  /** 剪贴板读取（测试注入口；省略用 PowerShell 真实现）。 */
  clipboardReader?: () => Promise<ClipboardResult>
  /** 图片→半块字符画渲染（测试注入口；省略用 PowerShell 真实现）。 */
  imageRenderer?: typeof renderImageBlock
  /** 界面插件贡献的通知区扩展块（阶段 6；终端插件装载后传入，测试不传就没有这一块）。 */
  tuiNoticeExtras?: ReactNode
  /** 插件槽位：状态栏/输入框页脚/工具卡/活动行/转录行扩展（宿主传入；测试不传）。 */
  tuiStatusBarExtras?: ReactNode
  tuiComposerFooterExtras?: ReactNode
  tuiToolCardExtras?: (entry: TranscriptEntry) => ReactNode
  tuiActivityExtras?: ReactNode
  tuiTranscriptRowExtras?: (entry: TranscriptEntry) => ReactNode
  /** 快照合并窗口（测试注入口：0 = 直通，用来在同一场里量「不合并会怎样」）。 */
  snapshotMs?: number
  /**
   * 命令派发口：宿主把命令插件的 `ctx.commands.run` 传进来。
   * 不传（脱开插件跑的探针）= 命令一律不执行，与旧版模块级单例为空时返回 false 一致。
   */
  dispatchCommand?: (input: string, runtime: DscRuntime, ui: CommandContext) => boolean
  /** inline/raw 转录模式（不进备用屏）：不再捕获鼠标，把原生选区/滚动还给终端。 */
  rawMode?: boolean
  /** 会话草稿持久化开关（宿主 index.ts 打开；测试直挂 App 时默认关，避免共享临时 HOME 串草稿）。 */
  draftsEnabled?: boolean
  /** 剪贴板注入点（测试用；省略走 clipboard.ts + 平台命令/OSC 52）。 */
  clipboardCopier?: (text: string) => Promise<{ ok: boolean; method?: string; error?: string }>
}): JSX.Element {
  // 命令派发：宿主注入了就用它；脱开插件跑的探针没有这一口，命令一律当「不是命令」。
  const dispatch = dispatchCommand ?? ((): boolean => false)
  // 快照通知合并（见 snapshot-subscribe 的头注）：上游是同步的「每个 delta 一次」，
  // 直接喂给 useSyncExternalStore 就是每个 delta 一次全树 reconcile——开队友就卡在那。
  const store = useCoalescedSnapshot(runtime, snapshotMs)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const approval = snapshot.surfaces.pendingApproval
  const question = snapshot.surfaces.pendingQuestion
  const plan = snapshot.surfaces.pendingPlan
  const { stdout } = useStdout()
  const capabilities = useMemo(
    () =>
      detectCapabilities(process.env, {
        isTTY: stdout?.isTTY === true,
        ...(stdout?.columns === undefined ? {} : { columns: stdout.columns }),
        ...(stdout?.rows === undefined ? {} : { rows: stdout.rows }),
        ...(process.env.DSC_REDUCED_MOTION === '1' || process.argv.includes('--no-motion')
          ? { reducedMotion: true }
          : {}),
      }),
    [stdout, stdout?.columns, stdout?.rows],
  )
  /** 终端焦点（focus tracking 1004 事件更新；通知按失焦条件过滤）。 */
  const focusedRef = useRef(false)
  /** Composer 的 Esc 归属回执（单一入口：Composer 消费 Esc 时 App 不重复处理）。 */
  const composerEscapeClaimRef = useRef<(() => boolean) | null>(null)
  /** 外部编辑器占用期间 App 忽略全部按键（终端已交还给编辑器）。 */
  const externalEditorBusyRef = useRef(false)
  const handleExternalEditorBusyChange = useCallback((busy: boolean): void => {
    externalEditorBusyRef.current = busy
  }, [])
  /** 括弧粘贴期间 App 顶层忽略按键（正文由 Composer 累积并整段插入）。 */
  const bracketedPasteRef = useRef(false)
  const titleRef = useRef<TitleController | null>(null)
  const [picker, setPicker] = useState(false)
  const [pickerIndex, setPickerIndex] = useState(0)
  const [expandThinking, setExpandThinking] = useState(false)
  /**
   * 工具卡展开覆盖（id → 是否展开；缺省跟 prefs.ui.toolDefaultOpen）。持有在 App 而不是
   * 卡片自己：卡片滚出窗口切片会卸载重挂，状态在 App 里才「展开过的还是展开着」；
   * 聊天区与回看浮层也共用同一份。
   */
  const [toolOverrides, setToolOverrides] = useState<ReadonlyMap<number, boolean>>(new Map())
  const [toolDefaultOpen, setToolDefaultOpen] = useState(false)
  /**
   * 每块思考的独立展开覆盖（id → 是否展开）：缺省跟全局 `expandThinking`；
   * 点思考块切换，换会话清空（id 作用域跟着会话走）。
   */
  const [thinkingOverrides, setThinkingOverrides] = useState<ReadonlyMap<number, boolean>>(new Map())
  const toggleThinking = useCallback(
    (id: number) => {
      setThinkingOverrides((previous) => {
        const next = new Map(previous)
        const open = previous.get(id) ?? expandThinking
        next.set(id, !open)
        return next
      })
    },
    [expandThinking],
  )
  const toggleTool = useCallback(
    (id: number) => {
      setToolOverrides((previous) => {
        const next = new Map(previous)
        const open = previous.get(id) ?? toolDefaultOpen
        next.set(id, !open)
        return next
      })
    },
    [toolDefaultOpen],
  )
  // 换会话：条目 id 的作用域跟着换（新会话从头编号、id 会撞），展开集合清掉。
  // 空集合时原样返回同一个引用，挂载那一次不触发多余渲染。
  const sessionKey = snapshot.status.sessionId
  /** 曾离开过尾部（用于区分「挂载时本来就在尾部」与用户主动滚回底部）。 */
  const chatWasAwayRef = useRef(false)
  useEffect(() => {
    setToolOverrides((previous) => (previous.size === 0 ? previous : new Map()))
    setThinkingOverrides((previous) => (previous.size === 0 ? previous : new Map()))
    setQueueEditIndex(null)
    setCopyMode(null)
    chatWasAwayRef.current = false
  }, [sessionKey])
  /**
   * 首页（落地页）开关：启动时在，第一次真正落地内容就退场。
   *
   * 判定不能看「条目为空」——启动横幅本身就是 system 条目，空会话并不空。规则：
   * - 提交消息 → 关；落地型命令（不弹浮层的）→ 关；
   * - 只开浮层的命令（`/model`、`/resume`…）→ 留着，Esc 回来还是首页；
   * - 会话流里出现任何**对话内容**（非 system 条目）→ 关；
   * - 条目比启动横幅多得多 → 关（resume 回来的历史，哪怕全是 system 注记）；
   * - 换会话按新会话重新判：`/new` 之后回到首页，`/resume` 到有历史的会话直接进对话页。
   */
  const [homeOpen, setHomeOpen] = useState(true)
  const hasConversation = snapshot.entries.length > STARTUP_ENTRY_BUDGET || snapshot.entries.some((entry) => entry.kind !== 'system')
  const homeSessionRef = useRef(sessionKey)
  useEffect(() => {
    if (homeSessionRef.current !== sessionKey) {
      homeSessionRef.current = sessionKey
      setHomeOpen(!hasConversation)
      return
    }
    if (hasConversation) setHomeOpen(false)
  }, [sessionKey, hasConversation])
  const home = homeOpen && !hasConversation
  const [notice, setNotice] = useState<string | null>(null)
  /** 本地文件链接的二次确认（一次点击弹一次；y 打开 / n 或 Esc 取消）。 */
  const [linkConfirm, setLinkConfirm] = useState<{ url: string } | null>(null)
  /** 审批卡内嵌 diff 的展开态（v 切换；换卡即复位）。 */
  const [approvalExpanded, setApprovalExpanded] = useState(false)
  /** 审批卡长命令/参数原文的滚动偏移（↑↓/PgUp/PgDn；越界由组件夹紧）。 */
  const [approvalScroll, setApprovalScroll] = useState(0)
  /** 计划全文的展开态。 */
  const [planExpanded, setPlanExpanded] = useState(false)
  /** 计划卡的「带反馈退回」输入模式：Composer 临时改成反馈输入框。 */
  const [planFeedback, setPlanFeedback] = useState(false)
  /** 提问卡的作答进度（一批多题逐题作答；换卡即复位）。 */
  const [askIndex, setAskIndex] = useState(0)
  const [askChecked, setAskChecked] = useState<number[]>([])
  const [askHighlight, setAskHighlight] = useState(0)
  const [askText, setAskText] = useState('')
  /** 提问卡：每题笔记 / 已记录答案 / 未答确认态 / 笔记编辑态 / 自动解决截止时刻。 */
  const [askNotes, setAskNotes] = useState<AskNotes>({})
  const [askAnswers, setAskAnswers] = useState<Record<number, string>>({})
  const [askConfirming, setAskConfirming] = useState(false)
  const [askNoteEdit, setAskNoteEdit] = useState(false)
  const [askDeadlineAt, setAskDeadlineAt] = useState<number | undefined>(undefined)
  const askTick = useTick(1000, question !== null)
  void askTick
  const askNow = Date.now()
  /** 回看浮层（Ctrl+O）与子代理转录：滚动状态在 TranscriptViewport 里（按行），这里只持有手柄。 */
  const [transcriptOpen, setTranscriptOpen] = useState(false)
  const overlayRef = useRef<TranscriptViewportApi | null>(null)
  const peekRef = useRef<TranscriptViewportApi | null>(null)
  /** 上一次 peek 的时刻（跟活节流用）。 */
  const lastPeek = useRef(0)
  /** 子代理转录请求代际号（快速切换时旧回包不能覆盖新视图）。 */
  const agentPeekSeqRef = useRef(0)
  /** 工作树列表请求代际号（旧 reload 不能覆盖新列表）。 */
  const worktreeRequestRef = useRef(0)
  /** 当前工作树列表对应的源仓库（回包核对 repo，跨仓库旧列表必须丢弃）。 */
  const worktreeRepoRef = useRef('')
  /** 聊天视口手柄（滚动状态在 TranscriptViewport 里，按行）。 */
  const chatRef = useRef<TranscriptViewportApi | null>(null)
  /** 滚离最新时记下当时的条数（回到底部那颗胶囊的「N 条新」）；null = 贴着最新。 */
  const [chatAwayFrom, setChatAwayFrom] = useState<number | null>(null)
  /** 阅读期间有新活动（TranscriptViewport 置位，回底清除）。 */
  const [chatUnseen, setChatUnseen] = useState(false)
  const handleChatUnseen = useCallback((unseen: boolean) => setChatUnseen(unseen), [])
  /** Composer 补全面板开合（Esc 打断与「关面板」的分流依据）。 */
  const [panelOpen, setPanelOpen] = useState(false)
  /**
   * 草稿行数（首页按输入框真实高度留版面）：只在换行 / 清空时变，不逐字触发首页重渲染。
   * 逐字改的话首页整块每敲一个字都重排一次，白烧帧。
   */
  const [draftRows, setDraftRows] = useState(1)
  const draftRowsRef = useRef(1)
  const [draftHasText, setDraftHasText] = useState(false)
  /** 用量统计 / 旁问 / 工作树浮层（H5/H6）。 */
  const [statusOpen, setStatusOpen] = useState(false)
  const [statusScroll, setStatusScroll] = useState(0)
  const statusMaxScrollRef = useRef(0)
  const [statusProviderOutputs, setStatusProviderOutputs] = useState<Record<string, string>>({})
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null)
  const [usageOpen, setUsageOpen] = useState(false)
  const [usageScroll, setUsageScroll] = useState(0)
  const usageMaxScrollRef = useRef(0)
  const [usageStats, setUsageStats] = useState<UsageStatsView | null>(null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageError, setUsageError] = useState<string | null>(null)
  const usageRequestRef = useRef(0)
  /** 设置页「用量」跳转用的直通入口（绕开命令文本实现，直接开 UI 浮层）。 */
  const openUsageRef = useRef<() => void>(() => {})
  const [sideAsk, setSideAsk] = useState<SideAskState | null>(null)
  const [sideAskScroll, setSideAskScroll] = useState(0)
  // 换一次旁问请求（或结果到达）把滚动位置归零。
  useEffect(() => {
    setSideAskScroll(0)
  }, [sideAsk?.requestId])
  const [worktreeOpen, setWorktreeOpen] = useState(false)
  const [worktrees, setWorktrees] = useState<ManagedWorktreeView[]>([])
  const [worktreeIndex, setWorktreeIndex] = useState(0)
  const [worktreeLoading, setWorktreeLoading] = useState(false)
  const [worktreeError, setWorktreeError] = useState<string | null>(null)
  const [worktreeConfirm, setWorktreeConfirm] = useState<string | null>(null)
  /** ---- 0.6.57：双击 Esc 撤回 / 剪贴板贴图 / 子代理浮层 / 图片预览 ---- */
  /** 上一次 Esc 的时刻（撤回的 prime 判定；任何非 Esc 按键清零）。 */
  const lastEsc = useRef(0)
  /** Composer 草稿镜像（撤回要判断输入框是否为空；不进状态避免多余重渲染）。 */
  const draftRef = useRef('')
  /** Composer 内鼠标选区文本（复制优先级：转录选区 → 输入框选区）。 */
  const composerSelectionRef = useRef('')
  /** 外部清 Composer 选区信号（modal 开关 / 开始拖选转录时自增）。 */
  const [composerSelectionReset, setComposerSelectionReset] = useState(0)
  const resetComposerSelection = useCallback((): void => {
    composerSelectionRef.current = ''
    setComposerSelectionReset((current) => current + 1)
  }, [])
  /** 外部灌入 Composer 的草稿（token 变化即生效）。 */
  const [composerPreset, setComposerPreset] = useState<{ text: string; token: number }>({ text: '', token: 0 })
  /** 正在用输入框编辑的排队消息下标（null = 普通输入）。 */
  const [queueEditIndex, setQueueEditIndex] = useState<number | null>(null)
  /** 转录搜索（Ctrl+F）：输入态 + 当前匹配下标 + 查询词。 */
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIndex, setSearchIndex] = useState(0)
  /** 转录 Vim 复制模式（Alt+V 进入；y 复制、Esc 退出）。 */
  const [copyMode, setCopyMode] = useState<CopyModeState | null>(null)
  /** 阅读位置/书签仓库（每会话存档 + heldReading；在 effect 里创建，避免 render 期读盘）。 */
  const readingStoreRef = useRef<ReadingStore | null>(null)
  const [readingReady, setReadingReady] = useState(false)
  /** 阅读位置落盘缓冲：滚动时同步写整文件会卡，250ms 防抖 + 卸载 flush。 */
  const readingPersistRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; pending: string | null }>({
    timer: null,
    pending: null,
  })
  const readingPersistEnabledRef = useRef(false)
  readingPersistEnabledRef.current = stdout?.isTTY === true
  const flushReadingPersist = useCallback((): void => {
    const state = readingPersistRef.current
    if (state.timer !== null) {
      clearTimeout(state.timer)
      state.timer = null
    }
    const text = state.pending
    state.pending = null
    if (text === null || !readingPersistEnabledRef.current) return
    try {
      const file = readingFilePath()
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, text, 'utf8')
    } catch {
      // 阅读位置不是关键路径：写不进不影响界面
    }
  }, [])
  const readingKeyRef = useRef('')
  const restoredReadingKeyRef = useRef('')
  useEffect(() => {
    if (readingStoreRef.current !== null) return undefined
    const file = readingFilePath()
    const persistToDisk = stdout?.isTTY === true
    const store = createReadingStore({
      activeConversationKey: snapshot.status.sessionId ?? undefined,
      ...(persistToDisk
        ? {
            load: () => {
              try {
                return readFileSync(file, 'utf8')
              } catch {
                return null
              }
            },
            persist: (state) => {
              const pending = readingPersistRef.current
              pending.pending = JSON.stringify(state)
              if (pending.timer === null) {
                pending.timer = setTimeout(() => {
                  pending.timer = null
                  flushReadingPersist()
                }, 250)
                ;(pending.timer as { unref?: () => void }).unref?.()
              }
            },
          }
        : {}),
    })
    readingStoreRef.current = store
    setReadingReady(true)
    return () => {
      flushReadingPersist()
    }
  }, [flushReadingPersist, stdout])
  /** TUI 私有偏好（主题/滚轮/自动复制/键位覆盖）。 */
  const [tuiPrefs, setTuiPrefs] = useState(() => {
    const prefs = readTuiPrefs()
    installCustomThemes(prefs.customThemes)
    return prefs
  })
  // BiDi 隔离由本地偏好控制（标题/通知/链接净化时读取该环境开关）
  useEffect(() => {
    if (tuiPrefs.bidiIsolation === true) process.env.NUMA_BIDI_ISOLATE = '1'
  }, [tuiPrefs.bidiIsolation])
  const [vimMode, setVimMode] = useState(() => tuiPrefs.vimMode === true)
  const [themeName, setThemeName] = useState(() => {
    // 配色级别与宽字符口径在首次 applyTheme 前按当前终端环境设定（只在这里设一次，
    // 不在每次 render 里重复改模块全局状态）。
    setThemeColorLevel(detectColorLevel(process.env))
    setAmbiguousWidthMode(detectAmbiguousWide(process.env))
    const saved = tuiPrefs.theme
    if (tuiPrefs.themeAuto === true) return applyTheme(resolveAutoTheme({ env: process.env }).id).id
    if (saved !== undefined) return applyTheme(saved).id
    return activeTheme()
  })
  const [statusLineConfig, setStatusLineConfig] = useState(() => readStatusLinePrefs(tuiPrefs))
  /** 自定义 provider 输出（定期/配置变化时刷新；失败保持空段）。 */
  const providerSignature = JSON.stringify(statusLineConfig.customProviders)
  useEffect(() => {
    const providers = statusLineConfig.customProviders
    if (providers.length === 0) {
      setStatusProviderOutputs({})
      return undefined
    }
    let cancelled = false
    const activeChildren = new Set<ReturnType<typeof spawn>>()
    const killChild = (child: ReturnType<typeof spawn>): void => {
      if (child.killed) return
      try {
        child.kill()
      } catch {
        // 已退出
      }
      const hard = setTimeout(() => {
        try {
          if (!child.killed) child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 500)
      hard.unref?.()
    }
    const runner = (context: {
      command: string
      args: readonly string[]
      shell: boolean
      timeoutMs: number
      maxBytes: number
    }): Promise<string> =>
      new Promise((resolve, reject) => {
        let child: ReturnType<typeof spawn>
        try {
          child = spawn(context.command, [...context.args], {
            shell: context.shell,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          })
        } catch (cause) {
          reject(cause instanceof Error ? cause : new Error(String(cause)))
          return
        }
        activeChildren.add(child)
        let out = ''
        let bytes = 0
        let settled = false
        const finish = (fn: () => void): void => {
          if (settled) return
          settled = true
          activeChildren.delete(child)
          fn()
        }
        const timer = setTimeout(() => {
          killChild(child)
          finish(() => reject(new Error(`${context.command} 超时（${String(context.timeoutMs)}ms）`)))
        }, Math.max(1, context.timeoutMs))
        timer.unref?.()
        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (settled) return
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
          bytes += Buffer.byteLength(text)
          if (bytes > context.maxBytes) {
            // 超字节上限：立刻终止子进程，别让它继续跑/占资源。
            clearTimeout(timer)
            killChild(child)
            finish(() => resolve(out))
            return
          }
          out += text
        })
        child.on('error', (cause) => {
          clearTimeout(timer)
          finish(() => reject(cause))
        })
        child.on('close', (code) => {
          clearTimeout(timer)
          finish(() => {
            if (code === 0) resolve(out)
            else reject(new Error(`${context.command} 退出码 ${String(code)}`))
          })
        })
      })
    const refresh = (): void => {
      if (cancelled) return
      void Promise.all(
        providers.map((provider) =>
          runStatusProvider(provider, { runner })
            .then((result) => ({ id: provider.id, text: result.text }))
            .catch(() => ({ id: provider.id, text: '' })),
        ),
      ).then((results) => {
        if (cancelled) return
        const next: Record<string, string> = {}
        for (const result of results) if (result.text !== '') next[result.id] = result.text
        setStatusProviderOutputs(next)
      })
    }
    refresh()
    const timer = setInterval(refresh, 5000)
    ;(timer as { unref?: () => void }).unref?.()
    return () => {
      cancelled = true
      clearInterval(timer)
      for (const child of [...activeChildren]) {
        activeChildren.delete(child)
        killChild(child)
      }
    }
    // 只按 provider 列表内容重启（颜色/顺序变化不该让 provider 重新拉起）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerSignature])
  useEffect(() => {
    if (snapshot.status.turnState === 'idle') setTurnStartedAt(null)
    else setTurnStartedAt((current) => current ?? Date.now())
  }, [snapshot.status.turnState])
  const [themeRevision, setThemeRevision] = useState(0)
  const [themePicker, setThemePicker] = useState(false)
  const [themeIndex, setThemeIndex] = useState(0)
  const themeOriginal = useRef<string>(activeTheme())
  const [keymapOpen, setKeymapOpen] = useState(false)
  const [keymapIndex, setKeymapIndex] = useState(0)
  const [keymapTitle, setKeymapTitle] = useState('快捷键指南')
  const [wheelLines, setWheelLines] = useState(() => tuiPrefs.mouseScrollSpeed ?? 3)
  const [copyOnSelect, setCopyOnSelect] = useState(tuiPrefs.copyOnSelect === true)
  const copyOnSelectRef = useRef(copyOnSelect)
  copyOnSelectRef.current = copyOnSelect
  /** 剪贴板贴图暂存的附件芯片。 */
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const attachmentSeq = useRef(0)
  const attachmentsRef = useRef<ComposerAttachment[]>([])
  attachmentsRef.current = attachments
  /** 清掉附件芯片：只有本进程临时 PNG 才删文件，用户原图（temp=false）原样保留。 */
  const clearAttachments = useCallback((): void => {
    for (const att of attachmentsRef.current) {
      if (att.temp === true) cleanupClipboardTempFile(att.path)
    }
    attachmentsRef.current = []
    setAttachments((current) => (current.length === 0 ? current : []))
  }, [])
  useEffect(
    () => () => {
      for (const att of attachmentsRef.current) {
        if (att.temp === true) cleanupClipboardTempFile(att.path)
      }
      attachmentsRef.current = []
    },
    [],
  )
  // 切会话清掉附件芯片：贴图不能跟着新会话走。
  useEffect(() => {
    clearAttachments()
  }, [sessionKey, clearAttachments])
  /** 剪贴板读取防重入（多平台读取可能 8s 超时，期间再按粘贴不叠请求）。 */
  const pastePending = useRef(false)
  /** 上一次发出的 OSC 22 指针形状（去重）。 */
  const lastPointerShape = useRef<'hand' | 'default' | 'text' | null>(null)
  /** 子代理浮层：名单 / 某个代理的只读转录（null = 关闭）。 */
  const [agentView, setAgentView] = useState<
    | { mode: 'list' }
    | { mode: 'transcript'; file: string; title: string; fromList?: boolean }
    | null
  >(null)
  const [agentEntries, setAgentEntries] = useState<TranscriptEntry[] | null>(null)
  /** 子代理转录加载失败原因（null = 正常/加载中）；显示在空态行，不再静默成空白。 */
  const [agentPeekError, setAgentPeekError] = useState<string | null>(null)
  const [agentIndex, setAgentIndex] = useState(0)
  /** 子代理名单里的传话输入 / 移除确认态（null = 普通列表）。 */
  const [agentPrompt, setAgentPrompt] = useState<AgentsPrompt | null>(null)
  /** 图片预览浮层（半块真彩；block 由 effect 现算）。 */
  const [preview, setPreview] = useState<{ title: string; sources: ImageSource[]; index: number } | null>(null)
  const [previewBlock, setPreviewBlock] = useState<string | null>(null)
  const [previewProtocol, setPreviewProtocol] = useState<{ sequence: string; label: string } | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  // ---- 会话选择器：页 / 筛选 / 改名 / 删除确认 ----
  const [pickerPage, setPickerPage] = useState<'active' | 'archived'>('active')
  /** 会话选择器右侧预览滚动偏移（行）；切选中/切层时归零。 */
  const [pickerPreviewScroll, setPickerPreviewScroll] = useState(0)
  const [archivedList, setArchivedList] = useState<ArchivedSessionView[]>([])
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerBuffer, setPickerBuffer] = useState<string | null>(null)
  const [pickerArmed, setPickerArmed] = useState(false)
  /** 选择器内的操作失败提示（占底部提示行；打开成功/重开选择器即清）。 */
  const [pickerNotice, setPickerNotice] = useState<string | null>(null)
  /**
   * 两级导航（0.6.63 对齐 dsh 的会话总管）：已钻取的工作区 cwd；null = 工作区层。
   * 工作区只有一个时派生为「直落会话层」（pickerWorkspace 保持 null，Esc 直接关）。
   */
  const [pickerWorkspace, setPickerWorkspace] = useState<string | null>(null)
  /** 模型选择浮层（/model 无参数打开；输入即筛选）。 */
  const [modelPicker, setModelPicker] = useState(false)
  const [modelIndex, setModelIndex] = useState(0)
  const [modelQuery, setModelQuery] = useState('')
  /** 模式选择浮层（/preset 无参数打开，对齐 dsh 裸命令开 picker）。 */
  const [presetPicker, setPresetPicker] = useState(false)
  const [presetIndex, setPresetIndex] = useState(0)
  const [presetQuery, setPresetQuery] = useState('')
  /** 技能选择浮层（/skills 无参数打开；Enter 回填 /技能名 到输入行）。 */
  const [skillsPicker, setSkillsPicker] = useState(false)
  const [skillsIndex, setSkillsIndex] = useState(0)
  const [skillsQuery, setSkillsQuery] = useState('')
  /** ---- 0.6.61：设置页（/settings）---- 焦点/草稿/回执/滚动全在这组状态里。 */
  const [settingsOpen, setSettingsOpen] = useState(false)
  /** 首启模型引导：无端点 / 缺 Key 时首页给一句可行动的提示；配置好后自动消失。 */
  const [modelSetup, setModelSetup] = useState<ModelSetupKind | null>(null)
  useEffect(() => {
    const read = (runtime as { getModelConfig?: () => ModelConfigView }).getModelConfig
    if (typeof read !== 'function') {
      setModelSetup(null)
      return
    }
    try {
      setModelSetup(modelSetupOf(read.call(runtime)))
    } catch {
      setModelSetup(null)
    }
  }, [runtime, snapshot.status.model, snapshot.status.provider, settingsOpen, home])
  const [settingsSections, setSettingsSections] = useState<SettingsSectionView[]>([])
  const [settingsValues, setSettingsValues] = useState<Record<string, SettingsValues>>({})
  /** 焦点在 focusables（可聚焦行号表）里的位置。 */
  const [settingsIndex, setSettingsIndex] = useState(0)
  const [settingsEdit, setSettingsEdit] = useState<{
    sectionId: string
    key: string
    draft: string
    /** 记录表用：正在编辑第几行 / 哪一列（普通字段不带这两位）。 */
    row?: number
    column?: string
  } | null>(null)
  const [settingsNotice, setSettingsNotice] = useState<{ ok: boolean; text: string } | null>(null)
  /** 当前展开的设置子页（null = 根页；dsh 式一层分组，Esc 先退子页再关页）。 */
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroupRef | null>(null)
  /** 当前展开的分区页（0.6.64 两级导航：null = 根页只列分区名；组子页在分区页之下）。 */
  const [settingsSection, setSettingsSection] = useState<string | null>(null)
  /** `/settings <词>` 的过滤词（空 = 正常导航）。 */
  const [settingsQuery, setSettingsQuery] = useState('')
  /** 状态栏段显隐（0.6.62）：启动读一次 prefs，设置页改动后就地更新。 */
  const [statusBarPrefs, setStatusBarPrefs] = useState<StatusBarPrefsView>(DEFAULT_STATUS_BAR_PREFS)
  const [motionPrefs, setMotionPrefs] = useState<MotionPrefsView>(DEFAULT_MOTION_PREFS)
  /** 过程折叠/收起时机/收起后保留回复（共享 UiPrefsView；TUI 消费其中可行的档位）。 */
  const [processFold, setProcessFold] = useState<UiProcessFold>('standard')
  const [collapseTiming, setCollapseTiming] = useState<UiCollapseTiming>('completion')
  const [foldedReplies, setFoldedReplies] = useState<UiFoldedReplies>('all')
  /** 回合结束提示音（共享开关；关掉后不再写 BEL）。 */
  const [turnCompleteSound, setTurnCompleteSound] = useState(true)
  const [effortIgnition, setEffortIgnition] = useState<{ seq: number; style: number; startedAt: number } | null>(null)
  const lastEffortRef = useRef<string | undefined>(undefined)
  // 档位切到 max 时播一次点火（与桌面 effort-ignition 同语义）；首帧不播，不打扰恢复的会话。
  useEffect(() => {
    const effort = snapshot.status.effort
    const previous = lastEffortRef.current
    lastEffortRef.current = effort
    if (previous === undefined || effort !== 'max' || previous === 'max') return
    setEffortIgnition((current) => {
      const seq = (current?.seq ?? 0) + 1
      return { seq, style: seq % 3, startedAt: Date.now() }
    })
  }, [snapshot.status.effort])
  const lastCtrlC = useRef(0)
  /** 可切换模型列表：进程内静态，取一次即可。 */
  const models = useMemo(() => runtime.listModels(), [runtime])
  /** `$` 技能提及候选（runtime.listSkills 投影；老 mock 没有这个方法时按空）。 */
  const skillMentions = useMemo(() => {
    try {
      if (typeof runtime.listSkills !== 'function') return []
      return runtime.listSkills().map((skill) => ({ name: skill.name, description: skill.description }))
    } catch {
      return []
    }
  }, [runtime])
  const keymap = useMemo(() => buildKeymap(tuiPrefs.keybindingOverrides ?? {}), [tuiPrefs])
  const keymapList = useMemo(() => keymapRows(keymap), [keymap])
  // 多根 @ 补全：第一个是会话 cwd，其余来自配置的 workspaceRoots（宿主侧那份清单，
  // 界面不自己拼路径）。配置改动要重开会话才生效，与 `workspaceRoots` 的读取时机一致。
  const mentionRoots = useMemo(
    () => (snapshot.status.cwd === undefined ? undefined : allowedWorkspaceRoots(snapshot.status.cwd)),
    [snapshot.status.cwd],
  )
  /** @ 提及补全的文件清单来源（dock 的 fs-list；不可用时补全退化为空）。 */
  const dockLister = useCallback<DirLister>(
    (dir) =>
      runtime.dock('fs-list', { dir: dir === '' ? '.' : dir }) as Promise<{
        entries: { name: string; dir: boolean }[]
      }>,
    [runtime],
  )
  /** 卡片/提示条的点击命中注册表（组件登记判定函数，几何在点击时现量，见 click.ts）。 */
  const clickRegions = useRef(new Set<ClickEntry>())
  const registerClick = useCallback<RegisterClick>((region) => {
    clickRegions.current.add(region)
    return () => {
      clickRegions.current.delete(region)
    }
  }, [])
  /** 拖动会话开在哪个区上（按下时命中、且它认拖动）；没在拖 = null（见 `dispatchMouseDrag`）。 */
  const dragTarget = useRef<ClickEntry | null>(null)
  /** 正在拖选文本的视口（按下开、松手关）；不是选区状态本身（选区在视口里）。 */
  const selectingViewport = useRef<TranscriptViewportApi | null>(null)
  /** 双击/三击判定（时间窗 + 同一格）。 */
  const lastClick = useRef<{ col: number; row: number; at: number; count: number }>({ col: -1, row: -1, at: 0, count: 0 })

  const askQuestions = question?.questions ?? (question !== null ? [question] : [])
  const currentQuestion = askQuestions[askIndex]

  /** 模型浮层的筛选结果（value/description 子串匹配）。 */
  const modelList = useMemo(() => {
    const q = modelQuery.trim()
    if (q === '') return models
    return filterItems(models, q, ['value', 'description'])
  }, [models, modelQuery])

  /** 模式投影（浮层开着才算：listPresets 是同步读盘）。 */
  const presetSurface = useMemo(
    () => (presetPicker ? runtime.listPresets() : null),
    [runtime, presetPicker],
  )
  /** 模式浮层的筛选结果（显示名/名字/说明子串匹配）。 */
  const presetList = useMemo(() => {
    if (presetSurface === null) return []
    const q = presetQuery.trim()
    if (q === '') return presetSurface.options
    return filterItems(presetSurface.options, q, ['label', 'name', 'description'])
  }, [presetSurface, presetQuery])

  /** 技能投影（浮层开着才算）。 */
  const skillsSurface = useMemo(
    () => (skillsPicker ? runtime.listSkills() : []),
    [runtime, skillsPicker],
  )
  /** 技能浮层的筛选结果（名字/描述/来源子串匹配）。 */
  const skillsList = useMemo(() => {
    const q = skillsQuery.trim()
    if (q === '') return skillsSurface
    return filterItems(skillsSurface, q, ['name', 'description', 'source'])
  }, [skillsSurface, skillsQuery])

  /** 回合跑动 → 空闲时响一声 BEL：长任务跑完人不在终端前也能听见。 */
  const previousTurn = useRef(snapshot.status.turnState)
  useEffect(() => {
    const current = snapshot.status.turnState
    const wasActive = previousTurn.current !== 'idle'
    previousTurn.current = current
    if (wasActive && current === 'idle' && turnCompleteSound) {
      try {
        if (stdout !== undefined) {
          const method =
            (tuiPrefs.notificationMethod as 'auto' | 'osc9' | 'osc777' | 'bel' | 'off' | undefined) ?? 'auto'
          const condition =
            tuiPrefs.notificationCondition === 'always' || tuiPrefs.notificationCondition === 'unfocused'
              ? tuiPrefs.notificationCondition
              : 'unfocused'
          notifyTerminal(stdout, {
            title: 'Numa',
            body: '回合完成',
            method,
            condition,
            event: 'turn-complete',
            focused: focusedRef.current,
            capabilities,
          })
        }
      } catch {
        // 管道里写不进去就算了，提示音是锦上添花
      }
    }
  }, [snapshot.status.turnState, stdout, turnCompleteSound, tuiPrefs, capabilities])

  // 设置里的「思考块默认展开」是初值（0.6.61）：启动读一次，Ctrl+T 仍是会话内
  // 的临时开关。旧测试的 runtime mock 没有这个方法——缺了就静默跳过。
  useEffect(() => {
    if (typeof runtime.getUiPrefs !== 'function') return
    const prefs = runtime.getUiPrefs()
    if (prefs.reasoningDefaultOpen === true) setExpandThinking(true)
    setToolDefaultOpen(prefs.toolDefaultOpen === true)
    if (prefs.processFold === 'compact' || prefs.processFold === 'detailed' || prefs.processFold === 'verbose') {
      setProcessFold(prefs.processFold)
    }
    if (prefs.collapseTiming === 'next-input') setCollapseTiming('next-input')
    if (prefs.foldedReplies === 'final') setFoldedReplies('final')
    if (prefs.turnCompleteSound === false) setTurnCompleteSound(false)
    // 状态栏段显隐（0.6.62）：缺键归一（老 mock / 老宿主）后装填。
    setStatusBarPrefs(normalizeStatusBarPrefs(prefs.statusBar))
    // 动效偏好与桌面共用 ui.motion：老宿主缺键时归一为全开。
    setMotionPrefs(normalizeMotionPrefs(prefs.motion))
  }, [runtime])

  // 终端标题：Numa · 会话名；运行中 spinner、等审批/提问/计划时 Action Required。
  useEffect(() => {
    if (stdout === undefined || stdout.isTTY !== true || tuiPrefs.terminalTitle === false) return undefined
    const controller = createTitleRenderer({ writer: stdout })
    titleRef.current = controller
    return () => {
      controller.dispose()
      titleRef.current = null
      try {
        stdout.write('\x1b]2;\x07')
      } catch {
        // 恢复标题失败不挡退出
      }
    }
  }, [stdout, tuiPrefs.terminalTitle])
  const titleSession = snapshot.sessions.find(
    (session) => session.id === snapshot.status.sessionPath || session.id === snapshot.status.sessionId,
  )
  const sessionTitle =
    titleSession?.title ??
    (snapshot.status.sessionId === null || snapshot.status.sessionId === ''
      ? '新会话'
      : shortId(snapshot.status.sessionId))
  const titleWaiting = approval !== null || question !== null || plan !== null
  const titleRunning = snapshot.status.turnState === 'thinking' || snapshot.status.turnState === 'working'
  useEffect(() => {
    const controller = titleRef.current
    if (controller === null || tuiPrefs.terminalTitle === false) return
    controller.setTitle({
      appName: 'Numa',
      sessionTitle,
      state: titleWaiting ? 'action-required' : titleRunning ? 'running' : 'idle',
      actionRequired: titleWaiting,
      spinnerFrame: 0,
    })
  }, [sessionTitle, titleWaiting, titleRunning, snapshot.status.sessionId, tuiPrefs.terminalTitle])
  useEffect(() => {
    if (!titleRunning || titleWaiting || stdout?.isTTY !== true || tuiPrefs.terminalTitle === false) return undefined
    let frame = 0
    const timer = setInterval(() => {
      frame += 1
      titleRef.current?.setTitle({
        appName: 'Numa',
        sessionTitle,
        state: 'running',
        spinnerFrame: frame,
      })
    }, 120)
    ;(timer as { unref?: () => void }).unref?.()
    return () => clearInterval(timer)
  }, [titleRunning, titleWaiting, sessionTitle, stdout, tuiPrefs.terminalTitle])

  // 审批 / 提问 / 计划挂起时按配置通知（默认失焦时发；测试假终端无 OSC 能力时退 BEL）。
  const notifiedApproval = useRef<string | null>(null)
  useEffect(() => {
    if (approval === null || stdout === undefined || notifiedApproval.current === approval.id) return
    notifiedApproval.current = approval.id
    notifyTerminal(stdout, {
      title: 'Numa',
      body: `等待审批：${approval.meaning ?? approval.toolName}`,
      method: (tuiPrefs.notificationMethod as 'auto' | 'osc9' | 'osc777' | 'bel' | 'off' | undefined) ?? 'auto',
      condition: tuiPrefs.notificationCondition === 'always' ? 'always' : 'unfocused',
      event: 'approvals',
      focused: focusedRef.current,
      capabilities,
    })
  }, [approval, stdout, tuiPrefs, capabilities])
  const notifiedQuestion = useRef<string | null>(null)
  useEffect(() => {
    if (question === null || stdout === undefined || notifiedQuestion.current === question.id) return
    notifiedQuestion.current = question.id
    notifyTerminal(stdout, {
      title: 'Numa',
      body: `等待回答：${question.question}`,
      method: (tuiPrefs.notificationMethod as 'auto' | 'osc9' | 'osc777' | 'bel' | 'off' | undefined) ?? 'auto',
      condition: tuiPrefs.notificationCondition === 'always' ? 'always' : 'unfocused',
      event: 'questions',
      focused: focusedRef.current,
      capabilities,
    })
  }, [question, stdout, tuiPrefs, capabilities])
  const notifiedPlan = useRef<string | null>(null)
  useEffect(() => {
    if (plan === null || stdout === undefined || notifiedPlan.current === plan.file) return
    notifiedPlan.current = plan.file
    notifyTerminal(stdout, {
      title: 'Numa',
      body: `计划待评审：${plan.title}`,
      method: (tuiPrefs.notificationMethod as 'auto' | 'osc9' | 'osc777' | 'bel' | 'off' | undefined) ?? 'auto',
      condition: tuiPrefs.notificationCondition === 'always' ? 'always' : 'unfocused',
      event: 'approvals',
      focused: focusedRef.current,
      capabilities,
    })
  }, [plan, stdout, tuiPrefs, capabilities])

  /** 动效总闸：设置开关 × 系统 reduced-motion / 屏幕阅读器 × 真 TTY（管道/快照不空转）。 */
  const animationsActive =
    motionPrefs.animations &&
    !capabilities.reducedMotion &&
    !capabilities.screenReader &&
    stdout?.isTTY === true
  const starfieldActive = motionPrefs.starfield && animationsActive

  // 鼠标跟踪全时开启：1000 点击/滚轮、1002 按住拖动、1003 纯移动（悬停）。
  //
  // 1002/1003 是本批为「刻度列悬停读数 + 拖动 scrub」新开的（对齐 dsh）。**代价写清楚**：
  // 应用一开鼠标上报，终端就不再自己处理拖拽选区（Windows Terminal 等本来就要按 Shift
  // 才选——1000 已经如此，这里只是把运动事件也接过来）。偏移量没有别的用处：指针位置只
  // 喂给 `pointer` 那个小 store，且只在指针位于右侧刻度列时才通知（见 pointer.ts）。
  useEffect(() => {
    const isTTY = stdout?.isTTY === true
    const bracketedPaste = isTTY && !rawMode && capabilities.supportsBracketedPaste
    const focusEvents = isTTY && !rawMode && capabilities.supportsFocusEvents
    try {
      // 鼠标保持「全时开启」旧行为（测试/旧终端依赖）；括弧粘贴、focus 与 Kitty 键盘增强
      // 只在真 TTY 且能力探测支持时开启，避免往管道/重定向输出里灌协议序列。
      const enter =
        (rawMode ? '' : mouseEnable('all')) +
        (bracketedPaste ? bracketedPasteEnable() : '') +
        (focusEvents ? focusEnable() : '') +
        (isTTY && capabilities.supportsKittyKeyboard ? '\x1b[>1u' : '') +
        (isTTY ? '\x1b[?25h' : '')
      stdout?.write(enter)
    } catch {
      // 写不进忽略
    }
    return () => {
      try {
        const leave =
          mouseDisable() +
          (bracketedPaste ? bracketedPasteDisable() : '') +
          (focusEvents ? focusDisable() : '') +
          (isTTY && capabilities.supportsKittyKeyboard ? '\x1b[<u' : '') +
          '\x1b[0 q' +
          '\x1b[?25h' +
          (isTTY ? '\x1b]22;default\x07' : '')
        stdout?.write(leave)
        lastPointerShape.current = null
        clearPointer()
      } catch {
        // 卸载收尾时写不进就放弃，别让退出路径再抛错
      }
    }
  }, [stdout, capabilities, rawMode])

  /** 排队消息动作（与 runtime editQueued/removeQueued/steerQueued 同源）。 */
  const editQueuedAt = useCallback(
    (index: number) => {
      const item = (snapshot.queued ?? []).find((entry) => entry.index === index)
      if (item === undefined) return
      setQueueEditIndex(index)
      setComposerPreset({ text: item.text, token: Date.now() })
      setNotice('编辑排队消息：Enter 保存，Esc 取消')
    },
    [snapshot.queued],
  )
  const removeQueuedAt = useCallback(
    (index: number) => {
      const removed = runtime.removeQueued(index)
      if (removed === false) setNotice('撤回失败：这条排队消息已经不在了')
      if (queueEditIndex === index) setQueueEditIndex(null)
    },
    [runtime, queueEditIndex],
  )
  const steerQueuedAt = useCallback(
    (index: number) => {
      const steered = runtime.steerQueued(index)
      if (steered === false) setNotice('插话失败：这条排队消息已经不在了')
      else setNotice('已请求把这句排队消息插到当前回合')
      if (queueEditIndex === index) setQueueEditIndex(null)
    },
    [runtime, queueEditIndex],
  )

  /** Composer 草稿镜像（双击 Esc 撤回判断输入框是否为空）+ 行数镜像（首页留版面）。 */
  const handleDraftChange = useCallback((text: string) => {
    draftRef.current = text
    const rows = text === '' ? 1 : text.split('\n').length
    if (rows !== draftRowsRef.current) {
      draftRowsRef.current = rows
      setDraftRows(rows)
    }
    setDraftHasText((current) => {
      const next = text !== ''
      return current === next ? current : next
    })
  }, [])

  // notice 8 秒自动过期：提示盒常驻会挡住后续操作语义（用户反馈：命令提示
  // 一直展示）；有新 notice 就重置计时。不做「打字即清」——双击 Esc 撤回会把
  // 文本灌回输入框（非空草稿事件），当场抹掉刚设置的撤回提示（电池实锤）。
  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => setNotice(null), 8_000)
    return () => clearTimeout(timer)
  }, [notice])

  // 图片预览的字符画现算：preview（含 index）一变就重渲染当前那张。
  useEffect(() => {
    if (preview === null) {
      setPreviewBlock(null)
      setPreviewProtocol(null)
      setPreviewError(null)
      setPreviewLoading(false)
      return
    }
    const source = preview.sources[preview.index]
    if (source === undefined) return
    let cancelled = false
    setPreviewLoading(true)
    setPreviewError(null)
    setPreviewProtocol(null)
    const maxCols = Math.max(10, (stdout?.columns ?? 80) - 4)
    const maxRows = Math.max(4, (stdout?.rows ?? 24) - 10)
    // 优先无损图像协议（Kitty / iTerm2）；用户注入 imageRenderer / 能力不足 / Sixel 退回半块字符。
    if (imageRenderer === undefined) {
      const preference = tuiPrefs.imageProtocol ?? 'auto'
      const protocol =
        preference === 'auto' ? detectImageProtocol(process.env, capabilities) : preference
      if (protocol === 'kitty' || protocol === 'iterm2' || protocol === 'sixel') {
        try {
          const renderer = resolveImageRenderer(protocol, { capabilities })
          const bytes = readPreviewImageBytes(source)
          if (!renderer.fallback && bytes !== null) {
            let sequence: string | null = null
            if (protocol === 'sixel') {
              const png = decodePngToRgba(bytes)
              if (png !== null) {
                sequence = renderer.encode(png.rgba, {
                  pixelWidth: png.width,
                  pixelHeight: png.height,
                })
              }
            } else {
              const name = source.path?.split(/[\/]/).pop() ?? 'image.png'
              sequence = renderer.encode(bytes, {
                columns: maxCols,
                rows: maxRows,
                name,
                width: 'auto',
                height: 'auto',
              })
            }
            if (sequence !== null) {
              setPreviewProtocol({ sequence, label: protocol })
              setPreviewBlock(null)
              setPreviewLoading(false)
              return () => {
                cancelled = true
              }
            }
          }
        } catch {
          // 协议编码失败回落半块字符画
        }
      }
    }
    const render = imageRenderer ?? renderImageBlock
    render(source, maxCols, maxRows)
      .then((block) => {
        if (cancelled) return
        setPreviewBlock(block)
        setPreviewLoading(false)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setPreviewBlock(null)
        setPreviewLoading(false)
        setPreviewError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [preview, imageRenderer, stdout, capabilities, tuiPrefs.imageProtocol])

  // 卡片换人（或消失）时复位对应的本地状态。
  useEffect(() => {
    setApprovalExpanded(false)
    setApprovalScroll(0)
  }, [approval?.id])
  useEffect(() => {
    setPlanExpanded(false)
    setPlanFeedback(false)
  }, [plan?.file, plan?.title])
  useEffect(() => {
    setAskIndex(0)
    setAskChecked([])
    setAskHighlight(0)
    setAskText('')
    setAskNotes({})
    setAskAnswers({})
    setAskConfirming(false)
    setAskNoteEdit(false)
    // 与 ask 插件默认 waitMs 对齐（900s）；到期由宿主自动解决（request_user_input 超时）。
    setAskDeadlineAt(Date.now() + ASK_DEFAULT_WAIT_MS)
  }, [question?.id])

  /** 提问卡推进到下一题（最后一题交出后服务收卡，本地进度直接归零）。 */
  const advanceAsk = (): void => {
    setAskChecked([])
    setAskHighlight(0)
    setAskText('')
    setAskConfirming(false)
    setAskNoteEdit(false)
    setAskIndex((current) => (current + 1 < askQuestions.length ? current + 1 : 0))
  }

  /** 答案与本题笔记合流（与 AskCard.composeAskResult 的 `答案（备注：note）` 口径一致）。 */
  const withAskNoteAnswer = (index: number, answer: string): string => {
    const note = (askNotes[index] ?? '').trim()
    if (note === '') return answer
    if (answer === '' || answer === note) return note
    return `${answer}（备注：${note}）`
  }

  /** 记录当前题答案并提交给运行时。 */
  const recordAskAnswer = (answer: string): void => {
    const composed = withAskNoteAnswer(askIndex, answer)
    setAskAnswers((current) => ({ ...current, [askIndex]: composed }))
    runtime.answerQuestion(composed)
    advanceAsk()
  }

  /** 跳过当前题（Esc/未答确认）。 */
  const skipCurrentAsk = (): void => {
    const composed = withAskNoteAnswer(askIndex, SKIPPED_ANSWER)
    setAskAnswers((current) => ({ ...current, [askIndex]: composed }))
    runtime.answerQuestion(composed)
    advanceAsk()
  }

  /** 交出当前题的答案：有自由文本用文本，否则按勾选（多选）或高亮（单选）；返回是否真的交出了答案。 */
  const submitAsk = (raw: string): boolean => {
    if (question === null || currentQuestion === undefined) return false
    const note = (askNotes[askIndex] ?? '').trim()
    let answer = raw.trim()
    if (answer === '') {
      if (currentQuestion.multiSelect) {
        const labels = askChecked
          .map((position) => currentQuestion.options[position]?.label)
          .filter((label): label is string => label !== undefined)
        if (labels.length > 0) answer = labels.join('、')
      } else {
        const option = currentQuestion.options[askHighlight]
        if (option !== undefined) answer = option.label
      }
      if (answer === '') {
        if (note !== '') {
          recordAskAnswer(note)
          return true
        }
        return false
      }
    }
    recordAskAnswer(answer)
    return true
  }

  const switchAskPage = (nextIndex: number): void => {
    if (askQuestions.length === 0) return
    const wrapped = ((nextIndex % askQuestions.length) + askQuestions.length) % askQuestions.length
    setAskIndex(wrapped)
    setAskChecked([])
    setAskHighlight(0)
    setAskText('')
    setAskConfirming(false)
    setAskNoteEdit(false)
  }

  // ---- 会话选择器的数据整形：置顶优先、最近一轮在前，输入即筛选 ----
  const pickerSource: SessionSummary[] = useMemo(() => {
    // 活动页只列活动区的会话：snapshot.sessions 是目录的合并视图（活动区 + 归档区，
    // 归档行靠 archivedAt 区分），不滤掉会把归档会话画成普通行，点下去必被
    // session.open 的归档校验拦下（见 packages/session/index.ts 的 open）。
    const source: SessionSummary[] =
      pickerPage === 'active'
        ? snapshot.sessions.filter((session) => session.archivedAt === undefined)
        : archivedList.map((item) => ({
            id: item.path,
            cwd: item.cwd,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            ...(item.title !== undefined ? { title: item.title } : {}),
          }))
    // 排序键与侧栏同一把尺子（`lastTurnAt` = 最近一轮的开始时刻，缺省退回 `updatedAt`）：
    // 按最后写入排的话，一条跑着长回合的会话会一直把自己顶在最前（2026-12-02）。
    source.sort(
      (a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || (b.lastTurnAt ?? b.updatedAt) - (a.lastTurnAt ?? a.updatedAt),
    )
    return source
  }, [pickerPage, snapshot.sessions, archivedList])

  /** 工作区分桶（当前页数据源按 cwd 归堆）：当前会话所在工作区置顶，其余按最新会话时间降序。 */
  const workspaceEntries = useMemo(() => {
    const buckets = new Map<string, { cwd: string; count: number; latest: number }>()
    for (const session of pickerSource) {
      const latestOf = (item: SessionSummary): number => item.lastTurnAt ?? item.updatedAt
      const bucket = buckets.get(session.cwd)
      if (bucket === undefined) {
        buckets.set(session.cwd, { cwd: session.cwd, count: 1, latest: latestOf(session) })
      } else {
        bucket.count += 1
        bucket.latest = Math.max(bucket.latest, latestOf(session))
      }
    }
    const currentCwd = snapshot.status.cwd ?? null
    return [...buckets.values()].sort(
      (a, b) => (a.cwd === currentCwd ? 0 : 1) - (b.cwd === currentCwd ? 0 : 1) || b.latest - a.latest,
    )
  }, [pickerSource, snapshot.status.cwd])

  /** 工作区层 = 未钻取且工作区不止一个（单工作区直落会话层，省一次回车）。 */
  const activeWorkspace =
    pickerWorkspace ?? (workspaceEntries.length === 1 ? (workspaceEntries[0]?.cwd ?? null) : null)
  const isWorkspaceLevel = activeWorkspace === null

  /** 工作区层的筛选（名称/路径子串）。 */
  const workspaceList = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase()
    if (q === '') return workspaceEntries
    return workspaceEntries.filter(
      (entry) =>
        workspaceLabel(entry.cwd).toLowerCase().includes(q) || entry.cwd.toLowerCase().includes(q),
    )
  }, [workspaceEntries, pickerQuery])

  /** 会话层 = 已选工作区（或单工作区直落）的会话，再过筛选词。 */
  const pickerList: SessionSummary[] = useMemo(() => {
    const scoped =
      activeWorkspace === null
        ? pickerSource
        : pickerSource.filter((session) => session.cwd === activeWorkspace)
    const q = pickerQuery.trim().toLowerCase()
    if (q === '') return scoped
    return scoped.filter(
      (session) =>
        (session.title ?? '').toLowerCase().includes(q) ||
        session.cwd.toLowerCase().includes(q) ||
        session.id.toLowerCase().includes(q),
    )
  }, [pickerSource, activeWorkspace, pickerQuery])

  // ---- 恒定帧与各视口的窗口切片 ----
  const termRows = stdout?.rows ?? 24
  /** 帧内容行数：终端行数 − 1（ink 帧自带尾随换行，末行留给光标落点）。 */
  const frameRows = Math.max(1, termRows - 1)
  /** 终端列数（浮层宽度、刻度栏门槛、标题截断都按它算）。 */
  const columns = stdout?.columns ?? 100
  /** 状态栏行数（去掉 context 进度条后固定一行）：正文、浮层视口、刻度居中高度都按它算。 */
  const statusbarLines = 1

  /** 搜索作用范围：回看/子代理转录打开时搜浮层里的条目，否则搜主会话。 */
  const overlayEntries: TranscriptEntry[] | null = transcriptOpen
    ? snapshot.entries
    : agentView !== null && agentView.mode === 'transcript'
      ? (agentEntries ?? EMPTY_ENTRIES)
      : null
  const searchEntries = overlayEntries ?? snapshot.entries
  const searchWidth =
    overlayEntries !== null
      ? Math.max(20, columns - PAD.page * 2 - 10)
      : Math.max(20, columns - PAD.page * 2 - (columns >= RAIL_MIN_COLUMNS ? RAIL_WIDTH : 0))
  /** 搜索分页结果（先节流 30ms 再按页增量扫描，避免长会话每个按键卡一帧）。 */
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([])
  /** 当前分页扫描器的实时条目来源（流式更新走增量 updateEntries，不重建扫描器）。 */
  const searchEntriesRef = useRef<TranscriptEntry[]>(EMPTY_ENTRIES)
  searchEntriesRef.current = searchEntries
  const searchRunRef = useRef<{
    pager: ReturnType<typeof createSearchPager>
    timer: ReturnType<typeof setTimeout> | null
    cancelled: boolean
  } | null>(null)
  const pumpSearchPager = useCallback(
    (run: { pager: ReturnType<typeof createSearchPager>; timer: ReturnType<typeof setTimeout> | null; cancelled: boolean }) => {
      if (run.cancelled || run.timer !== null) return
      const step = (): void => {
        run.timer = null
        if (run.cancelled) return
        const result = run.pager.loadNextPage()
        setSearchMatches(run.pager.getMatches())
        if (!result.done) {
          run.timer = setTimeout(step, 0)
          ;(run.timer as { unref?: () => void }).unref?.()
        }
      }
      run.timer = setTimeout(step, 30)
      ;(run.timer as { unref?: () => void }).unref?.()
    },
    [],
  )
  const searchSourceKey =
    transcriptOpen
      ? 'transcript'
      : agentView !== null && agentView.mode === 'transcript'
        ? `agent:${agentView.file}`
        : 'chat'
  // 只在查询 / 宽度 / 折叠态 / 搜索来源变化时新建分页器；流式快照换 entries 引用不重启整轮扫描。
  useEffect(() => {
    if (!searchOpen || searchQuery.trim() === '') {
      const previous = searchRunRef.current
      if (previous !== null) {
        previous.cancelled = true
        if (previous.timer !== null) clearTimeout(previous.timer)
        searchRunRef.current = null
      }
      setSearchMatches([])
      return undefined
    }
    const previous = searchRunRef.current
    if (previous !== null) {
      previous.cancelled = true
      if (previous.timer !== null) clearTimeout(previous.timer)
    }
    const pager = createSearchPager({
      entries: searchEntriesRef.current,
      width: searchWidth,
      query: searchQuery,
      pageSize: 60,
      visualOptions: { showAffordance: true },
      expandThinking,
      thinkingOverrides,
      toolOverrides,
      toolDefaultOpen,
    })
    const run = { pager, timer: null as ReturnType<typeof setTimeout> | null, cancelled: false }
    searchRunRef.current = run
    pumpSearchPager(run)
    return () => {
      run.cancelled = true
      if (run.timer !== null) clearTimeout(run.timer)
      if (searchRunRef.current === run) searchRunRef.current = null
    }
  }, [
    searchOpen,
    searchQuery,
    searchWidth,
    expandThinking,
    thinkingOverrides,
    toolOverrides,
    toolDefaultOpen,
    searchSourceKey,
    pumpSearchPager,
  ])
  // 流式快照 / 子代理 peek 更新：增量合入（只重扫引用变了的已扫描尾段），不重置分页进度。
  useEffect(() => {
    const run = searchRunRef.current
    if (run === null || run.cancelled || !searchOpen || searchQuery.trim() === '') return
    const changed = run.pager.updateEntries(searchEntries)
    if (changed) setSearchMatches(run.pager.getMatches())
    if (!run.pager.done) pumpSearchPager(run)
  }, [searchEntries, searchOpen, searchQuery, pumpSearchPager])
  const activeMatch =
    searchOpen && searchMatches.length > 0
      ? searchMatches[Math.max(0, Math.min(searchIndex, searchMatches.length - 1))]
      : undefined
  const searchHighlight =
    activeMatch === undefined
      ? null
      : { entryId: activeMatch.entryId, line: activeMatch.line, col: activeMatch.col, length: activeMatch.length }
  /** 当前搜索命中变化时把对应条目行滚到视口顶（回看/子代理/聊天各自的手柄）。 */
  useEffect(() => {
    if (!searchOpen || activeMatch === undefined) return
    const viewport = transcriptOpen
      ? overlayRef.current
      : agentView !== null && agentView.mode === 'transcript'
        ? peekRef.current
        : chatRef.current
    viewport?.scrollToEntryLine(activeMatch.entryId, activeMatch.line)
  }, [searchOpen, activeMatch?.entryId, activeMatch?.line, activeMatch?.col, transcriptOpen, agentView])
  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchIndex(0)
  }, [])
  const stepSearch = useCallback(
    (direction: 1 | -1) => {
      if (searchMatches.length === 0) return
      setSearchIndex((current) =>
        stepMatch(Math.min(current, searchMatches.length - 1), searchMatches.length, direction, true),
      )
    },
    [searchMatches.length],
  )

  /** 回看 / 子代理转录浮层的视口行数（帧内扣掉状态栏与浮层框架）。翻页步长问视口要。 */
  const overlayViewportLines = Math.max(1, frameRows - statusbarLines - TRANSCRIPT_CHROME)
  /** /agents 名单的可见行数（框内扣掉边框、标题与底部提示）。 */
  const agentViewportLines = Math.max(1, frameRows - statusbarLines - AGENTS_OVERLAY_CHROME_ROWS)
  /** /status 卡片可见行数：扣掉边框 2 + 间距 1 + 底部提示 1。 */
  const statusCardViewportLines = Math.max(1, frameRows - statusbarLines - 4)
  /** /usage 浮层可见行数：扣掉 PickerFrame 边框 2 + 标题 1，再扣掉 loading / error 行。 */
  const usageCardViewportLines = Math.max(1, frameRows - statusbarLines - 3)
  const usageVisibleExtra = (usageLoading ? 1 : 0) + (usageError !== null && usageError !== '' ? 1 : 0)
  const usageViewport = Math.max(1, usageCardViewportLines - usageVisibleExtra)
  /** 当前层的行数（工作区层 = 工作区数，会话层 = 会话数）；窗口切片与点击映射都按它算。 */
  const pickerRowCount = isWorkspaceLevel ? workspaceList.length : pickerList.length
  /** 选择器列表窗口：框内除固定框架外全部让给列表（点击行号映射按它 1:1 对齐）。 */
  const pickerListRows = Math.min(
    Math.max(pickerRowCount, 0),
    Math.max(1, frameRows - statusbarLines - PICKER_CHROME),
  )
  /** 窗口起点：选中项尽量居中（fzf 式），两端夹住；列表放得下时等于 0。 */
  const pickerStart = Math.min(
    Math.max(0, pickerIndex - Math.floor((pickerListRows - 1) / 2)),
    Math.max(0, pickerRowCount - pickerListRows),
  )
  const visibleSessions = pickerList.slice(pickerStart, pickerStart + pickerListRows)
  const visibleWorkspaces = workspaceList
    .slice(pickerStart, pickerStart + pickerListRows)
    .map((entry) => ({
      cwd: entry.cwd,
      name: workspaceLabel(entry.cwd),
      count: entry.count,
      latest: entry.latest,
      current: entry.cwd !== '' && entry.cwd === snapshot.status.cwd,
    }))

  // ---- 设置页（/settings）的行模型与窗口切片（几何与 SettingsOverlay 共表）----
  // values 也进来一份：`rows` 字段（记录表）的行数由它决定，行模型不自己存值。
  const allSettingsRows = useMemo(
    () => buildSettingsRows(settingsSections, settingsSection, settingsGroup, settingsValues),
    [settingsSections, settingsSection, settingsGroup, settingsValues],
  )
  const settingsRows = useMemo(
    () =>
      settingsQuery.trim() === ''
        ? allSettingsRows
        : filterSettingsRows(allSettingsRows, settingsSections, settingsQuery),
    [allSettingsRows, settingsSections, settingsQuery],
  )
  const settingsFocusables = useMemo(
    () => focusableRows(settingsRows, settingsSections),
    [settingsRows, settingsSections],
  )
  /** 焦点行 = focusables 里的第 index 个；列表变短时夹住（分区装载前后都安全）。 */
  const settingsFocusRow =
    settingsFocusables[Math.min(settingsIndex, Math.max(0, settingsFocusables.length - 1))] ?? 0
  /** 设置页视口：帧内扣除固定框架（上下边框 2 + 标题 1 + notice 1 + 提示条 1）。 */
  const settingsViewport = Math.max(1, frameRows - statusbarLines - SETTINGS_CHROME)
  const settingsWindow = settingsWindowStart(settingsFocusRow, settingsViewport, settingsRows.length)

  /** 条数的实时镜像（「离开最新」回调里要用当次的条数，回调引用要稳定）。 */
  const entriesLenRef = useRef(0)
  entriesLenRef.current = snapshot.entries.length
  /** 聊天区贴着最新 / 离开最新的切换（回到底部胶囊的数据源）。 */
  const handleChatAtTail = useCallback((atTail: boolean) => {
    setChatAwayFrom(atTail ? null : entriesLenRef.current)
    if (!atTail) {
      chatWasAwayRef.current = true
      return
    }
    if (!chatWasAwayRef.current) return
    chatWasAwayRef.current = false
    const key = readingKeyRef.current
    // 用户主动回到底部：清掉该会话旧阅读位置 + heldReading，下次切回会话应跟尾而不是跳回旧滚动位。
    if (key !== '') readingStoreRef.current?.clearPosition(key)
  }, [])

  /** 视口阅读锚点变化（null = 跟尾）：非 tail 时按住阅读位置并落盘。 */
  const handleReadingAnchorChange = useCallback((anchor: ScrollAnchor | null) => {
    if (anchor === null) return
    const key = readingKeyRef.current
    if (key === '') return
    readingStoreRef.current?.holdPosition(key, {
      anchor: { entryId: anchor.id, line: anchor.offset },
    })
  }, [])

  /** 会话切换/条目载入后恢复已保存的阅读位置（每个会话只恢复一次）。 */
  const sessionKeyNow = snapshot.status.sessionId ?? snapshot.status.sessionPath ?? ''
  readingKeyRef.current = sessionKeyNow
  useEffect(() => {
    if (!readingReady) return
    if (sessionKeyNow === '' || snapshot.entries.length === 0) return
    if (restoredReadingKeyRef.current === sessionKeyNow) return
    const store = readingStoreRef.current
    if (store === null) return
    const position = store.restorePosition(sessionKeyNow)
    store.resetOnConversationChange(sessionKeyNow)
    restoredReadingKeyRef.current = sessionKeyNow
    if (position === null) return
    const index = snapshot.entries.findIndex((entry) => entry.id === position.anchor.entryId)
    if (index < 0) return
    chatRef.current?.setAnchor({
      id: position.anchor.entryId,
      index,
      offset: Math.max(0, position.anchor.line),
    })
  }, [sessionKeyNow, snapshot.entries, readingReady])

  /** 归档页的数据加载（Tab 切页时拉一次；动作之后刷新也走这里）。 */
  const reloadArchived = useCallback((): void => {
    void runtime
      .listArchivedSessions()
      .then((page) => setArchivedList(page.items))
      .catch(() => setArchivedList([]))
  }, [runtime])

  const togglePickerPage = (): void => {
    setPickerArmed(false)
    setPickerBuffer(null)
    setPickerIndex(0)
    setPickerQuery('')
    setPickerNotice(null)
    // 两页的工作区集合不同：切页回工作区层重新选（dsh 总管同语义）。
    setPickerWorkspace(null)
    if (pickerPage === 'active') {
      setPickerPage('archived')
      reloadArchived()
    } else {
      setPickerPage('active')
      void runtime.refreshSessions()
    }
  }

  /** 选择器里的会话动作（改名/置顶/归档/恢复/删除/分叉）统一收口：跑完刷新 + 错误上屏。 */
  const pickerAction = (work: () => Promise<{ ok: boolean; error?: string } | void>): void => {
    void work()
      .then((result) => {
        if (result !== undefined && result.ok === false) setNotice(result.error ?? '操作失败')
        if (pickerPage === 'active') void runtime.refreshSessions()
        else reloadArchived()
      })
      .catch((cause: unknown) =>
        setNotice(cause instanceof Error ? cause.message : String(cause)),
      )
  }

  /**
   * 打开一条会话并回报是否真的切过去了。
   *
   * `session.open` 把加载/写租约等错误收在内部（只发 dsc/notice，Promise 照样 resolve），
   * 所以这里用快照的状态栏会话路径核对：真切成功了 sessionPath 一定是目标那条；
   * 快照没给 sessionPath（测试 / 老宿主）时不判失败，保持旧行为。
   */
  const tryOpenSessionTarget = async (
    targetPath: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      await Promise.resolve(runtime.openSession(targetPath))
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
    }
    const currentPath = runtime.getSnapshot().status.sessionPath
    if (
      currentPath !== undefined &&
      currentPath !== '' &&
      basename(currentPath) !== basename(targetPath)
    ) {
      return {
        ok: false,
        error: `会话没能打开：${basename(targetPath)}（可能被占用或已不可用，详情看会话流）`,
      }
    }
    chatRef.current?.toTail()
    return { ok: true }
  }

  /** 打开当前选中会话（Enter 与「点击已选中行」共用）：归档页先恢复回活动区，成功后再打开。 */
  const openSelectedSession = (): void => {
    const selected = pickerList[pickerIndex]
    if (selected === undefined) {
      setPicker(false)
      setNotice('没有可打开的会话（列表为空或筛选无匹配）')
      return
    }
    setPickerNotice(null)
    const finish = (result: { ok: boolean; error?: string }): void => {
      if (!result.ok) {
        setPickerNotice(result.error ?? '打开会话失败')
        return
      }
      setPicker(false)
      setPickerNotice(null)
    }
    if (pickerPage === 'archived') {
      const targetId = selected.id
      void (async () => {
        try {
          const restored = await runtime.restoreSessions([targetId])
          if (restored.ok === false) {
            setPickerNotice(restored.error ?? '恢复归档会话失败')
            reloadArchived()
            return
          }
          // 恢复是一次 rename：旧归档路径上新文件已经不在，必须用恢复后的活动区路径
          // 打开，否则 openSession 仍按「在归档区里」拒掉。
          const activePath = restored.restoredPaths?.[0] ?? targetId
          reloadArchived()
          finish(await tryOpenSessionTarget(activePath))
        } catch (cause) {
          setPickerNotice(cause instanceof Error ? cause.message : String(cause))
        }
      })()
      return
    }
    void tryOpenSessionTarget(selected.id).then(finish)
  }

  /** 应用当前选中的模型（Enter 与「点击已选中项」共用）。 */
  const applyModel = (): void => {
    const choice = modelList[modelIndex]
    if (choice === undefined) {
      setModelPicker(false)
      setNotice('没有匹配的模型（列表为空或筛选无匹配）')
      return
    }
    setModelPicker(false)
    void runtime.setModel(choice.value)
  }

  /** 应用当前选中的模式（Enter 与「点击已选中项」共用）：回执走 notice。 */
  const applyPreset = (): void => {
    const preset = presetList[presetIndex]
    if (preset === undefined) {
      setPresetPicker(false)
      setNotice('没有匹配的模式（列表为空或筛选无匹配）')
      return
    }
    setPresetPicker(false)
    const mutation = runtime.usePreset(preset.name)
    setNotice(mutation.ok ? mutation.notice ?? `已切换到模式「${preset.label}」` : mutation.error)
  }

  /** 应用当前选中的技能（Enter 与「点击已选中项」共用）：把 /技能名 灌回输入行。 */
  const applySkill = (): void => {
    const skill = skillsList[skillsIndex]
    if (skill === undefined) {
      setSkillsPicker(false)
      setNotice('没有匹配的技能（列表为空或筛选无匹配）')
      return
    }
    if (!skill.enabled) {
      setNotice(`技能 ${skill.name} 已停用：先到桌面端技能中心启用再调用`)
      return
    }
    if (!skill.userInvocable) {
      setNotice(`技能 ${skill.name} 没注册成命令（没有 /${skill.name} 入口），不能这样调用`)
      return
    }
    setSkillsPicker(false)
    setNotice(null)
    setComposerPreset({ text: `/${skill.name} `, token: Date.now() })
  }

  // ---- 0.6.61：设置页的动作（Enter 与鼠标点击共用的唯一真源）----

  /** 写一个设置项：回执进设置页底部 notice 行；成功后就地刷新值表（改动即保存）。 */
  const applySetting = (sectionId: string, key: string, value: SettingsValue): void => {
    void runtime
      .setSettingValue(sectionId, key, value)
      .then((mutation) => {
        if (!mutation.ok) {
          setSettingsNotice({ ok: false, text: mutation.error })
          return
        }
        setSettingsValues((current) => {
          const nextSection = { ...(current[sectionId] ?? {}) }
          const section = settingsSections.find((entry) => entry.id === sectionId)
          const secret =
            section?.fields.some((field) => field.type === 'secret' && field.key === key) === true
          if (secret) {
            // 密钥原文永不驻留 TUI 状态：只更新 <key>Configured 布尔。
            delete nextSection[key]
            nextSection[`${key}Configured`] = typeof value === 'string' && value.trim() !== ''
          } else {
            nextSection[key] = value
          }
          return { ...current, [sectionId]: nextSection }
        })
        setSettingsNotice({ ok: true, text: mutation.notice ?? '已保存' })
        // 思考块默认展开除了新会话语义，当前会话也当场跟着切
        if (sectionId === 'tui' && key === 'reasoningDefaultOpen') setExpandThinking(value === true)
        if (sectionId === 'tui' && key === 'toolDefaultOpen') setToolDefaultOpen(value === true)
        if (sectionId === 'tui' && key === 'processFold') {
          const next = String(value)
          if (next === 'compact' || next === 'standard' || next === 'detailed' || next === 'verbose') {
            setProcessFold(next)
          }
        }
        if (sectionId === 'tui' && key === 'collapseTiming') {
          setCollapseTiming(value === 'next-input' ? 'next-input' : 'completion')
        }
        if (sectionId === 'tui' && key === 'foldedReplies') {
          setFoldedReplies(value === 'final' ? 'final' : 'all')
        }
        if (sectionId === 'tui' && key === 'turnCompleteSound') setTurnCompleteSound(value === true)
        // 状态栏段开关（0.6.62）：就地改 state，关页即见（静默保存，无回执）
        if (sectionId === 'tui' && key.startsWith('statusBar.')) {
          setStatusBarPrefs((current) => ({ ...current, [key.slice('statusBar.'.length)]: value === true }))
        }
        // 动效开关：就地生效（关掉后新动画立刻停，当前画面静态到位）。
        if (sectionId === 'tui' && (key === 'motion.animations' || key === 'motion.starfield')) {
          const field = key.slice('motion.'.length) as 'animations' | 'starfield'
          setMotionPrefs((current) => ({ ...current, [field]: value === true }))
        }
      })
      .catch((cause: unknown) =>
        setSettingsNotice({ ok: false, text: cause instanceof Error ? cause.message : String(cause) }),
      )
  }

  /** 执行分区动作（button 字段）：回执可能带结构化载荷（发布页链接等），TUI 只显示文案。 */
  const runSettingsAction = (sectionId: string, action: string): void => {
    void runtime
      .runSettingAction(sectionId, action)
      .then((mutation) => {
        if (!mutation.ok) {
          setSettingsNotice({ ok: false, text: mutation.error })
          return
        }
        const fallback = mutation.data?.kind === 'url' ? mutation.data.url : '已完成'
        setSettingsNotice({ ok: true, text: mutation.notice ?? fallback })
      })
      .catch((cause: unknown) =>
        setSettingsNotice({ ok: false, text: cause instanceof Error ? cause.message : String(cause) }),
      )
  }

  /** info.copyable 行的复制：/copy 同款（win32 clip / darwin pbcopy / linux wl-copy）。 */
  const copyInfoText = (text: string): void => {
    const writeStdout =
      stdout === undefined
        ? undefined
        : (data: string) => {
            stdout.write(data)
          }
    const runner = (command: string, args: string[], input: string) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) => {
        try {
          const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
          child.on('error', (error) => resolve({ ok: false, error: error.message }))
          child.on('close', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: `${command} 退出码 ${String(code)}` }))
          child.stdin?.end(input)
        } catch (error) {
          resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      })
    const copied =
      clipboardCopier !== undefined
        ? clipboardCopier(text)
        : copyText(text, {
            ...(writeStdout === undefined ? {} : { writeStdout }),
            runner,
          }).then((result) => ({ ok: result.ok, method: result.method, error: result.error }))
    void copied
      .then((result) => {
        if (result.ok) {
          setSettingsNotice({
            ok: true,
            text: `已复制：${text}${result.method === 'osc52' ? ' · OSC 52' : ''}`,
          })
        } else {
          setSettingsNotice({ ok: false, text: `复制失败：${result.error ?? '剪贴板不可用'}` })
        }
      })
      .catch((error: unknown) =>
        setSettingsNotice({
          ok: false,
          text: `复制失败：${error instanceof Error ? error.message : String(error)}`,
        }),
      )
  }

  /** 行 → 字段解析（结构行或下标越界返回 null）。 */
  const settingsFieldAt = (row: SettingsRow | undefined): { sectionId: string; field: SettingsField } | null => {
    if (row === undefined || row.kind !== 'field') return null
    const section = settingsSections.find((entry) => entry.id === row.sectionId)
    const field = section?.fields[row.fieldIndex]
    return field !== undefined ? { sectionId: row.sectionId, field } : null
  }

  /**
   * 记录表单元格定位（行模型里的 `table-cell`）：字段、它所在那一行的记录、这一列。
   * 定位不到（值还没装填 / 宿主换了字段表）返回 null，调用方按「没有这一行」处理。
   */
  const settingsTableCellAt = (
    row: SettingsRow | undefined,
  ): {
    sectionId: string
    field: Extract<SettingsField, { type: 'rows' }>
    column: Extract<SettingsField, { type: 'rows' }>['columns'][number]
    records: Record<string, string>[]
    rowIndex: number
  } | null => {
    if (row === undefined || row.kind !== 'table-cell') return null
    const section = settingsSections.find((entry) => entry.id === row.sectionId)
    const field = section?.fields[row.fieldIndex]
    if (field === undefined || field.type !== 'rows') return null
    const column = field.columns[row.columnIndex]
    if (column === undefined) return null
    const records = tableRecordsOf(settingsValues[row.sectionId], field.key)
    if (records[row.rowIndex] === undefined) return null
    return { sectionId: row.sectionId, field, column, records, rowIndex: row.rowIndex }
  }

  /**
   * 多选项定位（行模型里的 `checks-option`）：这个分区里的那个 `checks` 字段 + 这一项的值。
   * 定位不到（宿主换了字段表 / 值还没装填）返回 null，调用方按「没有这一行」处理。
   */
  const settingsCheckAt = (
    row: SettingsRow | undefined,
  ): { sectionId: string; field: Extract<SettingsField, { type: 'checks' }>; value: string } | null => {
    if (row === undefined || row.kind !== 'checks-option') return null
    const section = settingsSections.find((entry) => entry.id === row.sectionId)
    const field = section?.fields[row.fieldIndex]
    if (field === undefined || field.type !== 'checks') return null
    return { sectionId: row.sectionId, field, value: row.value }
  }

  /**
   * 翻转一个可勾项：勾上就追加、取消就过滤，整组数组走与开关同一条 `applySetting`
   * （改了即保存，不另设「保存」按钮）。数组顺序按勾选先后，宿主存的是同一份值。
   */
  const toggleSettingsCheck = (row: SettingsRow | undefined): void => {
    const hit = settingsCheckAt(row)
    if (hit === null) return
    const current = checksSelected(settingsValues[hit.sectionId], hit.field.key)
    const next = current.includes(hit.value)
      ? current.filter((value) => value !== hit.value)
      : [...current, hit.value]
    applySetting(hit.sectionId, hit.field.key, next)
  }

  /** 行的主动作（Enter 与「点击该行」共用）：switch/select 改值即存，text/number 进编辑。 */
  const activateSettingsRow = (row: SettingsRow | undefined, direction: 1 | -1): void => {
    if (row?.kind === 'section') {
      // 进分区页（0.6.64 两级导航）：焦点与草稿归零；Esc 由键盘分支逐级退栈
      setSettingsSection(row.sectionId)
      setSettingsIndex(0)
      setSettingsEdit(null)
      return
    }
    if (row?.kind === 'group') {
      // 进组子页（dsh 同款）：焦点与草稿归零；Esc 由键盘分支先退子页再关页
      setSettingsGroup({ sectionId: row.sectionId, groupId: row.groupId })
      setSettingsIndex(0)
      setSettingsEdit(null)
      return
    }
    if (row?.kind === 'hint') {
      if (row.jump === 'model-picker') {
        setSettingsOpen(false)
        setModelPicker(true)
        setModelIndex(0)
        setModelQuery('')
      } else if (row.jump === 'usage') {
        setSettingsOpen(false)
        openUsageRef.current()
      }
      return
    }
    if (row?.kind === 'checks-option') {
      // 多选项：Enter / 空格都是「翻转这一项」，点一下也走这里（改了即保存）。
      toggleSettingsCheck(row)
      return
    }
    if (row?.kind === 'table-add') {
      // 记录表末尾那行：「加一条」= 追加一条空记录，值由宿主在 save 里补默认。
      const section = settingsSections.find((entry) => entry.id === row.sectionId)
      const field = section?.fields[row.fieldIndex]
      if (field === undefined || field.type !== 'rows') return
      const records = tableRecordsOf(settingsValues[row.sectionId], field.key)
      applySetting(row.sectionId, field.key, [...records, {}])
      return
    }
    const cell = settingsTableCellAt(row)
    if (cell !== null) {
      // 记录表单元格：下拉按 ←→ 循环选项；文本进编辑态（草稿初值 = 这一格的当前值）。
      const current = cell.records[cell.rowIndex]?.[cell.column.key] ?? ''
      if (cell.column.type === 'select') {
        const options = cell.column.options
        if (options.length === 0) return
        const at = options.findIndex((option) => option.value === current)
        const next = options[(((at + direction) % options.length) + options.length) % options.length] ?? options[0]
        if (next !== undefined) {
          applySetting(
            cell.sectionId,
            cell.field.key,
            cell.records.map((entry, index) => (index === cell.rowIndex ? { ...entry, [cell.column.key]: next.value } : entry)),
          )
        }
        return
      }
      setSettingsEdit({ sectionId: cell.sectionId, key: cell.field.key, draft: current, row: cell.rowIndex, column: cell.column.key })
      return
    }
    const hit = settingsFieldAt(row)
    if (hit === null) return
    const { sectionId, field } = hit
    if (field.type === 'switch') {
      applySetting(sectionId, field.key, settingsValues[sectionId]?.[field.key] === true ? false : true)
      return
    }
    if (field.type === 'select') {
      const options = field.options
      if (options.length === 0) return
      const current = String(settingsValues[sectionId]?.[field.key] ?? '')
      const at = options.findIndex((option) => option.value === current)
      const next = options[(((at + direction) % options.length) + options.length) % options.length] ?? options[0]
      if (next !== undefined) applySetting(sectionId, field.key, next.value)
      return
    }
    if (field.type === 'text' || field.type === 'number') {
      const current = settingsValues[sectionId]?.[field.key]
      setSettingsEdit({ sectionId, key: field.key, draft: current === undefined ? '' : String(current) })
      return
    }
    if (field.type === 'secret') {
      // 永不回显旧值：草稿从空串开始，留空 Enter 表示不修改。
      setSettingsEdit({ sectionId, key: field.key, draft: '' })
      return
    }
    if (field.type === 'button') {
      runSettingsAction(sectionId, field.action)
      return
    }
    if (field.type === 'info' && field.copyable === true) copyInfoText(field.text)
  }

  /** 编辑态 Enter：number 先校验（非法留编辑态弹红，对齐 dsh），text 直接入库。 */
  const commitSettingsEdit = (): void => {
    if (settingsEdit === null) return
    if (settingsEdit.row !== undefined && settingsEdit.column !== undefined) {
      // 记录表的文本格：把这一格写回整张表（数组整体保存，宿主收的是完整记录表）。
      const cell = settingsTableCellAt(settingsRows[settingsFocusRow])
      if (cell === null || cell.field.key !== settingsEdit.key || cell.rowIndex !== settingsEdit.row || cell.column.key !== settingsEdit.column) {
        setSettingsEdit(null)
        return
      }
      const typed = settingsEdit.draft
      // 正则只在非空时提示性检查；宿主 save() 仍会再校验一次（这里不假装把住了关）。
      const pattern = cell.column.type === 'text' ? cell.column.pattern : undefined
      if (typed !== '' && pattern !== undefined && !matchesSettingsPattern(pattern, typed)) {
        setSettingsNotice({ ok: false, text: `${cell.column.label} 这一格不符合格式：${typed}` })
        return
      }
      setSettingsEdit(null)
      applySetting(
        cell.sectionId,
        cell.field.key,
        cell.records.map((entry, index) => (index === cell.rowIndex ? { ...entry, [cell.column.key]: typed } : entry)),
      )
      return
    }
    const hit = settingsFieldAt(settingsRows[settingsFocusRow])
    if (hit === null || !('key' in hit.field) || hit.field.key !== settingsEdit.key) {
      setSettingsEdit(null)
      return
    }
    if (hit.field.type === 'number') {
      const parsed = Number(settingsEdit.draft)
      const invalid =
        settingsEdit.draft.trim() === '' ||
        Number.isNaN(parsed) ||
        (hit.field.min !== undefined && parsed < hit.field.min) ||
        (hit.field.max !== undefined && parsed > hit.field.max)
      if (invalid) {
        const range = `${hit.field.min ?? '-∞'}–${hit.field.max ?? '∞'}`
        setSettingsNotice({ ok: false, text: `无效输入：需要 ${range} 之间的数字` })
        return
      }
      setSettingsEdit(null)
      applySetting(hit.sectionId, hit.field.key, parsed)
      return
    }
    if (hit.field.type === 'secret') {
      const next = settingsEdit.draft.trim()
      setSettingsEdit(null)
      if (next === '') {
        setSettingsNotice({ ok: true, text: '未输入新密钥，已保持原配置不变' })
        return
      }
      applySetting(hit.sectionId, hit.field.key, next)
      return
    }
    setSettingsEdit(null)
    if (hit.field.type === 'text') applySetting(hit.sectionId, hit.field.key, settingsEdit.draft)
  }

  // ---- 0.6.57：双击 Esc 撤回上一轮 ----
  /**
   * 撤回上一轮（对齐 codex 的 backtrack 语义、dsh 的 fork 实现）：fork 出
   * 「最后一条用户消息之前」的新会话并切换过去，原话放回输入框改完重发；
   * 原会话原样保留（不删任何条目，/resume 里随时找回）。
   */
  const rewindLastTurn = (): void => {
    const path = snapshot.status.sessionId
    if (path === null || path === '') {
      setNotice('还没有对话可撤回')
      return
    }
    void runtime
      .listUserMessages(path)
      .then(async (messages) => {
        const last = messages[messages.length - 1]
        if (last === undefined) return '这个会话还没有用户消息，没得撤'
        const fork = await runtime.forkSession(path, messages.length - 1)
        if (!fork.ok) return fork.error === '' ? '撤回失败' : fork.error
        await runtime.openSession(fork.path)
        setComposerPreset((current) => ({ text: last, token: current.token + 1 }))
        chatRef.current?.toTail()
        clearAttachments()
        return '已撤回上一轮，原话已放回输入框（原会话保留在 /resume）'
      })
      .then((message) => {
        if (typeof message === 'string') setNotice(message)
      })
      .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
  }

  // ---- 0.6.57：剪贴板贴图与附件芯片 ----
  /** Ctrl+V：剪贴板里是图就挂芯片（提交时读成 data URL），是文本就并入草稿。 */
  const handlePaste = (): void => {
    if (pastePending.current) {
      setNotice('剪贴板读取中，请稍候再试…')
      return
    }
    pastePending.current = true
    const read = clipboardReader ?? readClipboardImage
    void read()
      .then((result) => {
        if (result.kind === 'image') {
          attachmentSeq.current += 1
          const id = attachmentSeq.current
          setAttachments((current) => [
            ...current,
            {
              id,
              path: result.path,
              name: result.path.split(/[\\/]/).pop() ?? result.path,
              temp: result.temp === true,
            },
          ])
          setNotice(`已附加图片 #${id}（点击芯片预览，Enter 随消息发送）`)
          return
        }
        if (result.kind === 'text' && result.text.trim() !== '') {
          setComposerPreset((current) => ({
            text: draftRef.current + result.text,
            token: current.token + 1,
          }))
          return
        }
        setNotice('剪贴板里没有图片（文字粘贴交给终端，Ctrl+V 只接图）')
      })
      .catch(() => setNotice('剪贴板读取失败'))
      .finally(() => {
        pastePending.current = false
      })
  }

  /** 摘下一枚附件芯片。 */
  const removeAttachment = (id: number): void => {
    const removed = attachmentsRef.current.find((att) => att.id === id)
    if (removed !== undefined && removed.temp === true) cleanupClipboardTempFile(removed.path)
    setAttachments((current) => current.filter((att) => att.id !== id))
  }

  /** 点附件芯片：开这张图的预览。 */
  const previewAttachment = (id: number): void => {
    const att = attachments.find((item) => item.id === id)
    if (att === undefined) return
    setPreview({ title: att.name, sources: [{ path: att.path }], index: 0 })
  }

  /** 点会话流里的图片行：预览历史消息带的图（data URL 现场落临时文件解码）。 */
  const handlePreviewImages = useCallback((images: string[]) => {
    setPreview({
      title: `图片（${images.length} 张）`,
      sources: images.map((dataUrl) => ({ dataUrl })),
      index: 0,
    })
  }, [])

  // ---- 0.6.57：子代理查看 ----
  /** 打开某个代理/后台会话的只读转录（peek 不改文件；fromList = 从 /agents 名单进入）。 */
  const openAgentTranscript = useCallback(
    (file: string, title: string, fromList = false) => {
      const seq = agentPeekSeqRef.current + 1
      agentPeekSeqRef.current = seq
      setAgentView({ mode: 'transcript', file, title, ...(fromList ? { fromList: true } : {}) })
      setAgentEntries(null)
      setAgentPeekError(null)
      lastPeek.current = Date.now()
      void runtime
        .peekTranscript(file)
        .then((entries) => {
          if (agentPeekSeqRef.current !== seq) return
          setAgentEntries(entries)
          setAgentPeekError(null)
        })
        .catch((cause: unknown) => {
          if (agentPeekSeqRef.current !== seq) return
          setAgentEntries([])
          setAgentPeekError(cause instanceof Error ? cause.message : String(cause))
        })
    },
    [runtime],
  )

  /**
   * 子代理转录「跟活」（旧账修正）：原先只在打开那一刻 peek 一次，之后永远冻着——队友
   * 干到哪都看不见（用户报的「点进子代看不到工作过程」）。现在打开期间跟着父转录的每次
   * 快照更新重新取一次，节流到 ≥400ms（每次都是一次 `Session.load` + 全量重放，文件大
   * 时是重活）；关闭即停，过期回包按 cancelled 丢掉。
   */
  useEffect(() => {
    if (agentView === null || agentView.mode !== 'transcript') return
    const file = agentView.file
    const seq = agentPeekSeqRef.current
    let cancelled = false
    const wait = Math.max(0, PEEK_REFRESH_MS - (Date.now() - lastPeek.current))
    const timer = setTimeout(() => {
      if (cancelled) return
      lastPeek.current = Date.now()
      void runtime
        .peekTranscript(file)
        .then((entries) => {
          if (cancelled || agentPeekSeqRef.current !== seq) return
          setAgentEntries(entries)
          setAgentPeekError(null)
        })
        .catch((cause: unknown) => {
          if (cancelled || agentPeekSeqRef.current !== seq) return
          setAgentEntries([])
          setAgentPeekError(cause instanceof Error ? cause.message : String(cause))
        })
    }, wait)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [agentView, snapshot, runtime])

  useEffect(() => {
    setAgentPrompt(null)
  }, [agentView !== null, agentView?.mode, agentIndex])

  /** 子代理卡点击：打开它的只读转录。引用要稳定——`Entry` 是 memo 的，内联箭头会让它每帧重渲染。 */
  const handleOpenAgent = useCallback(
    (file: string) => openAgentTranscript(file, shortId(file)),
    [openAgentTranscript],
  )

  /** /agents 打开名单浮层（命令 ui 回调）。 */
  const openAgents = useCallback(() => {
    setAgentView({ mode: 'list' })
    setAgentIndex(0)
  }, [])

  /** 当前正在接收鼠标/键盘转录操作的视口（回看/子代理转录优先，否则聊天区）。 */
  const activeTranscriptViewport = useCallback((): TranscriptViewportApi | null => {
    if (transcriptOpen) return overlayRef.current
    if (agentView !== null && agentView.mode === 'transcript') return peekRef.current
    return chatRef.current
  }, [transcriptOpen, agentView])

  /** 复制当前选区（Ctrl+C / Ctrl+Shift+C / Cmd+C / 右键）；无选区返回 false 交给原键位。 */
  const copySelectionText = useCallback((): boolean => {
    const viewport = activeTranscriptViewport()
    const transcriptText = viewport?.getSelectionText() ?? ''
    const text = transcriptText !== '' ? transcriptText : composerSelectionRef.current
    if (text === '') return false
    const writeStdout =
      stdout === undefined
        ? undefined
        : (data: string) => {
            stdout.write(data)
          }
    const runner = (command: string, args: string[], input: string) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) => {
        try {
          const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
          child.on('error', (error) => resolve({ ok: false, error: error.message }))
          child.on('close', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: `${command} 退出码 ${String(code)}` }))
          child.stdin?.end(input)
        } catch (error) {
          resolve({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      })
    const copied =
      clipboardCopier !== undefined
        ? clipboardCopier(text)
        : copyText(text, {
            ...(writeStdout === undefined ? {} : { writeStdout }),
            runner,
            ...(capabilities.isTmux ? { tmux: true } : {}),
          }).then((result) => ({ ok: result.ok, method: result.method, error: result.error }))
    void copied
      .then((result) => {
        if (result.ok) setNotice(`已复制选中文本（${String(text.length)} 字符${result.method === 'osc52' ? ' · OSC 52' : ''}）`)
        else setNotice(`复制失败：${result.error ?? '剪贴板不可用'}`)
      })
      .catch((error: unknown) => setNotice(`复制失败：${error instanceof Error ? error.message : String(error)}`))
    return true
  }, [activeTranscriptViewport, stdout, clipboardCopier, capabilities.isTmux])

  /** 主题选择器（/theme）：实时预览；Esc 还原到打开前的主题；Enter 落盘。 */
  const previewTheme = useCallback((index: number) => {
    const themes = listThemes()
    if (themes.length === 0) return
    const safe = ((index % themes.length) + themes.length) % themes.length
    const theme = themes[safe]!
    applyTheme(theme.id)
    setThemeName(theme.id)
    setThemeIndex(safe)
    setThemeRevision((current) => current + 1)
  }, [])
  const openThemePicker = useCallback(() => {
    const themes = listThemes()
    const current = themes.findIndex((theme) => theme.id === activeTheme())
    themeOriginal.current = activeTheme()
    setThemeIndex(current < 0 ? 0 : current)
    setThemePicker(true)
  }, [])
  const cancelThemePicker = useCallback(() => {
    applyTheme(themeOriginal.current)
    setThemeName(activeTheme())
    setThemeRevision((current) => current + 1)
    setThemePicker(false)
  }, [])
  const commitThemePicker = useCallback(() => {
    const themes = listThemes()
    const theme = themes[Math.max(0, Math.min(themeIndex, themes.length - 1))]
    if (theme === undefined) return
    applyTheme(theme.id)
    setThemeName(theme.id)
    setThemeRevision((current) => current + 1)
    saveTuiPrefs({ theme: theme.id, themeAuto: false })
    setTuiPrefs((current) => ({ ...current, theme: theme.id, themeAuto: false }))
    setThemePicker(false)
    setHomeOpen(false)
    setNotice(`主题已切换：${theme.label}（${theme.id}）`)
  }, [themeIndex])
  /** 键位表 / 快捷键指南（? 与 /keymap 共用）。 */
  const openKeymap = useCallback((title: string) => {
    setKeymapTitle(title)
    setKeymapIndex(0)
    setKeymapOpen(true)
  }, [])

  /** 真正调用系统 opener（仅在策略放行或用户已确认后调用）。 */
  const launchExternalLink = useCallback((url: string, confirmed: boolean) => {
    const result = openLink(url, {
      confirm: () => confirmed,
      opener: (target, info) => {
        // 平台 opener 由 links.ts 统一构造（Windows 走 rundll32，不过 cmd /c start，避免
        // URL 查询串里的 & | 被 shell 解析成额外命令）。
        if (info.command === null) {
          return { ok: false, error: `当前平台不支持打开链接：${target}` }
        }
        try {
          const child = spawn(info.command.command, [...info.command.args], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          })
          child.on('error', () => setNotice(`打开链接失败：${target}`))
          child.unref()
          return true
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      },
    })
    if (!result.ok) setNotice(`打开链接失败：${result.error ?? '不支持的链接'}`)
    else setNotice(`已打开链接：${result.url ?? url}`)
  }, [])

  /** 打开链接（Markdown 点击）：安全策略拦截可执行 / UNC；本地文件弹一次确认；远程放行。 */
  const openExternalLink = useCallback(
    (url: string) => {
      const decision = linkOpenPolicy(url)
      if (decision.policy === 'block') {
        setNotice(`已拒绝打开链接：${decision.reason ?? '不安全的链接'}`)
        return
      }
      if (decision.policy === 'confirm') {
        setLinkConfirm({ url })
        return
      }
      launchExternalLink(url, false)
    },
    [launchExternalLink],
  )

  /** 打开设置页（/settings [搜索词] 命令入口）：同步拿分区表，值表逐分区异步装填。 */
  const openSettings = useCallback((query = '') => {
    const sections = runtime.getSettingsSections()
    setSettingsSections(sections)
    setSettingsValues({})
    setSettingsIndex(0)
    setSettingsEdit(null)
    setSettingsNotice(null)
    setSettingsGroup(null)
    setSettingsSection(null)
    setSettingsQuery(query.trim())
    setSettingsOpen(true)
    for (const section of sections) {
      void runtime
        .getSectionValues(section.id)
        .then((sectionValues) => {
          setSettingsValues((current) => ({ ...current, [section.id]: sectionValues }))
        })
        .catch(() => {
          // 单个分区取值失败不拖垮整页：空表 = 控件显示占位，保存时由后端报错
          setSettingsValues((current) => ({ ...current, [section.id]: {} }))
        })
    }
  }, [runtime])

  /** 拉用量统计（/usage 与 /status 共用；代际号防关闭重开后的慢回包覆盖新结果）。 */
  const loadUsageStats = useCallback(() => {
    setUsageLoading(true)
    setUsageError(null)
    const requestId = usageRequestRef.current + 1
    usageRequestRef.current = requestId
    const read = (runtime as { usageStats?: () => Promise<UsageStatsView> }).usageStats
    if (typeof read !== 'function') {
      setUsageLoading(false)
      setUsageError('当前宿主不支持用量统计')
      return
    }
    void read
      .call(runtime)
      .then((stats) => {
        if (usageRequestRef.current !== requestId) return
        setUsageStats(stats)
        setUsageLoading(false)
      })
      .catch((cause: unknown) => {
        if (usageRequestRef.current !== requestId) return
        setUsageLoading(false)
        setUsageError(cause instanceof Error ? cause.message : String(cause))
      })
  }, [runtime])

  /** `/usage`：拉用量统计并打开富卡片（浮层由 usageOpen 状态控制）。 */
  const openUsage = useCallback(() => {
    setUsageOpen(true)
    setUsageScroll(0)
    loadUsageStats()
  }, [loadUsageStats])
  openUsageRef.current = openUsage

  /** `/side <问题>`：发起只读旁问；Esc 可取消进行中的请求。 */
  const startSideAsk = useCallback(
    (question: string, quote = '') => {
      const ask = (runtime as {
        sideAsk?: (
          question: string,
          quote: string,
          requestId: string,
          provider: string,
          model: string,
        ) => Promise<{ text: string; model: string; ms: number; stopped: boolean }>
      }).sideAsk
      if (typeof ask !== 'function') {
        setNotice('当前宿主不支持旁问（sideAsk）')
        return
      }
      const requestId = `side-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
      setSideAsk({ question, quote, phase: 'loading', requestId })
      void ask
        .call(runtime, question, quote, requestId, snapshot.status.provider ?? '', snapshot.status.model)
        .then((result) => {
          setSideAsk((current) =>
            current !== null && current.requestId === requestId
              ? { ...current, phase: 'done', result }
              : current,
          )
        })
        .catch((cause: unknown) => {
          setSideAsk((current) =>
            current !== null && current.requestId === requestId
              ? {
                  ...current,
                  phase: 'error',
                  error: cause instanceof Error ? cause.message : String(cause),
                }
              : current,
          )
        })
    },
    [runtime, snapshot.status.provider, snapshot.status.model],
  )

  useEffect(() => {
    setPickerPreviewScroll(0)
  }, [pickerIndex, pickerWorkspace, pickerPage, picker])

  /** 拉取当前仓库的工作树列表（工作树浮层打开/刷新用）。 */
  const reloadWorktrees = useCallback(
    (repo: string) => {
      worktreeRepoRef.current = repo
      const list = (runtime as {
        listWorktrees?: (input: { repo: string }) => Promise<ManagedWorktreeView[]>
      }).listWorktrees
      if (typeof list !== 'function') {
        setWorktrees([])
        setWorktreeLoading(false)
        setWorktreeError('当前宿主不支持工作树管理')
        return
      }
      setWorktreeLoading(true)
      setWorktreeError(null)
      const requestId = worktreeRequestRef.current + 1
      worktreeRequestRef.current = requestId
      void list
        .call(runtime, { repo })
        .then((rows) => {
          if (worktreeRequestRef.current !== requestId || worktreeRepoRef.current !== repo) return
          setWorktrees(rows)
          setWorktreeIndex((current) => Math.max(0, Math.min(current, Math.max(0, rows.length - 1))))
          setWorktreeLoading(false)
        })
        .catch((cause: unknown) => {
          if (worktreeRequestRef.current !== requestId || worktreeRepoRef.current !== repo) return
          setWorktrees([])
          setWorktreeLoading(false)
          setWorktreeError(cause instanceof Error ? cause.message : String(cause))
        })
    },
    [runtime],
  )

  const openWorktreeOverlay = useCallback(() => {
    const repo = snapshot.status.cwd ?? ''
    worktreeRepoRef.current = repo
    setWorktreeOpen(true)
    // 清掉上一个仓库的旧列表，加载期间显示读取态（F-34）。
    setWorktrees([])
    setWorktreeIndex(0)
    setWorktreeConfirm(null)
    setWorktreeError(null)
    reloadWorktrees(repo)
  }, [reloadWorktrees, snapshot.status.cwd])

  /** 工作树浮层开着时源仓库变了：清旧列表并按新仓库重拉（F-34）。 */
  const worktreeRepoNow = snapshot.status.cwd ?? ''
  useEffect(() => {
    if (worktreeRepoRef.current === worktreeRepoNow) return
    worktreeRepoRef.current = worktreeRepoNow
    if (!worktreeOpen) return
    setWorktrees([])
    setWorktreeIndex(0)
    setWorktreeConfirm(null)
    setWorktreeError(null)
    reloadWorktrees(worktreeRepoNow)
  }, [worktreeRepoNow, worktreeOpen, reloadWorktrees])

  /**
   * 打开某条工作树关联会话（Enter / 点击共用）：已归档会话先恢复再打开；
   * 只有真正调用 openSession 之后才关闭浮层，失败留在列表上（F-35）。
   */
  const openWorktreeSession = useCallback(
    (session: string): void => {
      const known = snapshot.sessions.find((item) => item.id === session)
      const archived = known?.archivedAt !== undefined
      const run = async (): Promise<void> => {
        let targetPath = session
        if (archived) {
          const restored = await runtime.restoreSessions([session])
          if (restored.ok === false) {
            setNotice(restored.error ?? '恢复归档会话失败')
            return
          }
          // 同 /resume 归档页：恢复后必须用新活动区路径打开（旧路径仍带 .archived 前缀）。
          targetPath = restored.restoredPaths?.[0] ?? session
        }
        try {
          await Promise.resolve(runtime.openSession(targetPath))
        } catch (cause) {
          setNotice(cause instanceof Error ? cause.message : String(cause))
          return
        }
        const currentPath = runtime.getSnapshot().status.sessionPath
        if (
          currentPath !== undefined &&
          currentPath !== '' &&
          basename(currentPath) !== basename(targetPath)
        ) {
          setNotice(`会话没能打开：${basename(targetPath)}（可能被占用或已不可用，详情看会话流）`)
          return
        }
        setWorktreeOpen(false)
      }
      void run().catch((cause: unknown) => {
        setNotice(cause instanceof Error ? cause.message : String(cause))
      })
    },
    [runtime, snapshot.sessions],
  )

  /** 会话选择器右侧预览加载器（按页读 peekTranscript 并投影为预览行）。 */
  const sessionPreviewLoader = useCallback(
    async (session: { id: string }, page: number) => {
      if (typeof runtime.peekTranscript !== 'function') return { lines: [], hasMore: false }
      const entries = await runtime.peekTranscript(session.id)
      return previewPageOfEntries(entries, page)
    },
    [runtime],
  )

  /** 打开会话选择器（/resume 命令、输入框 ⌸ 按钮、点击入口共用一条通道）。 */
  const openSessionPicker = useCallback(() => {
    setPicker(true)
    setPickerIndex(0)
    setPickerQuery('')
    setPickerPage('active')
    setPickerWorkspace(null)
    setPickerPreviewScroll(0)
    setPickerNotice(null)
    void runtime.refreshSessions()
  }, [runtime])

  /** 工作区层的 Enter/再点：钻进该工作区的会话列表（清筛选，焦点回顶）。 */
  const enterWorkspace = (index: number): void => {
    const entry = workspaceList[index]
    if (entry === undefined) return
    setPickerWorkspace(entry.cwd)
    setPickerIndex(0)
    setPickerQuery('')
    setPickerArmed(false)
    setPickerNotice(null)
  }

  /** 名单浮层的行（按会话分组：当前会话置顶、其他会话只列在跑的；与渲染同一条装配规则）。 */
  const agentRows =
    agentView !== null && agentView.mode === 'list'
      ? buildAgentRows(runtime.listTeammates(), snapshot.sessionStates, {
          ...(snapshot.status.sessionId === null || snapshot.status.sessionId === undefined || snapshot.status.sessionId === ''
            ? {}
            : { currentSessionId: snapshot.status.sessionId }),
          ...(snapshot.status.sessionPath === undefined || snapshot.status.sessionPath === ''
            ? {}
            : { currentSessionPath: snapshot.status.sessionPath }),
          ...(sessionTitle === '' ? {} : { currentSessionTitle: sessionTitle }),
          sessions: snapshot.sessions,
        })
      : []

  // 名册变短（收工/移除/切会话过滤）后把选中项夹回范围内，避免停在已不存在的行上。
  useEffect(() => {
    if (agentView === null || agentView.mode !== 'list') return
    const maxIndex = Math.max(0, agentRows.length - 1)
    setAgentIndex((current) => Math.max(0, Math.min(current, maxIndex)))
  }, [agentView, agentRows.length])

  // ---- 卡片鼠标动作（与按键一一等价；键盘路由仍是唯一真源，这里只是映射）----
  const handleApprovalAction = (action: ApprovalAction): void => {
    if (approval === null) return
    // 硬地板在鼠标入口同样只允许拒绝（宿主还有一道兜底，这里保持防御深度一致）。
    if (approval.hardline === true) {
      if (action === 'reject') runtime.answerApproval('reject')
      return
    }
    if (action === 'allow-once') runtime.answerApproval('allow-once')
    else if (action === 'allow-session') {
      if (approval.scopes.includes('session')) runtime.answerApproval('allow-session')
    } else if (action === 'allow-always') {
      if (approval.scopes.includes('always')) runtime.answerApproval('allow-always')
    } else if (action === 'reject') runtime.answerApproval('reject')
    else if (action === 'toggle-diff') setApprovalExpanded((current) => !current)
  }

  const handlePlanAction = (action: PlanAction | 'toggle'): void => {
    if (action === 'approve') runtime.answerPlan('approved')
    else if (action === 'reject') runtime.answerPlan('rejected')
    else if (action === 'feedback') setPlanFeedback(true)
    else if (action === 'toggle') setPlanExpanded((current) => !current)
  }

  const handleAskOption = (option: number): void => {
    if (question === null || currentQuestion === undefined) return
    if (currentQuestion.multiSelect) {
      setAskChecked((current) =>
        current.includes(option)
          ? current.filter((position) => position !== option)
          : [...current, option],
      )
      return
    }
    const chosen = currentQuestion.options[option]
    if (chosen === undefined) return
    recordAskAnswer(chosen.label)
  }

  /**
   * 把一次「左键按下」派发给命中区：选择器/浮层优先，其余交给登记过的命中区（卡片页脚按钮、
   * 提问选项、回底提示条、附件与后台芯片、图片行、刻度列…）。
   *
   * 几何**点击时才现量**（`absoluteTop` / `measuredHeight` 读的是上一帧的 yoga 结果）：
   * 注册时量到的是更早的尺寸，而点击离上一次绘制总有一段人手时差——现量才跟得上节流渲染。
   *
   * 返回**这次按下的去向**：认拖动的区（刻度列）被按下时要把拖动会话开在它
   * 身上（见 `dragTarget`）——按住划 = 一连串跳到那一行，且只有从那个区上按下去的才认。
   */
  function dispatchMouseClick(col: number, row: number, shift = false): ClickEntry | null {
    const tryRegions = (): ClickEntry | null => {
      for (const entry of clickRegions.current) {
        const top = absoluteTop(entry.node.current)
        const height = measuredHeight(entry.node.current)
        if (top === null || height === null) continue
        if (entry.hit(col - 1, row - 1, top, height, shift)) return entry
      }
      return null
    }
    if (picker) {
      if (pickerBuffer !== null) return null // 改名输入态不响应鼠标
      // 预览「加载更多」等选择器内部点击区优先于列表行映射。
      const region = tryRegions()
      if (region !== null) return region
      // 列表行从「顶边框+标题+筛选行」之后起排（改名行再往下顺延一行）。
      const listTop = 3 + (pickerBuffer !== null ? 1 : 0)
      const row0 = row - 1 - listTop
      if (row0 < 0 || row0 >= pickerListRows) return null
      const hit = pickerStart + row0
      // 两级行结构相同（listTop/切片一致）：工作区层再点 = 钻入，会话层再点 = 打开。
      if (hit !== pickerIndex) {
        setPickerIndex(hit)
        return null
      }
      if (isWorkspaceLevel) enterWorkspace(hit)
      else openSelectedSession()
      return null
    }
    if (modelPicker || presetPicker || skillsPicker) {
      // 迁移到 ListSelection 后的列表行/筛选/分页命中都在组件注册的点击区里；
      // 这里不再用固定 row - 4 映射原始列表下标（长列表滚动/筛选时会错行）。
      return tryRegions()
    }
    if (settingsOpen) {
      if (settingsEdit !== null) return null // 草稿由键盘独占（对齐 dsh 的编辑态）
      // 列表行从「外框顶边 + 标题行」之后起排，滚动窗口与组件共用同一份行模型
      const slice = row - 1 - SETTINGS_LIST_TOP
      if (slice < 0 || slice >= settingsViewport) return null
      const target = settingsRows[settingsWindow + slice]
      if (
        target === undefined ||
        (target.kind !== 'field' &&
          target.kind !== 'hint' &&
          target.kind !== 'group' &&
          target.kind !== 'section' &&
          target.kind !== 'table-cell' &&
          target.kind !== 'table-add' &&
          target.kind !== 'checks-option')
      ) {
        return null
      }
      const fields = settingsSections.find((section) => section.id === target.sectionId)?.fields ?? []
      if (!isFocusableRow(target, fields)) return null
      activateSettingsRow(target, 1)
      return null
    }
    // 卡片页脚按钮 / 提问选项 / 回底提示条 / 附件与后台芯片 / 图片行：点击时现量
    // 几何（避免节流渲染导致的滞后），再询问判定函数；谁命中谁消费。
    for (const entry of clickRegions.current) {
      const top = absoluteTop(entry.node.current)
      const height = measuredHeight(entry.node.current)
      if (top === null || height === null) continue
      if (entry.hit(col - 1, row - 1, top, height, shift)) return entry
    }
    return null
  }

  /**
   * 把一次「按住划」（SGR 1002 的 32 号事件）派发给**按下时开在这上面的那个拖动区**
   * （刻度列）。
   *
   * 为什么要有会话：没有它，终端报的每一个「按住移动」都要拿去问所有认拖动的区——
   * 只要行落在刻度块那一段、列碰巧对上，正文里按住划一下就把视图跳走（用户报障：
   * 「左键点任意位置都被当成点滚动条」）。会话只从**按下**开（`dispatchMouseClick` 的
   * 返回值），松手即关；命中判定里的列判定也照旧生效——手划出刻度列就停，划回来接着跟手。
   */
  function dispatchMouseDrag(col: number, row: number): void {
    const entry = dragTarget.current
    if (entry === null) return
    // 区已注销（换会话/开浮层把聊天区卸了）：会话作废
    if (!clickRegions.current.has(entry)) {
      dragTarget.current = null
      return
    }
    const top = absoluteTop(entry.node.current)
    const left = absoluteLeft(entry.node.current)
    const width = measuredWidth(entry.node.current)
    const height = measuredHeight(entry.node.current)
    if (top === null || height === null || left === null || width === null) return
    if (col - 1 < left || col - 1 >= left + width) return
    if (entry.dragMove !== undefined) entry.dragMove(col - 1, row - 1, top, height)
    else entry.hit(col - 1, row - 1, top, height)
  }

  useTuiInput((input, key) => {
    // 终端焦点事件（DECSET 1004）：`ESC [ I` 聚焦、`ESC [ O` 失焦（Ink 剥掉前导 ESC）。
    const focusKind = focusInputKind(input)
    if (focusKind !== null) {
      focusedRef.current = focusKind === 'focus-in'
      return
    }
    // 外部编辑器占用（终端已交还）：App 不处理 Esc / 全局键（Esc 取消归 Composer）。
    if (externalEditorBusyRef.current) return
    // 括弧粘贴（DECSET 2004）：起止标记之间 App 顶层不处理任何键（Composer 负责整段插入）。
    if (isBracketedPasteStart(input)) {
      bracketedPasteRef.current = true
      return
    }
    if (bracketedPasteRef.current) {
      if (isBracketedPasteEnd(input)) bracketedPasteRef.current = false
      return
    }
    if (isBracketedPasteEnd(input)) return
    // Esc 单一归属：Composer 子状态（搜索 / 补全面板 / 选区 / 外编 / Vim）消费时 App 直接返回，
    // 不打断回合、不进入双击撤回。Vim 不再依赖「草稿是否为空」判断。
    if (key.escape && composerEscapeClaimRef.current?.() === true) {
      lastEsc.current = 0
      return
    }
    // SGR 鼠标事件最顶层拦截：滚轮按状态路由，左键点击派发给命中区，纯移动喂刻度列的悬停。
    // `parseMouse` 收**一包多条**（终端会把连着发生的事件攒一包发；旧锚定正则碰上就整包掉进
    // 键盘路径，最坏被读成 Esc）。
    const mouse = parseMouse(input)
    if (mouse !== null) {
      for (const event of mouse) {
        const col = event.col
        const row = event.row
        // 按钮号拆位：低两位 0 左 / 1 中 / 2 右 / 3 无按钮；32 位 = 移动；64 位 = 滚轮。
        const kind = event.button & 3
        const moving = (event.button & 32) !== 0
        if ((event.button & 64) !== 0) {
          // 滚轮：64 上 / 65 下，一步一条（浮层/聊天同款颗粒度）。
          const step = kind === 0 ? -1 : 1
          // 命中区可声明消费滚轮（输入框滚轮浏览草稿等），优先于全局滚动。
          let wheelConsumed = false
          for (const entry of clickRegions.current) {
            if (entry.wheel === undefined) continue
            const top = absoluteTop(entry.node.current)
            const left = absoluteLeft(entry.node.current)
            const width = measuredWidth(entry.node.current)
            const height = measuredHeight(entry.node.current)
            if (top === null || left === null || width === null || height === null) continue
            const c = col - 1
            const r = row - 1
            if (r < top || r >= top + height || c < left || c >= left + width) continue
            if (entry.wheel(c, r, top, height, step)) {
              wheelConsumed = true
              break
            }
          }
          if (wheelConsumed) continue
          if (picker) {
            setPickerIndex((current) => Math.max(0, Math.min(current + step, pickerRowCount - 1)))
          } else if (modelPicker) {
            setModelIndex((current) => Math.max(0, Math.min(current + step, modelList.length - 1)))
          } else if (presetPicker) {
            setPresetIndex((current) => Math.max(0, Math.min(current + step, presetList.length - 1)))
          } else if (skillsPicker) {
            setSkillsIndex((current) => Math.max(0, Math.min(current + step, skillsList.length - 1)))
          } else if (agentView !== null) {
            if (agentView.mode === 'list') {
              setAgentIndex((current) => Math.max(0, Math.min(current + step, agentRows.length - 1)))
            } else {
              peekRef.current?.scrollLines(-step * wheelLines)
            }
          } else if (transcriptOpen) {
            overlayRef.current?.scrollLines(-step * wheelLines)
          } else if (settingsOpen) {
            // 设置页滚轮 = 移动焦点（dsh 同语义），窗口随焦点跟随
            setSettingsIndex((current) =>
              Math.max(0, Math.min(current + step, Math.max(0, settingsFocusables.length - 1))),
            )
          } else {
            chatRef.current?.scrollLines(-step * wheelLines)
          }
          continue
        }
        if (moving && kind === 3) {
          // 纯移动（1003）：发布给刻度列悬停，并按命中区包围盒发 OSC 22 指针形状。
          dragTarget.current = null
          publishPointer(col, row, columns)
          if (tuiPrefs.pointerShape !== false && stdout?.isTTY === true) {
            const c = col - 1
            const r = row - 1
            let shape: 'hand' | 'default' | 'text' = 'default'
            for (const entry of clickRegions.current) {
              const top = absoluteTop(entry.node.current)
              const left = absoluteLeft(entry.node.current)
              const width = measuredWidth(entry.node.current)
              const height = measuredHeight(entry.node.current)
              if (top === null || left === null || width === null || height === null) continue
              if (r >= top && r < top + height && c >= left && c < left + width) {
                shape = entry.pointer ?? 'hand'
                break
              }
            }
            if (shape !== lastPointerShape.current) {
              lastPointerShape.current = shape
              const sequence = pointerShapeSequence(shape, {
                enabled: true,
                caps: { supportsOsc22: capabilities.supportsOsc22, isTTY: true, isScreen: false },
              })
              if (sequence !== '') {
                try {
                  stdout.write(sequence)
                } catch {
                  // 指针形状失败不影响界面
                }
              }
            }
          }
          continue
        }
        // 按住左键划过（1002）：只喂「按下时开在刻度列上的那个会话」，正文里划过
        // 不再误触任何滚动（用户报障：左键点/拖任意位置都像在点滚动条）。指针位置照发，
        // 读数条因此跟着手走（dsh 同观感）。
        const dragging = moving && kind === 0
        if (kind === 2) {
          // 右键：有选区就复制（macOS/终端右键语义）；没选区时按偏好粘贴。
          if (event.press) {
            if (!copySelectionText() && tuiPrefs.rightClickPaste !== false && !modal) handlePaste()
          }
          continue
        }
        if (kind === 1) {
          // 中键：粘贴（X11 主选区约定；终端里同样读剪贴板）。
          if (event.press && tuiPrefs.middleClickPaste !== false && !modal) handlePaste()
          continue
        }
        if (kind !== 0) continue
        if (dragging) {
          publishPointer(col, row, columns)
          if (selectingViewport.current !== null) {
            selectingViewport.current.dragSelection(col, row)
            continue
          }
          dispatchMouseDrag(col, row)
          continue
        }
        if (!event.press) {
          // 松手（0;x;ym）：拖动/选区会话结束
          if (selectingViewport.current !== null) {
            const viewport = selectingViewport.current
            selectingViewport.current = null
            viewport.endSelection()
            if (copyOnSelectRef.current && viewport.hasSelection()) copySelectionText()
            continue
          }
          dragTarget.current = null
          continue
        }
        clearPointer()
        // 按下：派发点击，并「就手」把拖动会话开给认拖动的区（按住划 = 一连串跳到那一行）
        const shiftHeld = (event.button & 4) !== 0
        const consumed = dispatchMouseClick(col, row, shiftHeld)
        dragTarget.current = consumed !== null && consumed.drag === true ? consumed : null
        if (consumed === null && !picker && !modelPicker && !presetPicker && !skillsPicker && !settingsOpen && preview === null && !(agentView !== null && agentView.mode === 'list') && !searchOpen) {
          const now = Date.now()
          const previous = lastClick.current
          const count = previous.col === col && previous.row === row && now - previous.at < 450
            ? Math.min(3, previous.count + 1)
            : 1
          lastClick.current = { col, row, at: now, count }
          const viewport =
            transcriptOpen
              ? overlayRef.current
              : agentView !== null && agentView.mode === 'transcript'
                ? peekRef.current
                : chatRef.current
          if (viewport !== null && viewport.beginSelection(col, row, count as 1 | 2 | 3)) {
            selectingViewport.current = viewport
            // 开始转录拖选：清掉输入框选区（避免之后 Ctrl+C 复制到旧输入框选区）。
            resetComposerSelection()
          }
        }
      }
      return
    }
    // 本地文件链接二次确认：独占按键，y/Enter 打开，n/Esc 取消。
    if (linkConfirm !== null) {
      if (input === 'y' || input === 'Y' || key.return) {
        const pending = linkConfirm
        setLinkConfirm(null)
        launchExternalLink(pending.url, true)
      } else if (input === 'n' || input === 'N' || key.escape) {
        setLinkConfirm(null)
        setNotice('已取消打开本地文件链接')
      }
      return
    }
    // 停止第一个后台作业/终端（默认 Alt+K；/worktree 等浮层 opened 时不触发）。
    if (
      !modal &&
      routeKey(keymap, 'chat', input, key) === 'background.stop'
    ) {
      const first = (snapshot.surfaces.backgroundWorks ?? [])[0]
      if (first !== undefined) {
        const stop = (runtime as { stopBackground?: (id: string) => Promise<string> }).stopBackground
        if (typeof stop === 'function') {
          void stop
            .call(runtime, first.id)
            .then((reply) => setNotice(reply === '' ? `已停止后台 ${first.id}` : reply))
            .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
        } else setNotice('当前宿主不支持停止后台作业')
      } else setNotice('当前没有运行中的后台作业')
      return
    }
    // Vim 复制模式：独占按键（Composer 此时 disabled）；y 复制当前选区、Esc 退出。
    if (copyMode !== null) {
      const viewport = activeTranscriptViewport()
      const lines = viewport?.selectableLines() ?? []
      const chatCopyAction = routeKey(keymap, 'chat', input, key)
      if (chatCopyAction === 'global.interrupt' && copySelectionText()) {
        setCopyMode(null)
        return
      }
      const outcome = reduceCopyMode(copyMode, { input, ...key }, lines)
      if (outcome.action === 'copy') {
        const copied = copySelectionText()
        if (!copied) setNotice('没有选中内容')
        viewport?.clearSelection()
        setCopyMode(null)
        return
      }
      if (outcome.action === 'exit') {
        viewport?.clearSelection()
        setCopyMode(null)
        return
      }
      if (outcome.state.selection !== null) viewport?.setSelection(outcome.state.selection)
      setCopyMode(outcome.state)
      return
    }
    // 搜索输入态：独占按键（Composer 此时 disabled）。
    if (searchOpen) {
      if (key.escape) {
        closeSearch()
        return
      }
      if (key.return) {
        stepSearch(key.shift ? -1 : 1)
        return
      }
      if (key.downArrow) {
        stepSearch(1)
        return
      }
      if (key.upArrow) {
        stepSearch(-1)
        return
      }
      if (key.backspace || key.delete) {
        setSearchQuery((current) => backspaceGrapheme(current))
        setSearchIndex(0)
        return
      }
      if (!key.ctrl && !key.meta) {
        const printable = input.replace(/[\r\n\t]+/g, '')
        if (printable !== '') {
          setSearchQuery((current) => current + printable)
          setSearchIndex(0)
        }
      }
      return
    }
    // 主题选择器：↑↓ 实时预览、Enter 保存、Esc 还原关闭。
    if (themePicker) {
      const total = listThemes().length
      if (key.escape) cancelThemePicker()
      else if (key.return) commitThemePicker()
      else if (key.upArrow) previewTheme(themeIndex - 1)
      else if (key.downArrow) previewTheme(themeIndex + 1)
      else if (key.home) previewTheme(0)
      else if (key.end) previewTheme(Math.max(0, total - 1))
      return
    }
    // 键位表 / 快捷键指南：↑↓ 滚动、Esc 关闭。
    if (keymapOpen) {
      if (key.escape || input === 'q' || input === 'Q') setKeymapOpen(false)
      else if (key.upArrow || input === 'k') setKeymapIndex((current) => Math.max(0, current - 1))
      else if (key.downArrow || input === 'j')
        setKeymapIndex((current) => Math.min(Math.max(0, keymapList.length - 1), current + 1))
      else if (key.pageUp) setKeymapIndex((current) => Math.max(0, current - 10))
      else if (key.pageDown)
        setKeymapIndex((current) => Math.min(Math.max(0, keymapList.length - 1), current + 10))
      else if (key.return) setKeymapOpen(false)
      return
    }
    // 排队消息快捷键（默认 Alt+E/X/S；走 keymap 覆盖）：只在主界面生效。
    const queueAction = !modal ? routeKey(keymap, 'chat', input, key) : null
    if (queueAction === 'queue.edit' || queueAction === 'queue.remove' || queueAction === 'queue.steer') {
      const first = (snapshot.queued ?? [])[0]
      if (first !== undefined) {
        if (queueAction === 'queue.edit') editQueuedAt(first.index)
        else if (queueAction === 'queue.remove') removeQueuedAt(first.index)
        else steerQueuedAt(first.index)
        return
      }
    }
    // 任何非 Esc 按键都取消「再按一次 Esc」的 prime 态（对齐 codex 的 backtrack）。
    if (!key.escape) lastEsc.current = 0
    const composerAction = routeKey(keymap, 'composer', input, key)
    // Ctrl+V 贴图（可由 composer.paste 覆盖）：终端把粘贴限定成文本，纯图片剪贴板不发任何字节。
    if (composerAction === 'composer.paste' && !modal) {
      handlePaste()
      return
    }
    // 有选区时复制优先（Ctrl+C / Ctrl+Shift+C / Cmd+C）；没有选区才走打断/退出。
    const copyChord =
      (key.ctrl && input === 'c' && key.shift) ||
      (key.ctrl && input === 'c' && !key.shift) ||
      (key.meta && input.toLowerCase() === 'c')
    if (copyChord && copySelectionText()) return
    if (routeKey(keymap, 'chat', input, key) === 'global.interrupt') {
      const now = Date.now()
      if (now - lastCtrlC.current < EXIT_WINDOW_MS) {
        runtime.exit()
        return
      }
      lastCtrlC.current = now
      if (snapshot.status.turnState !== 'idle') runtime.interrupt()
      else setNotice('再按一次 Ctrl+C 退出')
      return
    }
    if (statusOpen) {
      if (key.escape || input === 'q') {
        setStatusOpen(false)
        return
      }
      const max = statusMaxScrollRef.current
      const page = Math.max(1, statusCardViewportLines - 1)
      const base = (current: number): number => Math.min(max, Math.max(0, current))
      if (key.upArrow) setStatusScroll((current) => Math.max(0, base(current) - 1))
      else if (key.downArrow) setStatusScroll((current) => Math.min(max, base(current) + 1))
      else if (key.pageUp) setStatusScroll((current) => Math.max(0, base(current) - page))
      else if (key.pageDown) setStatusScroll((current) => Math.min(max, base(current) + page))
      else if (key.home) setStatusScroll(0)
      else if (key.end) setStatusScroll(max)
      return
    }
    if (worktreeOpen) {
      // 加载中只允许 Esc/q 关闭：忽略 Enter / d / y，避免对旧行或半加载列表操作（F-34）。
      if (worktreeLoading) {
        if (key.escape || input === 'q') setWorktreeOpen(false)
        return
      }
      if (worktreeConfirm !== null) {
        if (input === 'y' || input === 'Y') {
          const target = worktrees.find((row) => row.path === worktreeConfirm)
          setWorktreeConfirm(null)
          const remove = (runtime as {
            removeWorktree?: (input: { path: string; force?: boolean; repo?: string }) => Promise<void>
          }).removeWorktree
          if (target === undefined) {
            setNotice('这个工作树已不在列表里，请重新打开 /worktree')
            return
          }
          if (typeof remove !== 'function') {
            setNotice('当前宿主不支持删除工作树')
            return
          }
          void remove
            .call(runtime, {
              path: target.path,
              repo: target.repo,
              ...(worktreeDeleteNeedsForce(target) ? { force: true } : {}),
            })
            .then(() => {
              const kept =
                target.sessions.length > 0
                  ? `（关联 ${target.sessions.length} 条会话保留；目录缺失后打开按只读处理）`
                  : ''
              setNotice(`已删除工作树：${target.name}${kept}`)
              reloadWorktrees(snapshot.status.cwd ?? '')
            })
            .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
        } else if (key.escape) {
          setWorktreeConfirm(null)
        }
        return
      }
      if (key.escape || input === 'q') setWorktreeOpen(false)
      else if (key.upArrow) setWorktreeIndex((current) => Math.max(0, current - 1))
      else if (key.downArrow) setWorktreeIndex((current) => Math.min(Math.max(0, worktrees.length - 1), current + 1))
      else if (key.return) {
        const target = worktrees[worktreeIndex]
        if (target === undefined) {
          setNotice(worktrees.length === 0 ? '还没有受管的工作树' : '没有选中的工作树')
        } else {
          const session = target.sessions[0]
          if (session !== undefined) {
            openWorktreeSession(session)
          } else setNotice('这个工作树里还没有会话（可用 /worktree new 新建）')
        }
      } else if (input === 'd' || input === 'D') {
        const target = worktrees[worktreeIndex]
        if (target === undefined) {
          setNotice('没有选中的工作树')
        } else if (!worktreeDeleteAllowed(target)) {
          // 仅剩「源仓库已不存在 + 还有未归档会话」会被后端必拒；正常有空闲/归档会话的树可删。
          const active = worktreeActiveSessions(target)
          setNotice(
            `源仓库已不存在，还有 ${active} 条未归档会话在使用这棵工作树；先归档或删除这些会话再删（归档会话不计入占用）`,
          )
        } else {
          setWorktreeConfirm(target.path)
        }
      }
      return
    }
    if (usageOpen) {
      if (key.escape || input === 'q') {
        setUsageOpen(false)
        return
      }
      const max = usageMaxScrollRef.current
      const page = Math.max(1, usageViewport - 1)
      const base = (current: number): number => Math.min(max, Math.max(0, current))
      if (key.upArrow) setUsageScroll((current) => Math.max(0, base(current) - 1))
      else if (key.downArrow) setUsageScroll((current) => Math.min(max, base(current) + 1))
      else if (key.pageUp) setUsageScroll((current) => Math.max(0, base(current) - page))
      else if (key.pageDown) setUsageScroll((current) => Math.min(max, base(current) + page))
      else if (key.home) setUsageScroll(0)
      else if (key.end) setUsageScroll(max)
      return
    }
    if (sideAsk !== null) {
      const totalLines = sideAskLines(sideAsk, sideAskContentWidth(columns)).length
      const viewport = sideAskViewportLines(frameRows, statusbarLines)
      const maxScroll = Math.max(0, totalLines - viewport)
      if (key.upArrow) {
        setSideAskScroll((current) => Math.max(0, Math.min(current, maxScroll) - 1))
        return
      }
      if (key.downArrow) {
        setSideAskScroll((current) => Math.min(maxScroll, Math.min(current, maxScroll) + 1))
        return
      }
      if (key.pageUp) {
        setSideAskScroll((current) => Math.max(0, Math.min(current, maxScroll) - viewport))
        return
      }
      if (key.pageDown) {
        setSideAskScroll((current) => Math.min(maxScroll, Math.min(current, maxScroll) + viewport))
        return
      }
      if (key.escape) {
        if (sideAsk.phase === 'loading') {
          const cancel = (runtime as { sideAskCancel?: (requestId: string) => Promise<boolean> }).sideAskCancel
          if (typeof cancel === 'function') void cancel.call(runtime, sideAsk.requestId).catch(() => false)
        }
        setSideAsk(null)
      }
      return
    }
    if (approval !== null) {
      const approvalWidth = Math.max(16, columns - PAD.page * 2 - 2 - PAD.inline * 2)
      const approvalMaxScroll =
        approval.diff === undefined
          ? Math.max(0, approvalContentHeight(approval, approvalWidth) - APPROVAL_CONTENT_WINDOW)
          : 0
      if (key.upArrow) {
        setApprovalScroll((current) => Math.max(0, current - 1))
        return
      }
      if (key.downArrow) {
        setApprovalScroll((current) => Math.min(approvalMaxScroll, current + 1))
        return
      }
      if (key.pageUp) {
        setApprovalScroll((current) => Math.max(0, current - APPROVAL_CONTENT_WINDOW))
        return
      }
      if (key.pageDown) {
        setApprovalScroll((current) => Math.min(approvalMaxScroll, current + APPROVAL_CONTENT_WINDOW))
        return
      }
      // 带 Ctrl/Alt（Ink 的 meta 位）的组合键不当作审批数字快捷键，避免误放行。
      const digitInput = key.ctrl || key.meta ? null : input
      const approvalAction =
        digitInput === '1'
          ? 'approval.approve'
          : digitInput === '2'
            ? 'approval.allowSession'
            : digitInput === '3'
              ? 'approval.allowAlways'
              : digitInput === '4'
                ? 'approval.reject'
                : routeKey(keymap, 'approval', input, key)
      if (approval.hardline === true) {
        if (approvalAction === 'approval.reject') runtime.answerApproval('reject')
        // 展开/收起差异是只读操作，硬地板下也保留（否则超长 diff 永远看不到完整内容）。
        else if (approvalAction === 'approval.toggleDiff' && approval.diff !== undefined)
          setApprovalExpanded((current) => !current)
      } else if (approvalAction === 'approval.approve') runtime.answerApproval('allow-once')
      else if (approvalAction === 'approval.allowSession') {
        if (approval.scopes.includes('session')) runtime.answerApproval('allow-session')
      } else if (approvalAction === 'approval.allowAlways') {
        if (approval.scopes.includes('always')) runtime.answerApproval('allow-always')
      } else if (approvalAction === 'approval.reject') runtime.answerApproval('reject')
      else if (approvalAction === 'approval.toggleDiff' && approval.diff !== undefined)
        setApprovalExpanded((current) => !current)
      return
    }
    if (question !== null) {
      const optionCount = currentQuestion?.options.length ?? 0
      if (key.tab) {
        switchAskPage(askIndex + (key.shift ? -1 : 1))
        return
      }
      if (key.ctrl && input.toLowerCase() === 'e') {
        setAskNoteEdit((current) => !current)
        return
      }
      if (askNoteEdit) {
        if (key.escape || key.return) {
          setAskNoteEdit(false)
          return
        }
        if (key.backspace || key.delete) {
          setAskNotes((current) => withAskNote(current, askIndex, backspaceGrapheme(current[askIndex] ?? '')))
          return
        }
        if (!key.ctrl && !key.meta) {
          const printable = input.replace(/[\r\n]+/g, '')
          if (printable !== '') {
            setAskNotes((current) => withAskNote(current, askIndex, (current[askIndex] ?? '') + printable))
          }
        }
        return
      }
      if (key.upArrow) {
        setAskHighlight((current) => Math.max(0, current - 1))
      } else if (key.downArrow) {
        setAskHighlight((current) => Math.max(0, Math.min(optionCount - 1, current + 1)))
      } else if (key.escape) {
        if (askConfirming) setAskConfirming(false)
        else skipCurrentAsk()
      } else if (key.return) {
        if (askConfirming) {
          setAskConfirming(false)
          const answered = submitAsk(askText)
          if (!answered) skipCurrentAsk()
        } else {
          const answered = submitAsk(askText)
          if (!answered) {
            setAskConfirming(true)
            setNotice('当前题未作答：再按一次 Enter 跳过并提交，Esc 取消')
          }
        }
      } else if (key.backspace || key.delete) {
        setAskText((current) => backspaceGrapheme(current))
      } else if (input === ' ' && askText === '' && optionCount > 0 && currentQuestion !== undefined) {
        // 空格在选择题里是「选定/勾选」；已经开始写自由文本时（askText 非空）空格归文本，
        // 否则英文答案打到第一个空格就会被当成选定提交。
        if (currentQuestion.multiSelect) {
          setAskChecked((current) =>
            current.includes(askHighlight)
              ? current.filter((position) => position !== askHighlight)
              : [...current, askHighlight],
          )
        } else {
          const option = currentQuestion.options[askHighlight]
          if (option !== undefined) recordAskAnswer(option.label)
        }
      } else if (!key.ctrl && !key.meta && !key.tab) {
        const printable = input.replace(/[\r\n]+/g, '')
        if (printable !== '') setAskText((current) => current + printable)
      }
      return
    }
    if (planFeedback) {
      // 反馈文本由 Composer 承接（Enter 走 handleSubmit），这里只管 Esc 收摊。
      if (key.escape) setPlanFeedback(false)
      return
    }
    if (plan !== null) {
      const planToggleAction = routeKey(keymap, 'chat', input, key)
      if (input === 'y' || input === 'Y') runtime.answerPlan('approved')
      else if (input === 'n' || input === 'N' || key.escape) runtime.answerPlan('rejected')
      else if (input === 'e' || input === 'E') setPlanFeedback(true)
      else if (
        planToggleAction === 'chat.toggleDetail' ||
        (input === 'V' &&
          routeKey(keymap, 'chat', 'v', { ...key, shift: false }) === 'chat.toggleDetail')
      ) {
        setPlanExpanded((current) => !current)
      }
      return
    }
    // 图片预览浮层：Esc / 点击关闭，←→ 在同一批图里切换。
    if (preview !== null) {
      if (key.escape) setPreview(null)
      else if (key.leftArrow)
        setPreview((current) =>
          current === null ? current : { ...current, index: Math.max(0, current.index - 1) },
        )
      else if (key.rightArrow)
        setPreview((current) =>
          current === null
            ? current
            : { ...current, index: Math.min(current.sources.length - 1, current.index + 1) },
        )
      return
    }
    // 子代理浮层：名单（Enter/点击看转录）与转录（回看浮层同款滚动）两种形态。
    if (agentView !== null) {
      if (agentView.mode === 'list') {
        if (agentPrompt !== null) {
          if (agentPrompt.mode === 'confirm-remove') {
            if (input === 'y' || input === 'Y') {
              const remove = (runtime as { removeTeammate?: (name: string) => Promise<string> }).removeTeammate
              const target = agentPrompt.target
              setAgentPrompt(null)
              if (typeof remove === 'function') {
                void remove
                  .call(runtime, target)
                  .then((message) => setNotice(message === '' ? `已移除队友 ${target}` : message))
                  .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
              } else setNotice('当前宿主不支持移除队友')
            } else if (key.escape) setAgentPrompt(null)
            return
          }
          if (key.escape) {
            setAgentPrompt(null)
            return
          }
          if (key.return) {
            const text = agentPrompt.text.trim()
            const target = agentPrompt.target
            setAgentPrompt(null)
            if (text === '') {
              setNotice('传话内容不能为空')
              return
            }
            const message = (runtime as { messageTeammate?: (name: string, body: string) => Promise<string> }).messageTeammate
            if (typeof message === 'function') {
              void message
                .call(runtime, target, text)
                .then((reply) => setNotice(reply === '' ? `已给 ${target} 传话` : reply))
                .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
            } else setNotice('当前宿主不支持给队友传话')
            return
          }
          if (key.backspace || key.delete) {
            setAgentPrompt({ ...agentPrompt, text: backspaceGrapheme(agentPrompt.text) })
            return
          }
          if (!key.ctrl && !key.meta) {
            const printable = input.replace(/[\r\n]+/g, '')
            if (printable !== '') setAgentPrompt({ ...agentPrompt, text: agentPrompt.text + printable })
          }
          return
        }
        if (key.escape) setAgentView(null)
        else if (key.return) {
          const row = agentRows[agentIndex]
          if (row !== undefined) openAgentTranscript(row.file, row.title, true)
        } else if (key.upArrow) setAgentIndex((current) => Math.max(0, current - 1))
        else if (key.downArrow)
          setAgentIndex((current) => Math.max(0, Math.min(agentRows.length - 1, current + 1)))
        else if (key.pageUp)
          setAgentIndex((current) => Math.max(0, current - Math.max(1, agentViewportLines - 1)))
        else if (key.pageDown)
          setAgentIndex((current) =>
            Math.min(Math.max(0, agentRows.length - 1), current + Math.max(1, agentViewportLines - 1)),
          )
        else if (key.home) setAgentIndex(0)
        else if (key.end) setAgentIndex(Math.max(0, agentRows.length - 1))
        else if (input === 's' || input === 'S') {
          const row = agentRows[agentIndex]
          if (row?.kind === 'teammate') {
            const stop = (runtime as { stopTeammate?: (name: string) => Promise<string> }).stopTeammate
            if (typeof stop === 'function') {
              void stop
                .call(runtime, row.key)
                .then((reply) => setNotice(reply === '' ? `已请求停止 ${row.key}` : reply))
                .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
            } else setNotice('当前宿主不支持停止队友')
          } else if (row !== undefined) setNotice('后台会话请在会话列表里停止')
        } else if (input === 'm' || input === 'M') {
          const row = agentRows[agentIndex]
          if (row?.kind === 'teammate') setAgentPrompt({ mode: 'message', target: row.key, text: '' })
          else if (row !== undefined) setNotice('只能给队友传话（后台会话进水输入框切换查看）')
        } else if (input === 'r' || input === 'R') {
          const row = agentRows[agentIndex]
          if (row?.kind === 'teammate') setAgentPrompt({ mode: 'confirm-remove', target: row.key, text: '' })
          else if (row !== undefined) setNotice('只能移除队友')
        }
        return
      }
      const agentAction = routeKey(keymap, 'overlay', input, key)
      if (agentAction === 'overlay.search') {
        setSearchOpen(true)
        setSearchQuery('')
        setSearchIndex(0)
        return
      }
      if (key.escape && peekRef.current?.hasSelection() === true) {
        peekRef.current.clearSelection()
        return
      }
      if (routeKey(keymap, 'chat', input, key) === 'global.transcript') {
        // Ctrl+O 是总开关：直接关掉整层，不留在名单里。
        setAgentView(null)
      } else if (agentAction === 'overlay.close') {
        // Esc：从 /agents 名单进来的回到名单（保留位置）；从子代理卡直接点开的回聊天。
        if ('fromList' in agentView && agentView.fromList === true) setAgentView({ mode: 'list' })
        else setAgentView(null)
      }
      else if (agentAction === 'overlay.scrollUp') peekRef.current?.scrollLines(1)
      else if (agentAction === 'overlay.scrollDown') peekRef.current?.scrollLines(-1)
      else if (agentAction === 'overlay.pageUp') peekRef.current?.scrollLines(peekRef.current.page())
      else if (agentAction === 'overlay.pageDown') peekRef.current?.scrollLines(-peekRef.current.page())
      else if (agentAction === 'overlay.scrollTop') peekRef.current?.toTop()
      else if (agentAction === 'overlay.scrollBottom') peekRef.current?.toTail()
      else if (agentAction === 'overlay.prevTurn') peekRef.current?.jumpTurn('up')
      else if (agentAction === 'overlay.nextTurn') peekRef.current?.jumpTurn('down')
      else if (agentAction === 'overlay.help') openKeymap('快捷键指南（?）')
      return
    }
    if (transcriptOpen) {
      const overlayAction = routeKey(keymap, 'overlay', input, key)
      if (overlayAction === 'overlay.search') {
        setSearchOpen(true)
        setSearchQuery('')
        setSearchIndex(0)
        return
      }
      if (key.escape && overlayRef.current?.hasSelection() === true) {
        overlayRef.current.clearSelection()
        return
      }
      if (overlayAction === 'overlay.close' || routeKey(keymap, 'chat', input, key) === 'global.transcript') setTranscriptOpen(false)
      else if (overlayAction === 'overlay.scrollUp') overlayRef.current?.scrollLines(1)
      else if (overlayAction === 'overlay.scrollDown') overlayRef.current?.scrollLines(-1)
      else if (overlayAction === 'overlay.pageUp') overlayRef.current?.scrollLines(overlayRef.current.page())
      else if (overlayAction === 'overlay.pageDown') overlayRef.current?.scrollLines(-overlayRef.current.page())
      else if (overlayAction === 'overlay.scrollTop') overlayRef.current?.toTop()
      else if (overlayAction === 'overlay.scrollBottom') overlayRef.current?.toTail()
      else if (overlayAction === 'overlay.prevTurn') overlayRef.current?.jumpTurn('up')
      else if (overlayAction === 'overlay.nextTurn') overlayRef.current?.jumpTurn('down')
      else if (overlayAction === 'overlay.help') openKeymap('快捷键指南（?）')
      return
    }
    if (picker) {
      const selected = pickerList[pickerIndex]
      // 改名态：输入行归改名缓冲
      if (pickerBuffer !== null) {
        if (key.escape) setPickerBuffer(null)
        else if (key.return) {
          if (selected !== undefined && pickerBuffer.trim() !== '') {
            const title = pickerBuffer.trim()
            pickerAction(() => runtime.renameSession(selected.id, title))
          }
          setPickerBuffer(null)
        } else if (key.backspace || key.delete) setPickerBuffer((current) => backspaceGrapheme(current ?? ''))
        else if (!key.ctrl && !key.meta) {
          const printable = input.replace(/[\r\n]+/g, '')
          if (printable !== '') setPickerBuffer((current) => (current ?? '') + printable)
        }
        return
      }
      if (key.escape) {
        if (pickerArmed) setPickerArmed(false)
        else if (pickerWorkspace !== null) {
          // 会话层 Esc 先回工作区层（dsh 子页惯例）；单工作区直落时没有上层，直接关。
          setPickerWorkspace(null)
          setPickerIndex(0)
        } else setPicker(false)
        return
      }
      if (key.tab) {
        togglePickerPage()
        return
      }
      if (key.return) {
        if (isWorkspaceLevel) enterWorkspace(pickerIndex)
        else openSelectedSession()
        return
      }
      if (key.upArrow) {
        setPickerIndex((current) => Math.max(0, current - 1))
        return
      }
      if (key.downArrow) {
        setPickerIndex((current) => Math.max(0, Math.min(pickerRowCount - 1, current + 1)))
        return
      }
      if (key.home) {
        setPickerIndex(0)
        return
      }
      if (key.end) {
        setPickerIndex(Math.max(0, pickerRowCount - 1))
        return
      }
      if (key.pageUp) {
        setPickerPreviewScroll((current) => Math.max(0, current - 10))
        return
      }
      if (key.pageDown) {
        setPickerPreviewScroll((current) => current + 10)
        return
      }
      if (key.ctrl) {
        // 动作键全走 Ctrl 组合——普通字符留给筛选输入；工作区层没有会话动作。
        if (isWorkspaceLevel) return
        if (input === 'r' && selected !== undefined) {
          setPickerBuffer(selected.title ?? '')
        } else if (input === 'p' && selected !== undefined) {
          const pinned = selected.pinnedAt !== undefined
          pickerAction(() => runtime.setSessionPinned(selected.id, !pinned))
        } else if (input === 'a' && pickerPage === 'active' && selected !== undefined) {
          pickerAction(() => runtime.archiveSessions([selected.id]))
        } else if (input === 'u' && pickerPage === 'archived' && selected !== undefined) {
          pickerAction(() => runtime.restoreSessions([selected.id]))
        } else if (input === 'x' && selected !== undefined) {
          if (pickerArmed) {
            setPickerArmed(false)
            pickerAction(() => runtime.purgeSessions([selected.id]))
          } else {
            setPickerArmed(true)
          }
        } else if (input === 'f' && selected !== undefined) {
          pickerAction(() =>
            runtime
              .listUserMessages(selected.id)
              .then((messages) => runtime.forkSession(selected.id, messages.length))
              .then((result) => {
                if (result.ok) {
                  setPicker(false)
                  void runtime.openSession(result.path)
                }
                return result.ok ? { ok: true } : { ok: false, error: '分叉失败' }
              }),
          )
        }
        return
      }
      // 普通字符：筛选输入
      if (key.backspace || key.delete) {
        setPickerQuery((current) => backspaceGrapheme(current))
        setPickerIndex(0)
        return
      }
      if (!key.meta) {
        const printable = input.replace(/[\r\n\t]+/g, '')
        if (printable !== '') {
          setPickerQuery((current) => current + printable)
          setPickerIndex(0)
          setPickerArmed(false)
        }
      }
      return
    }
    if (modelPicker) {
      if (key.escape) setModelPicker(false)
      else if (key.return) {
        applyModel()
      } else if (key.upArrow) {
        setModelIndex((current) => listMoveIndex(current, modelList.length, 'up'))
      } else if (key.downArrow) {
        setModelIndex((current) => listMoveIndex(current, modelList.length, 'down'))
      } else if (key.pageUp) {
        setModelIndex((current) => listMoveIndex(current, modelList.length, 'pageUp'))
      } else if (key.pageDown) {
        setModelIndex((current) => listMoveIndex(current, modelList.length, 'pageDown'))
      } else if (key.home) {
        setModelIndex((current) => listMoveIndex(current, modelList.length, 'home'))
      } else if (key.end) {
        setModelIndex((current) => listMoveIndex(current, modelList.length, 'end'))
      } else if (key.backspace || key.delete) {
        setModelQuery((current) => backspaceGrapheme(current))
        setModelIndex(0)
      } else if (!key.ctrl && !key.meta) {
        const printable = input.replace(/[\r\n\t]+/g, '')
        if (printable !== '') {
          setModelQuery((current) => current + printable)
          setModelIndex(0)
        }
      }
      return
    }
    // 模式浮层：与模型浮层同款（输入即筛选、Enter 切换、Esc 关）。
    if (presetPicker) {
      if (key.escape) setPresetPicker(false)
      else if (key.return) applyPreset()
      else if (key.upArrow) setPresetIndex((current) => listMoveIndex(current, presetList.length, 'up'))
      else if (key.downArrow) setPresetIndex((current) => listMoveIndex(current, presetList.length, 'down'))
      else if (key.pageUp) setPresetIndex((current) => listMoveIndex(current, presetList.length, 'pageUp'))
      else if (key.pageDown) setPresetIndex((current) => listMoveIndex(current, presetList.length, 'pageDown'))
      else if (key.home) setPresetIndex((current) => listMoveIndex(current, presetList.length, 'home'))
      else if (key.end) setPresetIndex((current) => listMoveIndex(current, presetList.length, 'end'))
      else if (key.backspace || key.delete) {
        setPresetQuery((current) => backspaceGrapheme(current))
        setPresetIndex(0)
      } else if (!key.ctrl && !key.meta) {
        const printable = input.replace(/[\r\n\t]+/g, '')
        if (printable !== '') {
          setPresetQuery((current) => current + printable)
          setPresetIndex(0)
        }
      }
      return
    }
    // 技能浮层：同款；Enter 对不可回填的技能只提示不关页。
    if (skillsPicker) {
      if (key.escape) setSkillsPicker(false)
      else if (key.return) applySkill()
      else if (key.upArrow) setSkillsIndex((current) => listMoveIndex(current, skillsList.length, 'up'))
      else if (key.downArrow) setSkillsIndex((current) => listMoveIndex(current, skillsList.length, 'down'))
      else if (key.pageUp) setSkillsIndex((current) => listMoveIndex(current, skillsList.length, 'pageUp'))
      else if (key.pageDown) setSkillsIndex((current) => listMoveIndex(current, skillsList.length, 'pageDown'))
      else if (key.home) setSkillsIndex((current) => listMoveIndex(current, skillsList.length, 'home'))
      else if (key.end) setSkillsIndex((current) => listMoveIndex(current, skillsList.length, 'end'))
      else if (key.backspace || key.delete) {
        setSkillsQuery((current) => backspaceGrapheme(current))
        setSkillsIndex(0)
      } else if (!key.ctrl && !key.meta) {
        const printable = input.replace(/[\r\n\t]+/g, '')
        if (printable !== '') {
          setSkillsQuery((current) => current + printable)
          setSkillsIndex(0)
        }
      }
      return
    }
    // 设置页：编辑态独占键盘（对齐 dsh，草稿之外的一切都不响应）；其余 ↑↓ 焦点、
    // ←→ 循环 select、Enter 主动作（切换/编辑/执行/复制/跳转）、Esc 关页。
    if (settingsOpen) {
      const at = Math.min(settingsIndex, Math.max(0, settingsFocusables.length - 1))
      const focusRow = settingsFocusables[at] ?? 0
      if (settingsEdit !== null) {
        if (key.escape) {
          setSettingsEdit(null)
        } else if (key.return) {
          commitSettingsEdit()
        } else if (key.backspace || key.delete) {
          setSettingsEdit({ ...settingsEdit, draft: backspaceGrapheme(settingsEdit.draft) })
        } else if (!key.ctrl && !key.meta) {
          const printable = input.replace(/[\r\n\t]+/g, '')
          if (printable !== '') {
            setSettingsEdit({ ...settingsEdit, draft: settingsEdit.draft + printable })
          }
        }
        return
      }
      if (key.delete) {
        // 记录表：焦点在某个单元格上按 Delete = 删掉它所在那一行（下拉格没法进编辑态，
        // 所以删除不能只挂在编辑态里）。删完焦点由窗口夹住，不会停在不存在的行上。
        const cell = settingsTableCellAt(settingsRows[focusRow])
        if (cell !== null) {
          setSettingsEdit(null)
          applySetting(
            cell.sectionId,
            cell.field.key,
            cell.records.filter((_, index) => index !== cell.rowIndex),
          )
          return
        }
        const secretHit = settingsFieldAt(settingsRows[focusRow])
        if (secretHit !== null && secretHit.field.type === 'secret') {
          const configured = settingsValues[secretHit.sectionId]?.[`${secretHit.field.key}Configured`] === true
          if (configured) {
            // 显式清除：提交空串由宿主清掉密钥。
            applySetting(secretHit.sectionId, secretHit.field.key, '')
            return
          }
        }
      }
      if (input === ' ') {
        // 多选项：空格翻转选中（dsh 同款）。其它行上没有空格动作，落到后面的分支吞掉即可。
        const row = settingsRows[focusRow]
        if (row?.kind === 'checks-option') {
          toggleSettingsCheck(row)
          return
        }
      }
      if (key.escape) {
        // 逐级退栈（dsh 同款：子页里 Esc 是「返回上级」）：组子页 → 分区页 → 根页 → 关页
        if (settingsGroup !== null) {
          setSettingsGroup(null)
          setSettingsIndex(0)
        } else if (settingsSection !== null) {
          setSettingsSection(null)
          setSettingsIndex(0)
        } else {
          setSettingsOpen(false)
        }
        return
      }
      if (key.upArrow) {
        setSettingsIndex(Math.max(0, at - 1))
        return
      }
      if (key.downArrow) {
        setSettingsIndex(Math.max(0, Math.min(settingsFocusables.length - 1, at + 1)))
        return
      }
      if (key.return || key.rightArrow) activateSettingsRow(settingsRows[focusRow], 1)
      else if (key.leftArrow) activateSettingsRow(settingsRows[focusRow], -1)
      return
    }
    // Ctrl+Home / Ctrl+End（codex 同款；键位可由 chat.scrollTop/chat.scrollBottom 覆盖）：
    // 到顶 / 回底。Ctrl+End 在有非空草稿时仍回底——它不改输入框光标。
    const chatAction = routeKey(keymap, 'chat', input, key)
    if (chatAction === 'chat.scrollTop') {
      chatRef.current?.toTop()
      return
    }
    if (chatAction === 'chat.scrollBottom') {
      chatRef.current?.toTail()
      return
    }
    // Shift+方向键 / Home / End 扩展转录选区（草稿为空或已有选区时；否则留给输入框）。
    if (
      !panelOpen &&
      (chatAction === 'chat.selectLeft' ||
        chatAction === 'chat.selectRight' ||
        chatAction === 'chat.selectUp' ||
        chatAction === 'chat.selectDown' ||
        chatAction === 'chat.selectLineStart' ||
        chatAction === 'chat.selectLineEnd')
    ) {
      const viewport = activeTranscriptViewport()
      const hasSelection = viewport?.hasSelection() === true
      if (viewport !== null && (draftRef.current === '' || hasSelection)) {
        const direction =
          chatAction === 'chat.selectLeft'
            ? 'left'
            : chatAction === 'chat.selectRight'
              ? 'right'
              : chatAction === 'chat.selectUp'
                ? 'up'
                : chatAction === 'chat.selectDown'
                  ? 'down'
                  : chatAction === 'chat.selectLineStart'
                    ? 'lineStart'
                    : 'lineEnd'
        if (viewport.extendSelection(direction)) {
          // 同一按键 Composer 也可能在扩自己的选区：转录选区接管时清掉输入框选区（E-09）。
          resetComposerSelection()
          return
        }
      }
    }
    if (chatAction === 'chat.copyMode' && !modal && !panelOpen) {
      const viewport = activeTranscriptViewport()
      const lines = viewport?.selectableLines() ?? []
      if (viewport !== null && lines.length > 0) {
        const state = startCopyMode(lines, viewport.getSelection())
        setCopyMode(state)
        if (state.selection !== null) viewport.setSelection(state.selection)
        setNotice(state.message)
        return
      }
    }
    // 回到底部 pill 可见且输入为空时：Enter/End 跳回最新（codex/dsh 同语义；
    // 输入非空时 End 仍归 Composer 的光标移动）。
    if (chatAwayFrom !== null && !modal && !panelOpen && draftRef.current === '') {
      if (key.end || key.return) {
        chatRef.current?.toTail()
        return
      }
    }
    // Esc（对齐 codex）：回合跑着 = 打断；空闲且输入框为空 = prime 撤回——双击
    // Esc 把上一轮撤掉、原话放回输入框（dsh 同款 3 秒窗口）。补全面板开着时
    // Esc 只关面板。
    if (composerAction === 'composer.toggleVim' && !modal) {
      setVimMode((current) => {
        const next = !current
        setTuiPrefs((prefs) => ({ ...prefs, vimMode: next }))
        saveTuiPrefs({ vimMode: next })
        setNotice(`Vim 模式已${next ? '开启' : '关闭'}`)
        return next
      })
      return
    }
    if (chatAction === 'chat.toggleBookmark' && !modal && !panelOpen) {
      const key = readingKeyRef.current
      if (key !== '') {
        const anchor = chatRef.current?.getAnchor() ?? null
        const fallback = snapshot.entries[snapshot.entries.length - 1]
        const entryId = anchor?.id ?? fallback?.id ?? 0
        const line = anchor?.offset ?? 0
        const label = anchor === null ? '会话末尾' : `条目 #${String(entryId)} 第 ${String(line + 1)} 行`
        const bookmark = readingStoreRef.current?.toggleBookmark(key, {
          entryId,
          entryAnchor: `${String(entryId)}:${String(line)}`,
          line,
          label,
        })
        if (bookmark === null || bookmark === undefined) {
          setNotice(`已删除书签（${label}）`)
        } else {
          setNotice(`已添加书签 #${bookmark.id}（${label}）；Alt+P / Alt+N 跳转`)
        }
      }
      return
    }
    if ((chatAction === 'chat.prevBookmark' || chatAction === 'chat.nextBookmark') && !modal && !panelOpen) {
      const key = readingKeyRef.current
      if (key !== '') {
        const list = [...(readingStoreRef.current?.listBookmarks(key) ?? [])].sort(
          (a, b) => a.entryId - b.entryId || a.line - b.line,
        )
        if (list.length === 0) {
          setNotice('当前会话还没有书签（Alt+B 添加当前位置）')
          return
        }
        const current = chatRef.current?.getAnchor() ?? null
        const curId = current?.id ?? snapshot.entries[snapshot.entries.length - 1]?.id ?? 0
        const curLine = current?.offset ?? 0
        const forward = chatAction === 'chat.nextBookmark'
        let target = forward
          ? list.find((bookmark) => bookmark.entryId > curId || (bookmark.entryId === curId && bookmark.line > curLine))
          : [...list]
              .reverse()
              .find((bookmark) => bookmark.entryId < curId || (bookmark.entryId === curId && bookmark.line < curLine))
        if (target === undefined) target = forward ? list[0] : list[list.length - 1]
        if (target !== undefined) {
          chatRef.current?.scrollToEntryLine(target.entryId, target.line)
          setNotice(`跳到书签 #${target.id}（${target.label || `${String(target.entryId)}:${String(target.line + 1)}`}）`)
        }
      }
      return
    }
    const escapePressed =
      chatAction === 'chat.escape' ||
      composerAction === 'composer.cancel' ||
      key.escape
    if (escapePressed && !panelOpen && activeTranscriptViewport()?.hasSelection() === true) {
      activeTranscriptViewport()?.clearSelection()
      return
    }
    if (escapePressed && queueEditIndex !== null && !panelOpen) {
      setQueueEditIndex(null)
      setComposerPreset({ text: '', token: Date.now() })
      setNotice('已取消编辑排队消息')
      return
    }
    if (escapePressed && !panelOpen) {
      // 回看模式（离开了尾部）下 Esc 先回底；回到底部后再按才进入打断 / 双击撤回。
      if (draftRef.current === '' && chatAwayFrom !== null) {
        chatRef.current?.toTail()
        return
      }
      if (snapshot.status.turnState !== 'idle') {
        runtime.interrupt()
        return
      }
      if (draftRef.current === '') {
        const now = Date.now()
        if (now - lastEsc.current < REWIND_WINDOW_MS) {
          lastEsc.current = 0
          rewindLastTurn()
        } else {
          lastEsc.current = now
          setNotice('再按一次 Esc：撤回上一轮对话')
        }
      }
      return
    }
    // 聊天回看（对齐 codex 的 PgUp/PgDn；滚轮同义，↑↓ 留给输入框历史）。
    if (chatAction === 'chat.pageUp') {
      chatRef.current?.scrollLines(chatRef.current.page())
      return
    }
    if (chatAction === 'chat.pageDown') {
      chatRef.current?.scrollLines(-chatRef.current.page())
      return
    }
    if (chatAction === 'chat.search') {
      setSearchOpen(true)
      setSearchQuery('')
      setSearchIndex(0)
      return
    }
    if (chatAction === 'global.toggleThinking') {
      // 全局开关：把每块的临时覆盖清掉，所有思考块一起切（否则部分块不跟全局走）。
      setThinkingOverrides((previous) => (previous.size === 0 ? previous : new Map()))
      setExpandThinking((current) => !current)
      return
    }
    if (chatAction === 'global.transcript') {
      setTranscriptOpen(true)
      return
    }
  })

  const handleSubmit = (text: string): void => {
    setNotice(null)
    if (text.trim() === '/copy' && copySelectionText()) return
    if (queueEditIndex !== null) {
      const index = queueEditIndex
      setQueueEditIndex(null)
      if (text.trim() === '') {
        setNotice('排队消息不能是空的（Esc 取消编辑）')
        return
      }
      const edited = runtime.editQueued(index, text)
      setNotice(edited === false ? '保存失败：这条排队消息已经不在了' : '已更新排队消息')
      return
    }
    chatRef.current?.toTail()
    if (planFeedback) {
      setPlanFeedback(false)
      if (text !== '') runtime.answerPlan('rejected', text)
      return
    }
    if (text.trim() === '/theme' || text.trim().startsWith('/theme ')) {
      const arg = text.trim().slice('/theme'.length).trim()
      if (arg === '') {
        openThemePicker()
        return
      }
      if (arg === 'auto') {
        const detected = resolveAutoTheme({ env: process.env })
        applyTheme(detected.id)
        setThemeName(detected.id)
        setThemeRevision((current) => current + 1)
        saveTuiPrefs({ theme: detected.id, themeAuto: true })
        setTuiPrefs((current) => ({ ...current, theme: detected.id, themeAuto: true }))
        setHomeOpen(false)
        setNotice(`已按终端背景自动选择主题：${detected.label}（${detected.id}）`)
        return
      }
      if (arg.startsWith('import ')) {
        const rawPath = arg.slice('import '.length).trim().replace(/^["']|["']$/g, '')
        if (rawPath === '') {
          setNotice('用法：/theme import <主题.json>')
          return
        }
        try {
          if (statSync(rawPath).size > 64 * 1024) {
            setNotice('主题文件过大（上限 64KB）')
            return
          }
          const parsed = parseThemeJson(readFileSync(rawPath, 'utf8'))
          if (!parsed.ok) {
            setNotice(`主题导入失败：${parsed.error}`)
            return
          }
          // 与内置主题 id 冲突：显式写了内置 id 报错；缺 id 被回落成内置 id 时自动改名，
          // 避免「提示已导入并切换」，实际 setCustomThemes 拒绝覆盖内置后仍应用内置主题。
          let imported = parsed.theme
          if (TUI_THEMES.some((theme) => theme.id === imported.id)) {
            let explicitId = false
            try {
              const rawJson: unknown = JSON.parse(readFileSync(rawPath, 'utf8'))
              explicitId =
                typeof rawJson === 'object' &&
                rawJson !== null &&
                typeof (rawJson as Record<string, unknown>)['id'] === 'string' &&
                ((rawJson as Record<string, unknown>)['id'] as string).trim() !== ''
            } catch {
              explicitId = false
            }
            if (explicitId) {
              setNotice(`主题导入失败：id「${imported.id}」与内置主题冲突，请在 JSON 中换一个自定义 id`)
              return
            }
            imported = { ...imported, id: `custom-${Date.now().toString(36)}` }
          }
          const serialized = serializeTheme(imported)
          const nextThemes = [
            ...(tuiPrefs.customThemes ?? []).filter((entry) => {
              const check = parseThemeJson(entry)
              return !check.ok || check.theme.id !== imported.id
            }),
            serialized,
          ].slice(-16)
          installCustomThemes(nextThemes)
          saveTuiPrefs({ customThemes: nextThemes, theme: imported.id, themeAuto: false })
          setTuiPrefs((current) => ({
            ...current,
            customThemes: nextThemes,
            theme: imported.id,
            themeAuto: false,
          }))
          applyTheme(imported.id)
          setThemeName(imported.id)
          setThemeRevision((current) => current + 1)
          setHomeOpen(false)
          setNotice(`已导入并切换主题：${imported.label}（${imported.id}）`)
        } catch (cause) {
          setNotice(`主题导入失败：${cause instanceof Error ? cause.message : String(cause)}`)
        }
        return
      }
      if (arg.startsWith('export ')) {
        const exportMatch = /^export\s+(\S+)\s+(.+)$/.exec(arg)
        const targetName = exportMatch?.[1] ?? ''
        const targetPath = (exportMatch?.[2] ?? '').trim().replace(/^["']|["']$/g, '')
        if (targetName === '' || targetPath === '') {
          setNotice('用法：/theme export <主题id> <输出文件>')
          return
        }
        const found = listThemes().find((theme) => theme.id === normalizeThemeName(targetName))
        if (found === undefined) {
          setNotice(`没有主题「${targetName}」`)
          return
        }
        try {
          writeFileSync(targetPath, serializeTheme(found), 'utf8')
          setNotice(`已导出主题 ${found.id} → ${targetPath}`)
        } catch (cause) {
          setNotice(`主题导出失败：${cause instanceof Error ? cause.message : String(cause)}`)
        }
        return
      }
      const id = normalizeThemeName(arg)
      const found = listThemes().find((theme) => theme.id === id)
      if (found === undefined) {
        setNotice(`没有主题「${arg}」；可用：${listThemes().map((theme) => theme.id).join(' / ')}`)
        return
      }
      applyTheme(found.id)
      setThemeName(found.id)
      setThemeRevision((current) => current + 1)
      saveTuiPrefs({ theme: found.id, themeAuto: false })
      setTuiPrefs((current) => ({ ...current, theme: found.id, themeAuto: false }))
      setHomeOpen(false)
      setNotice(`主题已切换：${found.label}（${found.id}）`)
      return
    }
    if (text.trim() === '/keymap') {
      openKeymap('键位表（/keymap）')
      return
    }
    if (text.trim().startsWith('/keymap ')) {
      const rest = text.trim().slice('/keymap'.length).trim()
      const overrides = { ...(tuiPrefs.keybindingOverrides ?? {}) }
      if (rest === 'reset' || rest === 'reset all') {
        setTuiPrefs((current) => ({ ...current, keybindingOverrides: undefined }))
        saveTuiPrefs({ keybindingOverrides: {} })
        setNotice('键位覆盖已清空（恢复默认键位）')
        return
      }
      if (rest.startsWith('reset ')) {
        const id = rest.slice('reset '.length).trim()
        if (!(id in overrides)) {
          setNotice(`动作 ${id} 没有覆盖项`)
          return
        }
        delete overrides[id]
        const nextOverrides = Object.keys(overrides).length === 0 ? undefined : overrides
        setTuiPrefs((current) => ({ ...current, keybindingOverrides: nextOverrides }))
        saveTuiPrefs({ keybindingOverrides: overrides })
        setNotice(`已恢复 ${id} 的默认键位`)
        return
      }
      if (rest.startsWith('set ')) {
        const parts = rest.slice('set '.length).trim().split(/\s+/)
        const id = parts[0] ?? ''
        const combo = parts.slice(1).join(' ').trim()
        if (id === '' || combo === '') {
          setNotice('用法：/keymap set <动作id> <组合键> | /keymap reset [动作id|all]')
          return
        }
        const candidate = { ...overrides, [id]: combo }
        const built = buildKeymap(candidate)
        const related = built.warnings.filter(
          (warning) => warning.actionId === id || warning.actionIds?.includes(id) === true,
        )
        if (related.length > 0) {
          setNotice(`键位设置失败：${related[0]?.message ?? '非法组合'}（动作 id 可用 /keymap 查看）`)
          return
        }
        setTuiPrefs((current) => ({ ...current, keybindingOverrides: candidate }))
        saveTuiPrefs({ keybindingOverrides: candidate })
        setNotice(`已把 ${id} 绑定为 ${combo}（立即生效）`)
        return
      }
      setNotice('用法：/keymap set <动作id> <组合键> | /keymap reset [动作id|all]')
      return
    }
    if (text.trim() === '/statusline' || text.trim().startsWith('/statusline ')) {
      const arg = text.trim().slice('/statusline'.length).trim()
      if (arg === '') {
        setHomeOpen(false)
        openSettings('状态栏')
        return
      }
      const saveConfig = (next: ReturnType<typeof normalizeStatusLineConfig>, message: string): void => {
        setStatusLineConfig(next)
        const patch = statusLinePrefsPatch(next)
        saveTuiPrefs(patch)
        setTuiPrefs((current) => ({ ...current, ...patch }))
        setNotice(message)
      }
      if (arg === 'list') {
        setNotice(`状态栏顺序：${statusLineConfig.order.join(' · ')}；隐藏：${statusLineConfig.hidden.join('、') || '无'}`)
        return
      }
      if (arg === 'reset') {
        saveConfig(normalizeStatusLineConfig(), '状态栏配置已重置为默认')
        return
      }
      if (arg.startsWith('order ')) {
        const order = arg.slice('order '.length).split(/[\s,]+/).filter((part) => part !== '')
        const next = normalizeStatusLineConfig({ ...statusLineConfig, order })
        saveConfig(next, `状态栏顺序已更新：${next.order.join(' · ')}`)
        return
      }
      if (arg.startsWith('hide ') || arg.startsWith('show ')) {
        const hide = arg.startsWith('hide ')
        const rawIds = arg.slice(hide ? 'hide '.length : 'show '.length).split(/[\s,]+/).filter((part) => part !== '')
        // 归一别名与大小写（context/CTX → ctx、queue → queued），否则 prefPatch 查不到基础段、
        // visibleHidden 又按原始 id 过滤，导致「隐藏了但没生效」。
        const ids = rawIds.map((rawId) => {
          const lower = rawId.toLowerCase()
          return STATUS_SEGMENT_ALIASES[lower] ?? lower
        })
        const hidden = hide
          ? [...new Set([...statusLineConfig.hidden, ...ids])]
          : statusLineConfig.hidden.filter((id) => !ids.includes(id))
        const next = normalizeStatusLineConfig({ ...statusLineConfig, hidden })
        // 与设置页共享的状态栏段开关同步（基础段才在 statusBarPrefs 里）
        const prefPatch: Record<string, boolean> = {}
        for (const id of ids) {
          if (id in statusBarPrefs) prefPatch[id] = !hide
        }
        if (Object.keys(prefPatch).length > 0) {
          setStatusBarPrefs((current) => ({ ...current, ...prefPatch }))
          if (typeof runtime.setSettingValue === 'function') {
            for (const [id, visible] of Object.entries(prefPatch)) {
              void runtime.setSettingValue('tui', `statusBar.${id}`, visible).catch(() => undefined)
            }
          }
        }
        saveConfig(next, `${hide ? '已隐藏' : '已显示'}：${ids.join('、')}`)
        return
      }
      if (arg.startsWith('color ')) {
        const match = /^color\s+(\S+)\s+(#[0-9a-fA-F]{3,6}|clear)$/.exec(arg)
        if (match === null) {
          setNotice('用法：/statusline color <段> <#rrggbb|clear>')
          return
        }
        const id = match[1]!
        const value = match[2]!
        const colors = { ...statusLineConfig.colors }
        if (value === 'clear') delete colors[id]
        else colors[id] = value
        const next = normalizeStatusLineConfig({ ...statusLineConfig, colors })
        saveConfig(next, value === 'clear' ? `已清除 ${id} 颜色` : `已设置 ${id} 颜色 ${value}`)
        return
      }
      if (arg.startsWith('provider ')) {
        const rest = arg.slice('provider '.length).trim()
        if (rest.startsWith('remove ')) {
          const id = rest.slice('remove '.length).trim()
          const next = normalizeStatusLineConfig({
            ...statusLineConfig,
            customProviders: statusLineConfig.customProviders.filter((provider) => provider.id !== id),
          })
          saveConfig(next, `已移除状态栏 provider：${id}`)
          return
        }
        if (rest.startsWith('add ')) {
          const tokens = rest.slice('add '.length).trim().split(/\s+/)
          const id = (tokens[0] ?? '').toLowerCase()
          const command = tokens[1] ?? ''
          const args = tokens.slice(2)
          if (id === '' || command === '') {
            setNotice('用法：/statusline provider add <id> <命令> [参数...]')
            return
          }
          if (statusLineConfig.customProviders.some((provider) => provider.id === id)) {
            setNotice(`provider id「${id}」已存在（先 /statusline provider remove ${id}）`)
            return
          }
          const next = normalizeStatusLineConfig({
            ...statusLineConfig,
            customProviders: [...statusLineConfig.customProviders, { id, command, args }],
          })
          if (!next.customProviders.some((provider) => provider.id === id)) {
            setNotice('provider id 非法（小写字母开头，仅 a-z0-9_-，最多 24 字符）')
            return
          }
          saveConfig(next, `已添加状态栏 provider：${id}`)
          return
        }
        setNotice('用法：/statusline provider add <id> <命令> [参数...] | remove <id>')
        return
      }
      setNotice('用法：/statusline [list|reset|order a,b,c|hide a,b|show a,b|color <段> <#hex|clear>|provider add/remove]')
      return
    }
    const trimmed = text.trim()
    if (trimmed === '/status') {
      setStatusOpen(true)
      setStatusScroll(0)
      loadUsageStats()
      return
    }
    if (trimmed === '/usage') {
      openUsage()
      return
    }
    if (trimmed === '/side' || trimmed.startsWith('/side ')) {
      const question = trimmed.slice('/side'.length).trim()
      if (question === '') setNotice('用法：/side <问题>（只读一次性问答，不落盘）')
      else startSideAsk(question)
      return
    }
    if (
      trimmed === '/worktree' ||
      trimmed === '/worktrees' ||
      trimmed.startsWith('/worktree ') ||
      trimmed.startsWith('/worktrees ')
    ) {
      const rest = trimmed.replace(/^\/worktrees?\s*/, '')
      if (rest === '' || rest === 'ls' || rest === 'list') {
        openWorktreeOverlay()
        return
      }
      if (rest.startsWith('new ')) {
        const parts = rest.slice('new '.length).trim().split(/\s+/)
        const refToken = parts[0] ?? ''
        const task = parts.slice(1).join(' ').trim()
        if (task === '') {
          setNotice('用法：/worktree new <ref|-> <首条消息>（ref 用 - 表示当前 HEAD）')
          return
        }
        const create = (runtime as {
          createWorktreeSession?: (input: {
            repo: string
            ref?: string
            text: string
          }) => Promise<{ sessionPath: string }>
        }).createWorktreeSession
        if (typeof create !== 'function') {
          setNotice('当前宿主不支持工作树')
          return
        }
        void create
          .call(runtime, {
            repo: snapshot.status.cwd ?? '',
            ...(refToken === '-' || refToken === '' ? {} : { ref: refToken }),
            text: task,
          })
          .then(() => setNotice('已在工作树里新建会话并发送首条消息'))
          .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
        return
      }
      setNotice('用法：/worktree [new <ref|-> <消息>] 或直接 /worktree 打开管理浮层')
      return
    }
    if (trimmed === '/title' || trimmed.startsWith('/title ')) {
      const arg = trimmed.slice('/title'.length).trim().toLowerCase()
      const next = arg === 'on' ? true : arg === 'off' ? false : tuiPrefs.terminalTitle !== false
      if (arg === '' || arg === 'status') {
        setNotice(`终端标题：${next ? '开' : '关'}（/title on|off 切换）`)
      } else if (arg === 'on' || arg === 'off') {
        setTuiPrefs((current) => ({ ...current, terminalTitle: next }))
        saveTuiPrefs({ terminalTitle: next })
        setNotice(`终端标题已${next ? '开启' : '关闭'}`)
      } else setNotice('用法：/title [on|off]')
      return
    }
    if (trimmed === '/fold' || trimmed.startsWith('/fold ')) {
      const arg = trimmed.slice('/fold'.length).trim().toLowerCase()
      const next = arg === '' ? processFold === 'verbose' ? 'standard' : 'verbose' : arg === 'off' ? 'verbose' : 'standard'
      setProcessFold(next)
      if (next === 'verbose') setFoldedReplies('all')
      setNotice(`过程折叠：${next === 'verbose' ? '已展开（verbose）' : '历史轮折叠（standard）'}`)
      return
    }
    if (trimmed === '/bidi' || trimmed.startsWith('/bidi ')) {
      const arg = trimmed.slice('/bidi'.length).trim().toLowerCase()
      const next = arg === 'on' ? true : arg === 'off' ? false : tuiPrefs.bidiIsolation === true
      if (arg === 'on' || arg === 'off') {
        if (next) process.env.NUMA_BIDI_ISOLATE = '1'
        else delete process.env.NUMA_BIDI_ISOLATE
        setTuiPrefs((current) => ({ ...current, bidiIsolation: next }))
        saveTuiPrefs({ bidiIsolation: next })
      }
      setNotice(`BiDi 隔离：${next ? '开' : '关'}（/bidi on|off 切换）`)
      return
    }
    if (trimmed === '/mouse' || trimmed.startsWith('/mouse ')) {
      const parts = trimmed.split(/\s+/)
      const which = (parts[1] ?? '').toLowerCase()
      const value = (parts[2] ?? '').toLowerCase()
      if ((which === 'right' || which === 'middle' || which === 'selection') && (value === 'on' || value === 'off')) {
        const enabled = value === 'on'
        const patch =
          which === 'right'
            ? { rightClickPaste: enabled }
            : which === 'middle'
              ? { middleClickPaste: enabled }
              : { mouseSelection: enabled }
        setTuiPrefs((current) => ({ ...current, ...patch }))
        saveTuiPrefs(patch)
        const label = which === 'right' ? '右键粘贴' : which === 'middle' ? '中键粘贴' : '输入框鼠标选区'
        setNotice(`${label}已${enabled ? '开启' : '关闭'}`)
      } else {
        setNotice(
          `鼠标：输入框选区 ${tuiPrefs.mouseSelection === false ? '关' : '开'} · 右键粘贴 ${tuiPrefs.rightClickPaste === false ? '关' : '开'} · 中键粘贴 ${tuiPrefs.middleClickPaste === false ? '关' : '开'}（/mouse selection|right|middle on|off）`,
        )
      }
      return
    }
    if (trimmed === '/copyonselect' || trimmed.startsWith('/copyonselect ')) {
      const arg = trimmed.slice('/copyonselect'.length).trim().toLowerCase()
      const current = copyOnSelect
      const next = arg === 'on' ? true : arg === 'off' ? false : current
      if (arg === 'on' || arg === 'off') {
        setCopyOnSelect(next)
        copyOnSelectRef.current = next
        setTuiPrefs((state) => ({ ...state, copyOnSelect: next }))
        saveTuiPrefs({ copyOnSelect: next })
      }
      setNotice(`拖选后自动复制：${next ? '开' : '关'}（/copyonselect on|off 切换）`)
      return
    }
    if (trimmed === '/scroll' || trimmed.startsWith('/scroll ')) {
      const arg = trimmed.slice('/scroll'.length).trim()
      if (arg === '') {
        setNotice(`滚轮每格行数：${wheelLines}（/scroll <1-10> 设置）`)
        return
      }
      const parsed = Number.parseInt(arg, 10)
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 10) {
        setNotice('用法：/scroll <1-10>')
        return
      }
      setWheelLines(parsed)
      setTuiPrefs((state) => ({ ...state, mouseScrollSpeed: parsed }))
      saveTuiPrefs({ mouseScrollSpeed: parsed })
      setNotice(`滚轮每格行数：${parsed}`)
      return
    }
    if (trimmed === '/notify' || trimmed.startsWith('/notify ')) {
      const parts = trimmed.split(/\s+/)
      const method = (parts[1] ?? '').toLowerCase()
      const condition = (parts[2] ?? '').toLowerCase()
      const methods = ['auto', 'osc9', 'osc777', 'bel', 'off']
      if (method === '') {
        setNotice(
          `通知：${tuiPrefs.notificationMethod ?? 'auto'} · ${tuiPrefs.notificationCondition ?? 'unfocused'}（/notify <auto|osc9|osc777|bel|off> [always|unfocused]）`,
        )
        return
      }
      if (!methods.includes(method) || (condition !== '' && condition !== 'always' && condition !== 'unfocused')) {
        setNotice('用法：/notify <auto|osc9|osc777|bel|off> [always|unfocused]')
        return
      }
      const patch = {
        notificationMethod: method,
        ...(condition === '' ? {} : { notificationCondition: condition }),
      }
      setTuiPrefs((state) => ({ ...state, ...patch }))
      saveTuiPrefs(patch)
      setNotice(
        `通知：${method}${condition === '' ? '' : ` · ${condition}`}`,
      )
      return
    }
    if (trimmed === '/image' || trimmed.startsWith('/image ')) {
      const arg = trimmed.slice('/image'.length).trim().toLowerCase()
      const protocols = ['auto', 'kitty', 'sixel', 'iterm2', 'halfblock']
      if (arg === '') {
        setNotice(`图片预览协议：${tuiPrefs.imageProtocol ?? 'auto'}（/image <auto|kitty|sixel|iterm2|halfblock>）`)
        return
      }
      if (!protocols.includes(arg)) {
        setNotice('用法：/image <auto|kitty|sixel|iterm2|halfblock>')
        return
      }
      const next = arg as 'auto' | 'kitty' | 'sixel' | 'iterm2' | 'halfblock'
      setTuiPrefs((state) => ({ ...state, imageProtocol: next }))
      saveTuiPrefs({ imageProtocol: next })
      setNotice(`图片预览协议：${next}`)
      return
    }
    if (trimmed === '/pointer' || trimmed.startsWith('/pointer ')) {
      const arg = trimmed.slice('/pointer'.length).trim().toLowerCase()
      const current = tuiPrefs.pointerShape !== false
      const next = arg === 'on' ? true : arg === 'off' ? false : current
      if (arg === 'on' || arg === 'off') {
        setTuiPrefs((state) => ({ ...state, pointerShape: next }))
        saveTuiPrefs({ pointerShape: next })
        if (!next && stdout?.isTTY === true && lastPointerShape.current !== 'default') {
          lastPointerShape.current = 'default'
          try {
            stdout.write('\x1b]22;default\x07')
          } catch {
            // 终端不支持时忽略
          }
        }
      }
      setNotice(`OSC 22 指针形状：${next ? '开' : '关'}（/pointer on|off 切换）`)
      return
    }
    if (trimmed === '/vim' || trimmed.startsWith('/vim ')) {
      const arg = trimmed.slice('/vim'.length).trim().toLowerCase()
      if (arg === '' || arg === 'status') {
        setNotice(`Vim 模式：${vimMode ? '开' : '关'}（/vim on|off 切换，Alt+M 快捷切换）`)
      } else if (arg === 'on' || arg === 'off') {
        const next = arg === 'on'
        setVimMode(next)
        setTuiPrefs((current) => ({ ...current, vimMode: next }))
        saveTuiPrefs({ vimMode: next })
        setNotice(`Vim 模式已${next ? '开启' : '关闭'}`)
      } else setNotice('用法：/vim [on|off]')
      return
    }
    if (text.startsWith('/')) {
      /**
       * 这条命令是不是只开了个浮层：是就留在首页（Esc 关掉浮层回来还是落地页，
       * 例如 `/model` 看一眼模型）；不是（`/help`、`/compact`、`/new`…）就退场，
       * 免得命令的回执落在会话流里却看不见。
       */
      let overlayOpened = false
      dispatch(text, runtime, {
        openPicker: () => {
          overlayOpened = true
          openSessionPicker()
        },
        openModels: () => {
          overlayOpened = true
          setModelPicker(true)
          setModelIndex(0)
          setModelQuery('')
        },
        openPresets: () => {
          overlayOpened = true
          setPresetPicker(true)
          setPresetIndex(0)
          setPresetQuery('')
        },
        openSkills: () => {
          overlayOpened = true
          setSkillsPicker(true)
          setSkillsIndex(0)
          setSkillsQuery('')
        },
        toggleThinking: (visible) => {
          const next = visible ?? !expandThinking
          setThinkingOverrides((previous) => (previous.size === 0 ? previous : new Map()))
          setExpandThinking(next)
          setNotice(next ? '思考块已展开（Ctrl+T 随时切换）' : '思考块已折叠（Ctrl+T 随时切换）')
        },
        openAgents: () => {
          overlayOpened = true
          openAgents()
        },
        openSettings: (query) => {
          overlayOpened = true
          openSettings(query ?? '')
        },
        notice: setNotice,
      })
      if (!overlayOpened) setHomeOpen(false)
      return
    }
    setHomeOpen(false)
    // 图片合流：附件芯片（剪贴板贴图）先读成 data URL，正文里的图片路径交给
    // extractImages；两类失败一起提示。发完即清空芯片。
    const fromChips: string[] = []
    const failedChips: string[] = []
    for (const att of attachments) {
      try {
        fromChips.push(readImageAsDataUrl(att.path))
      } catch {
        failedChips.push(att.name)
      } finally {
        // 芯片已消费成 data URL；只有本进程落在临时目录的 PNG 才清理，用户原图不动。
        if (att.temp === true) cleanupClipboardTempFile(att.path)
      }
    }
    attachmentsRef.current = []
    setAttachments([])
    const attached = extractImages(text)
    const failed = [...failedChips, ...attached.failed]
    if (failed.length > 0) {
      setNotice(`图片读取失败（太大或 IO 错误）：${failed.join('、')}`)
    }
    const images = [...fromChips, ...attached.images]
    runtime.submit(attached.text, images.length > 0 ? images : undefined)
  }

  const modal =
    searchOpen ||
    copyMode !== null ||
    linkConfirm !== null ||
    statusOpen ||
    worktreeOpen ||
    usageOpen ||
    sideAsk !== null ||
    themePicker ||
    keymapOpen ||
    approval !== null ||
    question !== null ||
    picker ||
    transcriptOpen ||
    modelPicker ||
    presetPicker ||
    skillsPicker ||
    settingsOpen ||
    preview !== null ||
    agentView !== null ||
    (plan !== null && !planFeedback)

  /** modal 开合时清一次输入框选区（浮层打开期间的 Ctrl+C 不该复制被遮住的旧选区）。 */
  const wasModalRef = useRef(false)
  useEffect(() => {
    if (wasModalRef.current === modal) return
    wasModalRef.current = modal
    resetComposerSelection()
  }, [modal, resetComposerSelection])

  /** 子代理转录的条数（标题用；切片与滚动都在 TranscriptViewport 里按行算）。 */
  const agentTotal = agentEntries?.length ?? 0
  /** 对话页输入框宽度：整幅内容宽（与 ChatView 的 maxWidth 同口径）。 */
  const chatComposerWidth = Math.max(20, columns - PAD.page * 2)
  /** 选择器/浮层整宽（ListSelection 的宽度与点击列原点必须同一口径）。 */
  const pickerOverlayWidth = Math.max(24, columns - PAD.page * 2)
  /** 工作树列表可用行数：帧行数 − 状态栏 − 外框上下 2 行 − 标题 1 行 − 提示 1 行。 */
  const worktreeViewportLines = Math.max(1, frameRows - statusbarLines - 4)
  /** `/status` 富卡片视图（本轮用量取最后一条带 usage 的条目）。 */
  const statusCardView = useMemo(() => {
    let turnUsage: { inputTokens: number; outputTokens: number; cacheHitTokens?: number; cacheMissTokens?: number } | null = null
    for (let index = snapshot.entries.length - 1; index >= 0; index -= 1) {
      const entry = snapshot.entries[index]
      if (entry !== undefined && 'usage' in entry && entry.usage !== undefined) {
        turnUsage = entry.usage
        break
      }
    }
    return {
      status: snapshot.status,
      surfaces: snapshot.surfaces,
      sessionTitle,
      turnUsage,
      usageStats,
      queue: { queued: (snapshot.queued ?? []).length, notices: (snapshot.notices ?? []).length },
      backgroundWorks: snapshot.surfaces.backgroundWorks ?? [],
    }
  }, [snapshot.status, snapshot.surfaces, snapshot.entries, snapshot.queued, snapshot.notices, sessionTitle, usageStats])

  // /status 与 /usage 的滚动几何：总行数来自同一份纯函数，键位处理读 ref 里的最大偏移。
  const statusCardOuterWidth = Math.max(24, columns - PAD.page * 2)
  const statusTotalLines = statusCardLines(statusCardView, Math.max(8, statusCardOuterWidth - 4)).length
  const statusMaxScroll = Math.max(0, statusTotalLines - statusCardViewportLines)
  statusMaxScrollRef.current = statusMaxScroll
  const statusScrollStart = Math.max(0, Math.min(statusScroll, statusMaxScroll))
  const statusScrollEnd = Math.min(statusTotalLines, statusScrollStart + statusCardViewportLines)
  const usageTotalLines =
    usageStats === null ? 0 : usageCardLines(usageStats, Math.max(20, columns - 4)).length
  const usageMaxScroll = Math.max(0, usageTotalLines - usageViewport)
  usageMaxScrollRef.current = usageMaxScroll
  const usageScrollStart = Math.max(0, Math.min(usageScroll, usageMaxScroll))

  /** 通用直播活动行：回合跑动/等审批/等回答/计划评审/压缩中/后台作业时显示。 */
  const activityStatus: ActivityLineStatus | null =
    approval !== null
      ? 'approval'
      : question !== null
        ? 'question'
        : plan !== null
          ? 'plan'
          : snapshot.status.turnState === 'thinking'
            ? 'thinking'
            : snapshot.status.turnState === 'working'
              ? 'working'
              : snapshot.status.compactingSince !== undefined
                ? 'working'
                : (snapshot.surfaces.backgroundWorks ?? []).length > 0 && snapshot.status.turnState === 'idle'
                  ? 'idle'
                  : null
  const activityTitle =
    approval !== null
      ? `等待审批：${approval.toolName}`
      : question !== null
        ? '等待回答模型提问'
        : plan !== null
          ? '等待评审计划'
          : snapshot.status.compactingSince !== undefined
            ? '正在压缩上下文'
            : snapshot.status.turnState === 'thinking'
              ? '思考中'
              : snapshot.status.turnState === 'working'
                ? '执行中'
                : '后台作业'
  const activityDetails = useMemo(() => {
    if (activityStatus === null || activityStatus === 'idle') return []
    const lines: string[] = []
    for (let index = snapshot.entries.length - 1; index >= 0 && lines.length < 3; index -= 1) {
      const entry = snapshot.entries[index]
      if (entry === undefined) continue
      let text = ''
      if (entry.kind === 'text' || entry.kind === 'thinking') text = entry.text
      else if (entry.kind === 'system') text = displayTextOf(entry)
      else if (entry.kind === 'tool') text = `${entry.call.name} · ${entry.call.status}`
      if (text.trim() === '') continue
      const tail = text.trim().split('\n').slice(-2)
      for (const line of tail.reverse()) {
        if (line.trim() !== '') lines.unshift(line.trim())
        if (lines.length >= 3) break
      }
    }
    return lines
  }, [activityStatus, snapshot.entries])

  /** 状态栏布局覆盖：顺序/隐藏/颜色来自 statusline-config，provider 输出由上面的 effect 刷新。 */
  const statusBarLayout = useMemo<StatusBarLayout>(() => {
    const providers = statusLineConfig.customProviders.map((provider) => ({
      id: provider.id,
      render: () => statusProviderOutputs[provider.id] ?? '',
      priority: 10,
      intervalMs: 5000,
    }))
    const [first, ...rest] = providers
    const visibleHidden = statusLineConfig.hidden.filter((id) => {
      if (!(id in statusBarPrefs)) return true
      return statusBarPrefs[id as keyof StatusBarPrefsView] !== true
    })
    return {
      order: [...statusLineConfig.order],
      hidden: visibleHidden,
      colors: { ...statusLineConfig.colors },
      ...(first === undefined ? {} : { provider: first }),
      ...(rest.length === 0 ? {} : { providers: rest }),
    }
  }, [statusLineConfig, statusProviderOutputs, statusBarPrefs])

  /** 动态页脚提示（优先级模型；空闲普通输入时不出现，避免无谓占行）。 */
  const footerHintText = useMemo(() => {
    if (modal) return undefined
    const percent =
      snapshot.status.contextWindow > 0
        ? Math.round((snapshot.status.contextUsed / snapshot.status.contextWindow) * 100)
        : undefined
    const editorAvailable = Boolean(process.env.VISUAL ?? process.env.EDITOR)
    const result = buildFooterHints(
      {
        mode: 'normal',
        isRunning: snapshot.status.turnState !== 'idle',
        queueCount: (snapshot.queued ?? []).length,
        newlineHint: draftRows > 1,
        externalEditorAvailable: editorAvailable && (draftHasText || vimMode),
        vimMode: null,
        goal: snapshot.surfaces.goal?.objective,
        contextPercent: percent !== undefined && percent >= 80 ? percent : undefined,
        backgroundWorks: (snapshot.surfaces.backgroundWorks ?? []).length,
        keymap,
      },
      Math.max(20, columns - PAD.page * 2),
    )
    return result.lines.length === 0 ? undefined : result.lines.join('\n')
  }, [
    modal,
    snapshot.status.turnState,
    snapshot.status.contextWindow,
    snapshot.status.contextUsed,
    snapshot.queued,
    draftRows,
    draftHasText,
    vimMode,
    snapshot.surfaces.goal?.objective,
    snapshot.surfaces.backgroundWorks,
    keymap,
    columns,
  ])

  /**
   * 输入框：对话页整幅、首页居中定宽——两处只差宽度与占位文案，其余 props 同源
   * （补全面板、附件芯片、会话按钮、快捷键全走同一份）。
   */
  const renderComposer = (width: number, placeholder?: string): JSX.Element => (
    <Composer
      disabled={modal}
      width={width}
      models={models}
      {...(placeholder === undefined ? {} : { placeholder })}
      completionsEnabled={!planFeedback}
      lister={dockLister}
      roots={mentionRoots}
      onPanelOpenChange={setPanelOpen}
      onDraftChange={handleDraftChange}
      preset={composerPreset}
      {...(draftsEnabled ? { draftKey: snapshot.status.sessionId ?? 'unsaved' } : {})}
      skills={skillMentions}
      attachments={attachments}
      onRemoveAttachment={removeAttachment}
      onPreviewAttachment={previewAttachment}
      onOpenSessions={openSessionPicker}
      onHelp={() => openKeymap('快捷键指南（?）')}
      vimMode={vimMode}
      keymap={keymap}
      onNotice={setNotice}
      onSelectionChange={(text) => {
        composerSelectionRef.current = text
      }}
      selectionResetKey={composerSelectionReset}
      mouseSelection={tuiPrefs.mouseSelection !== false}
      {...(footerHintText === undefined ? {} : { footerHint: footerHintText })}
      footerExtras={tuiComposerFooterExtras}
      working={snapshot.status.turnState !== 'idle'}
      animations={animationsActive}
      rawMode={rawMode}
      escapeClaimRef={composerEscapeClaimRef}
      onExternalEditorBusyChange={handleExternalEditorBusyChange}
      escapeOwnedByParent={planFeedback}
      ignition={effortIgnition}
      registerClick={registerClick}
      onSubmit={handleSubmit}
    />
  )

  const searchBarNode =
    searchOpen ? (
      <SearchBar
        query={searchQuery}
        index={searchMatches.length === 0 ? 0 : Math.min(searchIndex, searchMatches.length - 1)}
        total={searchMatches.length}
        {...(activeMatch === undefined ? {} : { preview: activeMatch.text })}
        columns={columns}
      />
    ) : undefined

  return (
    <Box height={frameRows} width="100%" flexDirection="column" overflow="hidden" paddingX={PAD.page}>
      {linkConfirm !== null ? (
        <Box borderStyle="single" borderColor={BORDER.frame} paddingX={PAD.inline} flexDirection="column">
          <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
            打开本地文件？y 确认 / n 取消
          </Text>
          <Text {...TEXT.secondary} wrap="truncate-end">
            {linkConfirm.url}
          </Text>
        </Box>
      ) : statusOpen ? (
        <Box flexDirection="column" alignItems="center" gap={GAP.tight}>
          <StatusCard
            view={statusCardView}
            width={statusCardOuterWidth}
            scroll={statusScroll}
            viewportLines={statusCardViewportLines}
          />
          <Text {...TEXT.secondary}>
            {statusTotalLines > statusCardViewportLines
              ? `第 ${statusScrollStart + 1}–${statusScrollEnd}/${statusTotalLines} 行 · ↑↓ PgUp/PgDn 滚动 · `
              : ''}
            Esc 关闭 · /usage 看用量统计
          </Text>
        </Box>
      ) : worktreeOpen ? (
        <WorktreeOverlay
          repo={snapshot.status.cwd ?? ''}
          rows={worktrees}
          index={worktreeIndex}
          loading={worktreeLoading}
          error={worktreeError}
          notice={notice}
          confirmRemove={worktreeConfirm}
          viewportLines={worktreeViewportLines}
          registerClick={registerClick}
          onRowClick={(index) => {
            if (worktreeLoading) return
            if (index !== worktreeIndex) {
              setWorktreeIndex(index)
              return
            }
            const target = worktrees[index]
            if (target === undefined) return
            const session = target.sessions[0]
            if (session !== undefined) {
              openWorktreeSession(session)
            } else setNotice('这个工作树里还没有会话（可用 /worktree new 新建）')
          }}
        />
      ) : usageOpen ? (
        <UsageOverlay
          stats={usageStats}
          loading={usageLoading}
          error={usageError}
          width={columns}
          scroll={usageScroll}
          viewportLines={usageViewport}
        />
      ) : sideAsk !== null ? (
        <SideAskOverlay
          state={sideAsk}
          width={columns}
          scroll={sideAskScroll}
          viewportLines={sideAskViewportLines(frameRows, statusbarLines)}
        />
      ) : themePicker ? (
        <ThemePicker themes={listThemes()} index={themeIndex} activeId={themeName} previewing />
      ) : keymapOpen ? (
        <KeymapOverlay
          rows={keymapList}
          warnings={keymap.warnings}
          start={Math.max(0, keymapIndex - 10)}
          index={keymapIndex}
          title={keymapTitle}
        />
      ) : preview !== null ? (
        <PreviewOverlay
          title={preview.title}
          index={preview.index}
          total={preview.sources.length}
          block={previewBlock}
          protocolSequence={previewProtocol?.sequence ?? null}
          {...(previewProtocol === null ? {} : { protocolLabel: previewProtocol.label })}
          loading={previewLoading}
          error={previewError}
          registerClick={registerClick}
          onClose={() => setPreview(null)}
        />
      ) : agentView !== null && agentView.mode === 'list' ? (
        <AgentsOverlay
          rows={agentRows}
          index={agentIndex}
          prompt={agentPrompt}
          viewportLines={agentViewportLines}
          registerClick={registerClick}
          onOpenAgent={(index, row) => {
            setAgentIndex(index)
            openAgentTranscript(row.file, row.title, true)
          }}
        />
      ) : agentView !== null && agentView.mode === 'transcript' ? (
        <TranscriptOverlay
          ref={peekRef}
          entries={agentEntries ?? EMPTY_ENTRIES}
          total={agentTotal}
          title={agentView.title}
          columns={columns}
          viewportLines={overlayViewportLines}
          hint={PEEK_HINT}
          {...(agentPeekError === null ? {} : { emptyHint: `加载失败：${agentPeekError}` })}
          registerClick={registerClick}
          toolOverrides={toolOverrides}
          toolDefaultOpen={toolDefaultOpen}
          onToggleTool={toggleTool}
          thinkingOverrides={thinkingOverrides}
          expandThinking={expandThinking}
          onToggleThinking={toggleThinking}
          {...(searchBarNode === undefined ? {} : { searchBar: searchBarNode })}
          searchHighlight={searchHighlight}
          themeRevision={themeRevision}
          onOpenLink={openExternalLink}
          toolCardExtras={tuiToolCardExtras}
          rowExtras={tuiTranscriptRowExtras}
          animations={animationsActive}
        />
      ) : picker ? (
        <SessionPicker
          level={isWorkspaceLevel ? 'workspaces' : 'sessions'}
          workspaces={visibleWorkspaces}
          workspaceTitle={pickerWorkspace === null ? null : workspaceLabel(pickerWorkspace)}
          sessions={visibleSessions}
          total={isWorkspaceLevel ? workspaceList.length : pickerList.length}
          start={pickerStart}
          index={pickerIndex}
          page={pickerPage}
          query={pickerQuery}
          buffer={pickerBuffer}
          armed={pickerArmed}
          loading={snapshot.sessionsLoading}
          sessionStates={snapshot.sessionStates}
          {...(typeof runtime.peekTranscript === 'function'
            ? { previewLoader: sessionPreviewLoader, previewScroll: pickerPreviewScroll }
            : {})}
          columns={columns}
          registerClick={registerClick}
          notice={pickerNotice}
        />
      ) : transcriptOpen ? (
        <TranscriptOverlay
          ref={overlayRef}
          entries={snapshot.entries}
          total={snapshot.entries.length}
          columns={columns}
          viewportLines={overlayViewportLines}
          registerClick={registerClick}
          toolOverrides={toolOverrides}
          toolDefaultOpen={toolDefaultOpen}
          onToggleTool={toggleTool}
          thinkingOverrides={thinkingOverrides}
          expandThinking={expandThinking}
          onToggleThinking={toggleThinking}
          {...(searchBarNode === undefined ? {} : { searchBar: searchBarNode })}
          searchHighlight={searchHighlight}
          themeRevision={themeRevision}
          onOpenLink={openExternalLink}
          toolCardExtras={tuiToolCardExtras}
          rowExtras={tuiTranscriptRowExtras}
          animations={animationsActive}
        />
      ) : modelPicker ? (
        <ModelPicker
          models={modelList}
          index={modelIndex}
          query={modelQuery}
          width={pickerOverlayWidth}
          registerClick={registerClick}
          onHighlight={setModelIndex}
          onSelect={() => applyModel()}
        />
      ) : presetPicker && presetSurface !== null ? (
        <PresetPicker
          presets={presetList}
          current={presetSurface.current}
          defaultName={presetSurface.defaultName}
          index={presetIndex}
          query={presetQuery}
          width={pickerOverlayWidth}
          registerClick={registerClick}
          onHighlight={setPresetIndex}
          onSelect={() => applyPreset()}
        />
      ) : skillsPicker ? (
        <SkillsPicker
          skills={skillsList}
          index={skillsIndex}
          query={skillsQuery}
          width={pickerOverlayWidth}
          registerClick={registerClick}
          onHighlight={setSkillsIndex}
          onSelect={() => applySkill()}
        />
      ) : settingsOpen ? (
        <SettingsOverlay
          sections={settingsSections}
          rows={settingsRows}
          values={settingsValues}
          focusRow={settingsFocusRow}
          windowStart={settingsWindow}
          viewport={settingsViewport}
          editing={settingsEdit}
          notice={settingsNotice}
          section={settingsSection}
          group={settingsGroup}
        />
      ) : home ? (
        // 首页（落地页）：品牌块 + 居中定宽输入框 + 框下参数行 + Tips + 双角铭牌；
        // 状态栏在这一屏不画（模型/强度/模式/权限已由参数行承载）。
        <Home
          model={snapshot.status.model}
          effort={snapshot.status.effort ?? '-'}
          surfaces={snapshot.surfaces}
          cwd={snapshot.status.cwd}
          tips={HOME_TIPS}
          setup={modelSetup}
          animations={animationsActive}
          starfield={starfieldActive}
          // 输入框之外的高度都要算进版面：补全面板 8 行、多行草稿每行 1、附件芯片 1 行。
          // 漏算的后果不是显示不全，而是 ink 的 flex 把带边框的输入盒压扁（边框与文字挤一行）。
          reserveRows={(panelOpen ? PANEL_RESERVE_ROWS : 0) + (draftRows - 1) + (attachments.length > 0 ? 1 : 0)}
        >
          {(width) => renderComposer(width, HOME_PLACEHOLDER)}
        </Home>
      ) : (
        <>
          <Box flexDirection="column" flexGrow={1} minHeight={0}>
            <ChatView
              entries={snapshot.entries}
              conversationKey={snapshot.status.sessionId ?? undefined}
              turnState={snapshot.status.turnState}
              compactingSince={snapshot.status.compactingSince}
              searchActive={searchOpen || searchQuery.trim() !== ''}
              expandThinking={expandThinking}
              animations={animationsActive}
              empty={snapshot.entries.length === 0}
              maxWidth={Math.max(20, columns - PAD.page * 2)}
              columns={columns}
              // 刻度栏居中按「帧高 − 状态栏」（只在终端改尺寸时才变）：聊天区可用高度会随
              // 「回到底部」胶囊、草稿行数变化，按它居中会让整块刻度每滚一下上下挪一行
              railCenterLines={Math.max(1, frameRows - statusbarLines)}
              viewportRef={chatRef}
              onAtTailChange={handleChatAtTail}
              onUnseenActivityChange={handleChatUnseen}
              onAnchorChange={handleReadingAnchorChange}
              toolOverrides={toolOverrides}
              toolDefaultOpen={toolDefaultOpen}
              onToggleTool={toggleTool}
              thinkingOverrides={thinkingOverrides}
              onToggleThinking={toggleThinking}
              processFold={processFold}
              collapseTiming={collapseTiming}
              foldedReplies={foldedReplies}
              onPreviewImages={handlePreviewImages}
              onOpenAgent={handleOpenAgent}
              onPickTurn={(turn) => chatRef.current?.jumpToTurn(turn)}
              searchHighlight={searchHighlight}
              themeRevision={themeRevision}
              onOpenLink={openExternalLink}
              toolCardExtras={tuiToolCardExtras}
              rowExtras={tuiTranscriptRowExtras}
              registerClick={registerClick}
            />
          </Box>
          <Box flexShrink={0} flexDirection="column">
            <TaskStrips goal={snapshot.surfaces.goal} todos={snapshot.surfaces.todos} />
            {approval !== null ? (
              <ApprovalCard
                request={approval}
                expanded={approvalExpanded}
                scrollOffset={approvalScroll}
                width={Math.max(16, columns - PAD.page * 2 - 2 - PAD.inline * 2)}
                animations={animationsActive}
                onAction={handleApprovalAction}
                registerClick={registerClick}
              />
            ) : null}
            {approval === null && question !== null ? (
              <AskCard
                ask={question}
                index={askIndex}
                checked={askChecked}
                highlight={askHighlight}
                text={askText}
                notes={askNotes}
                onChange={setAskNotes}
                activeQuestion={askIndex}
                onActiveQuestionChange={switchAskPage}
                deadlineAt={askDeadlineAt}
                now={askNow}
                confirming={askConfirming}
                answers={askAnswers}
                unanswered={unansweredQuestions(question, askAnswers).length}
                onOptionClick={handleAskOption}
                registerClick={registerClick}
              />
            ) : null}
            {approval === null && question === null && plan !== null ? (
              <PlanReviewCard
                plan={plan}
                expanded={planExpanded}
                feedbacking={planFeedback}
                animations={animationsActive}
                onAction={handlePlanAction}
                registerClick={registerClick}
              />
            ) : null}
            {notice !== null ? (
              <Box borderStyle="single" borderColor={BORDER.frame} paddingX={PAD.inline} marginTop={GAP.tight}>
                <Text {...TEXT.label} color={STATUS_COLOR.waiting}>
                  {notice}
                </Text>
              </Box>
            ) : null}
            {/* 界面插件贡献的块（阶段 6）：与 notice 同一区的动态行，出现才占行，不动固定帧的行数数学。 */}
            {tuiNoticeExtras}
            {searchBarNode}
            <QueueStrip
              queued={snapshot.queued ?? []}
              notices={snapshot.notices ?? []}
              columns={columns}
              onEdit={editQueuedAt}
              onRemove={removeQueuedAt}
              onSteer={steerQueuedAt}
              registerClick={registerClick}
            />
            {activityStatus === null ? null : (
              <ActivityLine
                title={activityTitle}
                details={activityDetails}
                {...(snapshot.status.compactingSince !== undefined
                  ? { startedAt: snapshot.status.compactingSince }
                  : turnStartedAt === null
                    ? {}
                    : { startedAt: turnStartedAt })}
                status={activityStatus}
                backgroundWorks={snapshot.surfaces.backgroundWorks ?? []}
                animations={animationsActive}
                width={chatComposerWidth}
                onInterrupt={() => runtime.interrupt()}
                extras={tuiActivityExtras}
                onFocusBackground={(id) => {
                  const read = (runtime as {
                    readBackground?: (id: string) => Promise<{ text: string; droppedChars?: number }>
                  }).readBackground
                  if (typeof read !== 'function') {
                    setNotice('当前宿主不支持读取后台输出')
                    return
                  }
                  void read
                    .call(runtime, id)
                    .then((view) =>
                      setNotice(
                        `后台 ${id} 输出：${view.text.replace(/\s+/g, ' ').trim().slice(-160) || '(空)'}`,
                      ),
                    )
                    .catch((cause: unknown) => setNotice(cause instanceof Error ? cause.message : String(cause)))
                }}
                registerClick={registerClick}
              />
            )}
            {chatAwayFrom !== null ? (
              <TailIndicator
                hidden={Math.max(0, snapshot.entries.length - chatAwayFrom)}
                unseen={chatUnseen}
                onJump={() => chatRef.current?.toTail()}
                registerClick={registerClick}
              />
            ) : null}
            {renderComposer(
              chatComposerWidth,
              planFeedback
                ? '反馈原话（Enter 退回计划，Esc 取消）'
                : queueEditIndex !== null
                  ? '编辑排队消息（Enter 保存，Esc 取消）'
                  : undefined,
            )}
          </Box>
        </>
      )}
      {home ? null : (
        <Box flexShrink={0}>
          <StatusBar
            status={snapshot.status}
            surfaces={snapshot.surfaces}
            subagents={snapshot.subagents ?? []}
            queued={(snapshot.queued ?? []).length + (snapshot.notices ?? []).length}
            config={statusBarPrefs}
            layout={statusBarLayout}
            extras={tuiStatusBarExtras}
            onOpenAgent={handleOpenAgent}
            registerClick={registerClick}
          />
        </Box>
      )}
    </Box>
  )
}
