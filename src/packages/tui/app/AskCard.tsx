/**
 * 提问卡：ask_user 挂起时的模态作答卡（键盘与鼠标路由在 App 顶层，本组件纯展示）。
 *
 * 一批题目逐题作答、按题序提交（ask 服务按 answerQuestion 次序收答案）：
 * 单选 ↑↓ 高亮 + 空格即作答并推进；多选空格勾选、Enter（空输入）提交勾选项；
 * 自由文本直接打字（卡片底部输入行），Enter 提交；Esc 跳过本题。多题时顶部显示
 * Tab 分页条（可选受控 activeQuestion / onActiveQuestionChange，单题不显示）。
 * 每题可带 notes（笔记/自由补充文本，可选受控 notes + onChange）；存在未答题时
 * 提交需要二次确认（可选 confirming 展示提示）；可选 deadlineAt/now 显示自动解决
 * 倒计时（过期文案）。设计上刻意不用数字键选项——数字要留给自由文本。鼠标点选项行
 * 与空格等价（单选即答、多选勾选）、点 Tab 切题；问题与选项行一律单行截断——行号是
 * 点击命中的几何。
 *
 * 同时导出纯 reducer（askInitialState / askReduce）与判据（unansweredQuestions /
 * canSubmit / askCountdown），方便测试与 App 接线。
 *
 * @module dsc-tui/app/AskCard
 */
import { useRef } from 'react'
import { Box, Text } from 'ink'
import type { DOMElement } from 'ink'
import type { JSX } from 'react'
import type { AskQuestionItem, AskUserView } from '@pneuma/runtime/contract.js'
import { ACCENT, BORDER, GAP, MARK, PAD, STATUS_COLOR, TEXT } from './theme.js'
import { absoluteLeft, measuredSpan, useClickRegion, type RegisterClick } from './click.js'
import { displayWidth } from './display-width.js'

/** 跳过一题时替用户写的实话（与桌面端 TaskDock、ask.ts 中断口径一致）。 */
export const SKIPPED_ANSWER = '（用户跳过了这一题）'

/** 每题笔记：题号（0 基）→ 文本。 */
export type AskNotes = Readonly<Record<number, string>>

/** 取某题笔记（缺省空串）。 */
export function askNoteOf(notes: AskNotes | undefined, index: number): string {
  return notes?.[index] ?? ''
}

/** 生成更新某题笔记后的新 AskNotes（不原地改）。 */
export function withAskNote(notes: AskNotes | undefined, index: number, value: string): AskNotes {
  return { ...(notes ?? {}), [index]: value }
}

/** 题目清单：优先 questions（多题批），否则退回单题字段（与契约同源）。 */
export function askQuestions(ask: AskUserView): AskQuestionItem[] {
  return ask.questions !== undefined && ask.questions.length > 0 ? ask.questions : [ask]
}

/** 单题答案可能来自数组/对象/字符串/跳过标记，宽松归一（宿主与组件传法都认）。 */
export type AskAnswerValue =
  | string
  | number
  | readonly (string | number)[]
  | {
      text?: string
      answer?: string
      note?: string
      skipped?: boolean
      selected?: readonly (string | number)[]
      checked?: readonly (string | number)[]
      picked?: readonly (string | number)[]
    }
  | null
  | undefined

/** 一批答案：按题序的数组，或题号 → 答案的对象。 */
export type AskAnswers = readonly AskAnswerValue[] | Readonly<Record<number, AskAnswerValue>>

/** 该答案值算不算「已作答」（空串/纯空白/缺省不算；显式跳过算已处理）。 */
function hasAskAnswer(value: unknown): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (record['skipped'] === true) return true
    for (const key of ['text', 'answer', 'note']) {
      const text = record[key]
      if (typeof text === 'string' && text.trim() !== '') return true
    }
    for (const key of ['selected', 'checked', 'picked']) {
      const list = record[key]
      if (Array.isArray(list) && list.length > 0) return true
    }
  }
  return false
}

/** 从答案集合里读第 index 题。 */
function answerAt(answers: AskAnswers | undefined, index: number): AskAnswerValue {
  if (answers === undefined || answers === null) return undefined
  if (Array.isArray(answers)) return (answers as readonly AskAnswerValue[])[index]
  return (answers as Readonly<Record<number, AskAnswerValue>>)[index]
}

/** 列出未作答题目的下标（0 基；按题序）。 */
export function unansweredQuestions(ask: AskUserView, answers?: AskAnswers): number[] {
  const questions = askQuestions(ask)
  const missing: number[] = []
  for (let index = 0; index < questions.length; index += 1) {
    if (!hasAskAnswer(answerAt(answers, index))) missing.push(index)
  }
  return missing
}

/**
 * 是否允许提交：没有未答题直接允许；存在未答题时只有进入二次确认态（confirmed=true）
 * 才允许。组件与 reducer 共用同一把尺子。
 */
export function canSubmit(ask: AskUserView, answers?: AskAnswers, confirmed = false): boolean {
  return unansweredQuestions(ask, answers).length === 0 || confirmed
}

/** 自动解决倒计时（纯函数；剩余秒数向上取整，过期返回 expired=true）。 */
export interface AskCountdown {
  remainingSeconds: number
  expired: boolean
  text: string
}

export function askCountdown(deadlineAt: number, now: number = Date.now()): AskCountdown {
  const remainingMs = deadlineAt - now
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return { remainingSeconds: 0, expired: true, text: '自动解决倒计时已过期' }
  }
  const remainingSeconds = Math.max(1, Math.ceil(remainingMs / 1000))
  return { remainingSeconds, expired: false, text: `剩余 ${remainingSeconds} 秒后自动解决` }
}

/** 提问卡作答状态（纯 reducer 用；App 可整块接管 notes / 分页 / 确认 / 提交）。 */
export interface AskState {
  /** 当前题下标（0 基）。 */
  index: number
  /** 本批题目总数。 */
  questionCount: number
  /** 每题笔记。 */
  notes: AskNotes
  /** 每题已定答案文本（含跳过）。 */
  answers: Record<number, string>
  /** 是否处于「有未答题仍要提交」的二次确认态。 */
  confirming: boolean
  /** 是否已提交。 */
  submitted: boolean
  /** 提交结果（按题序）；未提交为 null。 */
  result: string[] | null
}

/** reducer 动作：覆盖 Tab 翻页、笔记、答案、跳过、二次确认、提交。 */
export type AskAction =
  | { type: 'tab'; index?: number; delta?: number }
  | { type: 'note'; index?: number; value: string }
  | { type: 'answer'; index?: number; value: string; note?: string }
  | { type: 'skip'; index?: number }
  | { type: 'submit' }
  | { type: 'confirm' }
  | { type: 'cancel-confirm' }

function clampIndex(value: number, total: number): number {
  if (total <= 0) return 0
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(total - 1, Math.floor(value)))
}

function stateAnswer(state: AskState, index: number): string {
  return state.answers[index] ?? ''
}

/** 提交结果里的一题：答案与笔记合流；空白题用显式跳过文案兜底。 */
function composeAskResult(state: AskState): string[] {
  const out: string[] = []
  for (let index = 0; index < state.questionCount; index += 1) {
    const answer = stateAnswer(state, index).trim()
    const note = askNoteOf(state.notes, index).trim()
    if (answer === '') out.push(note === '' ? SKIPPED_ANSWER : note)
    else out.push(note === '' ? answer : `${answer}（备注：${note}）`)
  }
  return out
}

/** 初始状态：第 0 题、无笔记/答案、未确认、未提交。 */
export function askInitialState(
  ask: AskUserView,
  initial?: Partial<Pick<AskState, 'index' | 'notes' | 'answers'>>,
): AskState {
  const count = askQuestions(ask).length
  return {
    index: clampIndex(initial?.index ?? 0, count),
    questionCount: count,
    notes: initial?.notes ?? {},
    answers: initial?.answers ?? {},
    confirming: false,
    submitted: false,
    result: null,
  }
}

/**
 * 纯 reducer：notes / Tab / 确认 / 提交 / 跳过都走这一条。
 * - submit 时有未答题且尚未 confirming → confirming=true（不提交）；
 *   再 submit 或 confirm → 提交，未答题用 SKIPPED_ANSWER 兜底；
 * - 编辑笔记/答案/切题/取消确认都会退出 confirming 态；
 * - skip 把当前题记成 SKIPPED_ANSWER 并推进到下一题（已在最后一题则停留）。
 */
export function askReduce(state: AskState, action: AskAction): AskState {
  switch (action.type) {
    case 'tab': {
      const next =
        action.index !== undefined ? action.index : state.index + (action.delta ?? 1)
      return { ...state, index: clampIndex(next, state.questionCount), confirming: false }
    }
    case 'note': {
      const index = clampIndex(action.index ?? state.index, state.questionCount)
      return {
        ...state,
        notes: withAskNote(state.notes, index, action.value),
        confirming: false,
      }
    }
    case 'answer': {
      const index = clampIndex(action.index ?? state.index, state.questionCount)
      const notes =
        action.note === undefined ? state.notes : withAskNote(state.notes, index, action.note)
      return {
        ...state,
        answers: { ...state.answers, [index]: action.value },
        notes,
        confirming: false,
      }
    }
    case 'skip': {
      const index = clampIndex(action.index ?? state.index, state.questionCount)
      return {
        ...state,
        index: clampIndex(index + 1, state.questionCount),
        answers: { ...state.answers, [index]: SKIPPED_ANSWER },
        confirming: false,
      }
    }
    case 'submit': {
      const missing = Array.from({ length: state.questionCount }, (_, index) => index).filter(
        (index) =>
          !hasAskAnswer(stateAnswer(state, index)) && askNoteOf(state.notes, index).trim() === '',
      )
      if (missing.length > 0 && !state.confirming) {
        return { ...state, confirming: true }
      }
      return { ...state, confirming: false, submitted: true, result: composeAskResult(state) }
    }
    case 'confirm':
      return { ...state, confirming: false, submitted: true, result: composeAskResult(state) }
    case 'cancel-confirm':
      return { ...state, confirming: false }
  }
}

export interface AskCardProps {
  ask: AskUserView
  /** 当前作答到第几题（0 基）。 */
  index: number
  /** 多选题已勾选的选项下标。 */
  checked: readonly number[]
  /** 当前高亮的选项下标。 */
  highlight: number
  /** 自由文本草稿。 */
  text: string
  /** 鼠标点中当前题的选项行时派发（单选=作答推进，多选=切换勾选）。 */
  onOptionClick?: (option: number) => void
  registerClick?: RegisterClick
  /** 每题笔记（受控）；省略不显示笔记行。 */
  notes?: AskNotes
  /** 笔记变化回调（受控；App 接线用）。 */
  onChange?: (notes: AskNotes) => void
  /** 受控当前题（Tab 分页）；省略跟随 index。 */
  activeQuestion?: number
  /** 点击 Tab 时请求切到某题（受控）。 */
  onActiveQuestionChange?: (index: number) => void
  /** 自动解决截止时刻（毫秒时间戳）；省略不显示倒计时。 */
  deadlineAt?: number
  /** 当前时刻（毫秒时间戳；省略取 Date.now()，便于测试固定倒计时）。 */
  now?: number
  /** 存在未答题按提交时的二次确认态：true 时显示确认提示。 */
  confirming?: boolean
  /** 已知未答题数（省略时按 answers 现算）。 */
  unanswered?: number
  /** 已知答案（用于确认提示计数与 Tab 完成标记）。 */
  answers?: AskAnswers
}

export function AskCard({
  ask,
  index,
  checked,
  highlight,
  text,
  onOptionClick,
  registerClick,
  notes,
  onChange,
  activeQuestion,
  onActiveQuestionChange,
  deadlineAt,
  now,
  confirming = false,
  unanswered,
  answers,
}: AskCardProps): JSX.Element {
  const questions = askQuestions(ask)
  const rootRef = useRef<DOMElement | null>(null)
  const optionRefs = useRef<Array<DOMElement | null>>([])
  const activeIndex = clampIndex(activeQuestion ?? index, questions.length)
  const active = questions[activeIndex]
  const tabBarRows = questions.length > 1 ? 1 : 0
  const note = askNoteOf(notes, activeIndex)
  const showNotes = notes !== undefined || onChange !== undefined
  const countdown = deadlineAt === undefined ? null : askCountdown(deadlineAt, now ?? Date.now())
  const missingCount =
    unanswered !== undefined
      ? unanswered
      : answers !== undefined
        ? unansweredQuestions(ask, answers).length
        : null

  /** 某题是否已完成（有 answers 看答案，否则按旧语义：前面题已答）。 */
  const isDone = (questionIndex: number): boolean =>
    answers !== undefined ? hasAskAnswer(answerAt(answers, questionIndex)) : questionIndex < index

  /** Tab 文案：选中 ▸、已答 ✓、未答缩进；点击列区间按同一份文本算。 */
  const tabTexts = questions.map((item, questionIndex) => {
    const marker =
      questionIndex === activeIndex ? '▸ ' : isDone(questionIndex) ? '✓ ' : '  '
    const head =
      item.header !== undefined && item.header !== '' ? item.header : item.question
    return `${marker}${questionIndex + 1}. ${head}`
  })
  let tabCursor = 0
  const tabHits = tabTexts.map((tabText, questionIndex) => {
    if (questionIndex > 0) tabCursor += displayWidth('  ')
    const from = tabCursor
    tabCursor += displayWidth(tabText)
    return { index: questionIndex, from, to: tabCursor }
  })

  // 行构造：顶边框(1) + 标题(1) + Tab 条(多题 1) + 当前题干(1) → 选项从这里起。
  // 几何点击时现量（避免节流渲染导致的滞后）。
  useClickRegion(
    rootRef,
    registerClick,
    onOptionClick === undefined && onActiveQuestionChange === undefined
      ? undefined
      : (col, row, top, height) => {
          const contentCol = col - ((absoluteLeft(rootRef.current) ?? 0) + 1 + PAD.inline)
          if (onActiveQuestionChange !== undefined && tabBarRows > 0 && row === top + 2) {
            const hit = tabHits.find((span) => contentCol >= span.from && contentCol < span.to)
            if (hit === undefined) return false
            onActiveQuestionChange(hit.index)
            return true
          }
          if (onOptionClick === undefined || active === undefined) return false
          const firstOptionRow = top + 3 + tabBarRows
          const option = row - firstOptionRow
          if (option < 0 || option >= active.options.length) return false
          const optionSpan = measuredSpan(optionRefs.current[option] ?? null)
          if (optionSpan === null || col < optionSpan.left || col >= optionSpan.left + optionSpan.width) {
            return false
          }
          onOptionClick(option)
          return true
        },
  )

  const confirmText =
    missingCount !== null && missingCount > 0
      ? `还有 ${missingCount} 题未作答`
      : '存在未作答题目'

  return (
    <Box
      ref={rootRef}
      borderStyle="double"
      borderColor={BORDER.alert}
      paddingX={PAD.inline}
      flexDirection="column"
      marginTop={GAP.tight}
      gap={GAP.none}
    >
      <Text {...TEXT.label} color={BORDER.alert} wrap="truncate-end">
        ❓ 模型提问（第 {activeIndex + 1}/{questions.length} 题
        {questions.length > 1 ? '，逐题作答统一提交' : ''}）
        {countdown === null ? '' : ` · ${countdown.text}`}
      </Text>
      {tabBarRows > 0 ? (
        <Text {...TEXT.secondary} wrap="truncate-end">
          {tabTexts.map((tabText, questionIndex) => (
            <Text
              key={questionIndex}
              {...(questionIndex === activeIndex
                ? { color: ACCENT, bold: true }
                : { dimColor: true })}
            >
              {questionIndex === 0 ? '' : '  '}
              {tabText}
            </Text>
          ))}
        </Text>
      ) : null}
      {active !== undefined ? (
        <Box flexDirection="column" gap={GAP.none}>
          <Text {...TEXT.body} wrap="truncate-end">
            {isDone(activeIndex) ? '✓ ' : ''}
            {active.header !== undefined && active.header !== '' ? `【${active.header}】` : ''}
            {active.question}
          </Text>
          <Box flexDirection="column" gap={GAP.none}>
            {active.options.map((option, position) => {
              const isHighlight = position === highlight
              const isChecked = checked.includes(position)
              const mark = active.multiSelect ? (isChecked ? '◉' : '○') : isHighlight ? '◉' : '○'
              return (
                <Box
                  key={position}
                  ref={(node) => {
                    optionRefs.current[position] = node
                  }}
                  alignSelf="flex-start"
                  flexShrink={0}
                >
                  <Text
                    color={isHighlight ? ACCENT : undefined}
                    dimColor={!isHighlight}
                    wrap="truncate-end"
                  >
                    {isHighlight ? MARK.selected : MARK.idle}
                    {mark} {option.label}
                    {option.description !== undefined ? (
                      <Text {...TEXT.secondary}> — {option.description}</Text>
                    ) : null}
                  </Text>
                </Box>
              )
            })}
            <Text>
              <Text color={ACCENT}>❯ </Text>
              <Text {...(text === '' ? TEXT.secondary : TEXT.body)}>
                {text === '' ? '（直接打字可自由作答）' : text}
              </Text>
              <Text {...TEXT.secondary}>▏</Text>
            </Text>
            {showNotes ? (
              <Text wrap="truncate-end">
                <Text color={ACCENT}>✎ 笔记：</Text>
                <Text {...(note === '' ? TEXT.secondary : TEXT.body)}>
                  {note === '' ? '（补充笔记，会随本题答案一起提交）' : note}
                </Text>
                <Text {...TEXT.secondary}>▏</Text>
              </Text>
            ) : null}
            <Text {...TEXT.label} color={STATUS_COLOR.waiting} wrap="truncate-end">
              {questions.length > 1 ? 'Tab 切题 · ' : ''}
              {active.multiSelect ? '多选：' : ''}
              ↑↓ 选择 · 空格 {active.multiSelect ? '勾选' : '选定'} · 鼠标点选项同空格 · Enter 提交 · Esc 跳过
            </Text>
            {confirming ? (
              <Text {...TEXT.label} color={STATUS_COLOR.waiting} wrap="truncate-end">
                ⚠ {confirmText}，再按一次 Enter 确认提交（Esc 返回继续作答）
              </Text>
            ) : null}
          </Box>
        </Box>
      ) : null}
    </Box>
  )
}
