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
import { Box, Text, useInput, useStdout } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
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
import { measuredSpan, useClickRegion, type RegisterClick } from './click.js'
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
  /** 回合跑动中：❯ 提示符变暗（dsh 同语义）。 */
  working?: boolean
  /** 界面动效总开关（TUI 设置 → 动效）。 */
  animations?: boolean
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
  working = false,
  animations = true,
  ignition = null,
  registerClick,
  onSubmit,
}: ComposerProps): JSX.Element {
  const [value, setValue] = useState('')
  const { stdout } = useStdout()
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
  const [history, setHistory] = useState<string[]>(() => loadHistory())
  const [historyIndex, setHistoryIndex] = useState(-1)
  const [completionIndex, setCompletionIndex] = useState(0)
  /** @ 提及的工作区文件清单：第一次敲 @ 时拉一次，进程内缓存。 */
  const [mentionFiles, setMentionFiles] = useState<string[]>([])
  const mentionLoaded = useRef(false)
  /** Esc 关闭面板后记住被抑制的输入；内容一变自动恢复。 */
  const [suppressedFor, setSuppressedFor] = useState<string | null>(null)

  /** 光标处的 @ 提及查询（null = 不在 @ 补全态）。 */
  const mention = useMemo(() => mentionQueryAt(value, caret), [value, caret])

  const completions = useMemo<CompletionItem[]>(() => {
    if (value === suppressedFor) return []
    if (mention !== null) {
      return rankMentionCandidates(mentionFiles, mention.token, 8).map((path) => ({
        insert: path,
        label: path,
        description: '文件提及',
      }))
    }
    if (!completionsEnabled) return []
    // 命令候选全量（内置 + 插件 + 技能命令，40+ 条）；面板只画 PANEL_ROWS 行窗口，
    // 选中项越缘窗口跟着滑（settingsWindowStart 焦点跟随语义，与设置页同款）。
    return completionsFor(value, models)
  }, [value, suppressedFor, mention, mentionFiles, completionsEnabled, models])

  const panelOpen = completions.length > 0
  const safeIndex = Math.max(0, Math.min(completionIndex, completions.length - 1))
  /** 面板视口：候选超过 PANEL_ROWS 时只画选中项附近的窗口（纯派生，无新状态）。 */
  const panelStart = settingsWindowStart(safeIndex, PANEL_ROWS, completions.length)
  const panelVisible = completions.slice(panelStart, panelStart + PANEL_ROWS)
  /** 卡片标题的类别：三类候选共用一套行样式，只有标题与右栏内容不同。 */
  const panelKind = mention !== null ? '文件' : value.startsWith('/model ') ? '模型' : '命令'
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
    setValue(preset.text)
    setCaret(preset.text.length)
    setHistoryIndex(-1)
    setSuppressedFor(null)
  }, [preset])

  // IME 光标停靠（0.6.57，ink useCursor）：声明 caret 的逻辑行列，帧尾光标停到
  // 输入框内——Windows Terminal 的拼音预览因此画在输入框里。
  const inputBoxRef = useRef<DOMElement | null>(null)
  const homeRef = useRef<DOMElement | null>(null)
  useClickRegion(
    homeRef,
    onOpenSessions === undefined ? undefined : registerClick,
    onOpenSessions === undefined
      ? undefined
      : (col, row, top, height) => {
          if (row < top || row >= top + height) return false
          onOpenSessions()
          return true
        },
  )
  const caretBefore = value.slice(0, caret).split('\n')
  // 列原点：边框 1 + padding 1 + 「⌸ 」2（可选）+「❯ 」2
  const promptCols = 2 + (onOpenSessions !== undefined ? 2 : 0)
  useParkedCursor(
    inputBoxRef,
    caretBefore.length - 1,
    displayWidth(caretBefore[caretBefore.length - 1] ?? ''),
    !disabled,
    promptCols,
  )

  /** 修改输入并把光标带到位（函数式更新：同批多次按键不丢状态）。 */
  const update = (next: string, nextCaret: number): void => {
    setValue(next)
    setCaret(Math.max(0, Math.min(nextCaret, next.length)))
    setCompletionIndex(0)
  }

  const insert = (text: string): void => {
    update(value.slice(0, caret) + text + value.slice(caret), caret + text.length)
  }

  /** Tab / Enter（面板开时）：把选中候选项填进输入框。 */
  const applyCompletion = (): boolean => {
    const item = completions[safeIndex]
    if (item === undefined) return false
    setHistoryIndex(-1)
    if (mention !== null) {
      const next = insertMention(value, mention, item.insert)
      update(next.text, next.caret)
    } else {
      update(item.insert, item.insert.length)
    }
    return true
  }

  useInput((input, key) => {
    if (disabled) return
    // SGR 鼠标事件（App 顶层已消费，这里兜底吞掉）绝不能当成打字灌进输入框。
    if (/^\[<\d+;\d+;\d+[Mm]$/.test(input)) return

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
      if (key.tab) {
        applyCompletion()
        return
      }
      if (key.escape) {
        setSuppressedFor(value)
        return
      }
      if (key.return) {
        // @ 提及：Enter 采纳候选；命令/模型：Enter 采纳（唯一前缀展开在下面统一做）。
        if (mention !== null) {
          applyCompletion()
          return
        }
      }
    }

    if (key.return && !key.shift && !(key.ctrl && input === 'j')) {
      if (panelOpen && mention !== null) return // 上面已处理
      // 面板打开时 Enter 采用当前选中项（`/mo`+Enter → `/model `），否则按前缀展开。
      const typed = value.trim()
      const chosen = panelOpen ? completions[safeIndex]?.insert : undefined
      const text = expandCommand((chosen ?? typed).trim())
      if (text === '') return
      // 要收输入的命令（`/review`）：回车只补成 `/review ` 并停手，让用户在框里写要求；
      // 再按一次回车才带着写好的要求提交。走 update 是为了顺带把补全面板选中项归零。
      //
      // 这里只认最终那一行（含面板选中项）：`/review` 撞 `/reviewer` 前缀的问题在候选
      // 排序里解决（`commandCompletions` 把精确同名排第一），不在这里按用户原话覆盖，
      // 否则「用 ↑↓ 选了 /reviewer」会被改写成 /review。
      const claim = inputClaimOf(text)
      if (claim !== null) {
        update(claim.insert, claim.insert.length)
        return
      }
      setHistory((previous) => recordHistory(previous, text))
      setHistoryIndex(-1)
      setSuppressedFor(null)
      setValue('')
      setCaret(0)
      onSubmit(text)
      return
    }
    // 换行：Shift+Enter 或 Ctrl+J（ink 把 Shift+Enter 交成 key.return + key.shift）。
    if ((key.return && key.shift) || (key.ctrl && input === 'j')) {
      insert('\n')
      return
    }
    if (key.backspace || key.delete) {
      if (key.delete && caret < value.length && !key.backspace) {
        update(value.slice(0, caret) + value.slice(caret + 1), caret)
        return
      }
      if (caret > 0) update(value.slice(0, caret - 1) + value.slice(caret), caret - 1)
      return
    }
    if (key.leftArrow) {
      setCaret((current) => Math.max(0, current - 1))
      return
    }
    if (key.rightArrow) {
      setCaret((current) => Math.min(value.length, current + 1))
      return
    }
    if (key.home || (key.ctrl && input === 'a')) {
      setCaret(0)
      return
    }
    if (key.end || (key.ctrl && input === 'e')) {
      setCaret(value.length)
      return
    }
    if (key.ctrl && input === 'u') {
      update(value.slice(caret), 0)
      return
    }
    if (key.ctrl && input === 'k') {
      update(value.slice(0, caret), caret)
      return
    }
    if (key.ctrl && input === 'w') {
      // 删光标前的一个词（空白分词，吃掉前导空白）
      const head = value.slice(0, caret)
      const trimmed = head.replace(/\s+$/, '').replace(/\S*$/, '')
      update(trimmed + value.slice(caret), trimmed.length)
      return
    }
    if (key.upArrow && value === '' && history.length > 0) {
      const next = historyIndex < 0 ? 0 : Math.min(historyIndex + 1, history.length - 1)
      setHistoryIndex(next)
      const recalled = history[next] ?? ''
      update(recalled, recalled.length)
      return
    }
    if (key.downArrow && historyIndex >= 0) {
      const next = historyIndex - 1
      setHistoryIndex(next)
      const recalled = next < 0 ? '' : history[next] ?? ''
      update(recalled, recalled.length)
      return
    }
    if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) return
    if (key.tab || key.escape) return
    if (key.ctrl || key.meta) return
    // 粘贴整段（带换行）原样插入（只去 \r）；普通输入照旧。
    const printable = input.includes('\n') ? input.replace(/\r/g, '') : input.replace(/[\r\n]+/g, '')
    if (printable !== '') {
      setHistoryIndex(-1)
      insert(printable)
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
      <Box ref={inputBoxRef} borderStyle="round" borderColor={frameColor} paddingX={PAD.inline}>
        {onOpenSessions !== undefined ? (
          <Box ref={homeRef}>
            <Text {...TEXT.secondary}>⌸ </Text>
          </Box>
        ) : null}
        <Text color={working && !disabled ? BORDER.frame : ACCENT}>
          ❯{' '}
        </Text>
        {value === '' && placeholder !== undefined ? (
          <Text {...TEXT.secondary}>{placeholder}</Text>
        ) : (
          <Text {...TEXT.body}>{value}</Text>
        )}
      </Box>
    </Box>
  )
}
