/**
 * 三张卡的 0.9.x 升级自检：审批卡滚动/高亮/决策字段、提问卡 notes/Tab/确认/
 * 倒计时/reducer、差异块行号/主题色/语法高亮/跨行状态/折行。
 *
 * ## 颜色断言为什么设 FORCE_COLOR
 *
 * chalk 在模块加载时探测一次色彩能力。本文件第一行把 `FORCE_COLOR` 设成 `'3'`，随后
 * 牵 ink 的模块全部动态 import（与 `chat-style.spec.ts` 同款），因此真彩 SGR 一定出现。
 * tui project 是 forks 池、按文件隔离，这个环境变量不会污染别的 spec。
 *
 * @module dsc-tui/app/card-upgrades.spec
 */
process.env.FORCE_COLOR = '3'

import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { describe, expect, test } from 'vitest'
import type {
  ApprovalDiffView,
  ApprovalRequestView,
  AskQuestionItem,
  AskUserView,
  DiffHunkView,
  DiffLineView,
  PlanView,
} from '@pneuma/runtime/contract.js'
import { displayWidth } from './display-width.js'

// 牵 ink 的模块：等 FORCE_COLOR 设好之后再加载（顶层 await 保证顺序）。
const { render } = await import('ink')
const approval = await import('./ApprovalCard.js')
const askCard = await import('./AskCard.js')
const diffBlock = await import('./DiffBlock.js')
const planReview = await import('./PlanReviewCard.js')
const theme = await import('./theme.js')
const click = await import('./click.js')

const sleep = (ms: number): Promise<void> => new Promise((resolveTick) => setTimeout(resolveTick, ms))

/** 剥掉 SGR/光标序列（断言可见文字用）。 */
const stripSgr = (text: string): string => text.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')

/** hex → 真彩 SGR 标记（`38;2;r;g;b` / `48;2;r;g;b`）。 */
function sgrRgb(hex: string, background = false): string {
  const match = /^#([0-9a-f]{6})$/i.exec(hex)
  if (match === null) throw new Error(`不是 6 位 hex：${hex}`)
  const value = Number.parseInt(match[1] ?? '0', 16)
  const red = (value >> 16) & 0xff
  const green = (value >> 8) & 0xff
  const blue = value & 0xff
  return `${background ? '48' : '38'};2;${String(red)};${String(green)};${String(blue)}`
}

/** 渲染一帧：返回原始输出（含 SGR）与剥净后的文字。 */
async function renderFrame(
  element: React.ReactElement,
  columns = 200,
  rows = 60,
): Promise<{ raw: string; plain: string }> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = columns
  stdout.rows = rows
  stdout.isTTY = false
  let raw = ''
  stdout.on('data', (chunk: Buffer) => {
    raw += String(chunk)
  })
  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() - startedAt < 2_000) {
    await sleep(20)
    if (raw.length === previous) stable += 1
    else {
      stable = 0
      previous = raw.length
    }
    if (Date.now() - startedAt >= 120 && stable >= 3) break
  }
  instance.unmount()
  return { raw, plain: stripSgr(raw) }
}

/** 挂载但不卸载：点击命中测试需要在布局完成后拿 yoga 几何。 */
async function mountLive(
  element: React.ReactElement,
  columns = 200,
  rows = 60,
): Promise<{ unmount: () => void }> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = columns
  stdout.rows = rows
  stdout.isTTY = false
  let raw = ''
  stdout.on('data', (chunk: Buffer) => {
    raw += String(chunk)
  })
  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() - startedAt < 2_000) {
    await sleep(20)
    if (raw.length === previous) stable += 1
    else {
      stable = 0
      previous = raw.length
    }
    if (Date.now() - startedAt >= 120 && stable >= 3) break
  }
  return { unmount: () => instance.unmount() }
}

function regionBox(entry: import('./click.js').ClickEntry): {
  top: number
  height: number
  span: { left: number; width: number }
} {
  const top = click.absoluteTop(entry.node.current)
  const height = click.measuredHeight(entry.node.current)
  const span = click.measuredSpan(entry.node.current)
  if (top === null || height === null || span === null) throw new Error('点击区几何量不出来')
  return { top, height, span }
}

// ── 夹具 ──────────────────────────────────────────────────────────────────────

function approvalRequest(overrides: Partial<ApprovalRequestView> = {}): ApprovalRequestView {
  return {
    id: 'a1',
    toolName: 'bash',
    argsSummary: 'echo "hi"',
    meaning: '打印问候',
    reason: '检测到需要人工确认的命令',
    risk: 'low',
    suggestedRule: null,
    hardline: false,
    scopes: ['once', 'session', 'always'],
    policy: 'full-access',
    reviewer: 'user',
    mode: 'build',
    ...overrides,
  }
}

const diffLine = (
  kind: DiffLineView['kind'],
  text: string,
  oldLine: number | null = 1,
  newLine: number | null = 1,
): DiffLineView => ({
  kind,
  text,
  oldLine: kind === 'add' ? null : oldLine,
  newLine: kind === 'remove' ? null : newLine,
})

const hunk = (
  lines: DiffLineView[],
  oldStart = 1,
  newStart = oldStart,
): DiffHunkView => ({
  oldStart,
  oldCount: lines.length,
  newStart,
  newCount: lines.length,
  lines,
})

function diffOf(hunks: DiffHunkView[], overrides: Partial<ApprovalDiffView> = {}): ApprovalDiffView {
  return {
    path: '/w/demo.ts',
    added: 2,
    removed: 1,
    status: 'modified',
    hunks,
    ...overrides,
  }
}

function askQuestion(overrides: Partial<AskQuestionItem> = {}): AskQuestionItem {
  return {
    question: '选哪个方案？',
    header: '方案',
    options: [{ label: '方案甲' }, { label: '方案乙' }],
    multiSelect: false,
    allowFreeText: true,
    ...overrides,
  }
}

function askView(questions: AskQuestionItem[]): AskUserView {
  const first = questions[0]
  return {
    id: 'q1',
    question: first?.question ?? '题目',
    ...(first?.header === undefined ? {} : { header: first.header }),
    options: first?.options ?? [],
    multiSelect: first?.multiSelect ?? false,
    allowFreeText: first?.allowFreeText ?? true,
    questions,
  }
}

// ── 审批卡 ────────────────────────────────────────────────────────────────────

describe('审批卡：页脚语义、滚动窗口、语法高亮与决策展示', () => {
  test('approvalFooterButtons 保持 y/a/p/n/v 与 hardline / scopes 语义', () => {
    const diff = diffOf([hunk([diffLine('add', 'x')])])
    expect(
      approval.approvalFooterButtons(approvalRequest({ scopes: ['session', 'always'], diff })),
    ).toEqual(['allow-once', 'allow-session', 'allow-always', 'reject', 'toggle-diff'])
    expect(
      approval.approvalFooterButtons(approvalRequest({ scopes: [], diff })),
    ).toEqual(['allow-once', 'reject', 'toggle-diff'])
    expect(
      approval.approvalFooterButtons(
        approvalRequest({ hardline: true, scopes: ['session', 'always'], diff }),
      ),
    ).toEqual(['reject'])
  })

  test('长命令完整折行、不截断 200 字；ANSI 净化宽度安全；滚动窗口夹紧', () => {
    const longCommand = 'abcdefghij'.repeat(40)
    const req = approvalRequest({ toolName: 'bash', argsSummary: longCommand })
    expect(approval.approvalContentHeight(req, 40)).toBeGreaterThan(1)
    const lines = approval.approvalContentLines(req, 40)
    expect(lines.length).toBe(approval.approvalContentHeight(req, 40))
    expect(lines.map((line) => line.text).join('')).toBe(longCommand)
    const colors = new Set(
      lines.flatMap((line) => line.spans.map((span) => span.color)).filter((color) => color !== undefined),
    )
    expect(colors.size).toBeGreaterThan(0)

    // 内容里的 ANSI 必须剥掉，不能把宽度算歪或把转义序列画回终端。
    const ansiReq = approvalRequest({
      toolName: 'bash',
      argsSummary: '\u001b[31mecho\u001b[0m "hi"',
    })
    expect(approval.stripAnsi('a\u001b[31mb\u001b[0m')).toBe('ab')
    expect(approval.approvalContentLines(ansiReq, 80).map((line) => line.text).join('')).toBe(
      'echo "hi"',
    )

    const longReq = approvalRequest({
      argsSummary: Array.from({ length: 20 }, (_, index) => `echo "line-${String(index)}"`).join('\n'),
    })
    const first = approval.approvalContentWindow(longReq, 80, 0, 6)
    expect(first.total).toBe(20)
    expect(first.lines).toHaveLength(6)
    expect(first.hiddenBefore).toBe(0)
    expect(first.hiddenAfter).toBe(14)
    const shifted = approval.approvalContentWindow(longReq, 80, 3, 6)
    expect(shifted.offset).toBe(3)
    expect(shifted.hiddenBefore).toBe(3)
    expect(shifted.lines[0]?.text).toContain('line-3')
    const clamped = approval.approvalContentWindow(longReq, 80, 999, 6)
    expect(clamped.offset).toBe(14)
    expect(clamped.hiddenAfter).toBe(0)
  })

  test('语言识别：bash 工具 / JSON 参数 / 路径扩展名', () => {
    expect(
      approval.approvalLanguage(approvalRequest({ toolName: 'bash', argsSummary: 'ls -la' })),
    ).toBe('bash')
    const json = approvalRequest({ toolName: 'write_file', argsSummary: '{"a": 1, "ok": true}' })
    expect(approval.approvalLanguage(json)).toBe('json')
    const jsonLines = approval.approvalContentLines(json, 80)
    const jsonColors = new Set(
      jsonLines.flatMap((line) => line.spans.map((span) => span.color)).filter(Boolean),
    )
    expect(jsonColors.size).toBeGreaterThan(0)
  })

  test('渲染：滚动上下提示、决策字段完整展示、y/a/p/n 按钮与真彩高亮', async () => {
    const longJustification = `reason-${'x'.repeat(180)}`
    const req = approvalRequest({
      toolName: 'bash',
      argsSummary: Array.from({ length: 16 }, (_, index) => `echo "line-${String(index)}"`).join('\n'),
      meaning: '含义完整展示',
      reason: '非通用理由完整展示',
      risk: 'high',
      policy: 'auto-edit',
      reviewer: 'auto-review',
      mode: 'plan',
      scopes: ['once', 'session', 'always'],
      escalation: {
        permission: 'danger-full-access',
        scope: 'session',
        justification: longJustification,
        effect: '越过工作区沙箱写文件',
      },
    })
    const { raw, plain } = await renderFrame(
      createElement(approval.ApprovalCard, { request: req, expanded: false, scrollOffset: 2 }),
      400,
    )
    expect(plain).toContain('↑ 还有 2 行')
    expect(plain).toContain('↓ 还有 6 行')
    expect(plain).toContain('含义完整展示')
    expect(plain).toContain('为何要问：非通用理由完整展示')
    expect(plain).toContain('（高风险）')
    expect(plain).toContain('权限 工作区自动 · 审阅 AI 复核 · 模式 plan')
    expect(plain).toContain('模型请求放宽沙箱（danger-full-access）：越过工作区沙箱写文件')
    expect(plain).toContain(longJustification)
    expect(plain).toContain('[y/1] 允许一次')
    expect(plain).toContain('[a/2] 本会话允许')
    expect(plain).toContain('[p/3] 永久允许')
    expect(plain).toContain('[n/4] 拒绝')

    const tokenColor = approval
      .approvalContentLines(req, 392)
      .flatMap((line) => line.spans.map((span) => span.color))
      .find((color) => color !== undefined)
    expect(tokenColor).toBeDefined()
    expect(raw).toContain(sgrRgb(tokenColor ?? '#ffffff'))
  })

  test('渲染：低风险也展示、通用理由不丢、diff 带 [v]、硬地板只留拒绝', async () => {
    const diff = diffOf([hunk([diffLine('add', 'const x = 1')])])
    const low = approvalRequest({
      risk: 'low',
      reason: '需要授权',
      argsSummary: 'echo "skip"',
      diff,
    })
    const lowFrame = await renderFrame(
      createElement(approval.ApprovalCard, { request: low, expanded: false }),
      200,
    )
    expect(lowFrame.plain).toContain('风险档：低风险')
    expect(lowFrame.plain).toContain('为何要问：需要授权')
    expect(lowFrame.plain).toContain('[v] 展开/收起差异')
    expect(lowFrame.plain).toContain('将做的改动：/w/demo.ts')

    const hardline = approvalRequest({
      risk: 'critical',
      hardline: true,
      scopes: ['once', 'session', 'always'],
      diff,
    })
    const hardFrame = await renderFrame(
      createElement(approval.ApprovalCard, { request: hardline, expanded: false }),
      200,
    )
    expect(hardFrame.plain).toContain('（极高风险）')
    expect(hardFrame.plain).toContain('[n/4] 拒绝（命中硬地板，不可放行）')
    expect(hardFrame.plain).not.toContain('[y/1] 允许一次')
  })

  test('渲染：兜底风险显示待确认，电脑操作显示中文名且摘要与含义相同不重复', async () => {
    const req = approvalRequest({
      toolName: 'computer',
      argsSummary: '按键 enter',
      meaning: '按键 enter',
      risk: 'medium',
      riskEstimated: true,
    })
    const { plain } = await renderFrame(
      createElement(approval.ApprovalCard, { request: req, expanded: false }),
      200,
    )
    expect(plain).toContain('操作电脑')
    expect(plain).not.toContain('computer')
    expect(plain).toContain('（风险待确认）')
    expect(plain).not.toContain('中风险')
    expect(plain.match(/按键 enter/g)?.length).toBe(1)
  })

  test('渲染：工具名是原型成员名时不会把函数当标签显示', async () => {
    const req = approvalRequest({
      toolName: 'constructor',
      argsSummary: '{}',
      risk: 'low',
    })
    const { plain } = await renderFrame(
      createElement(approval.ApprovalCard, { request: req, expanded: false }),
      200,
    )
    expect(plain).toContain('constructor')
    expect(plain).not.toContain('native code')
  })
})

// ── 提问卡 ────────────────────────────────────────────────────────────────────

describe('提问卡：notes / Tab / 未答确认 / 倒计时 / reducer', () => {
  const two = (): AskUserView =>
    askView([
      askQuestion({ question: '第一题？', header: '题一' }),
      askQuestion({
        question: '第二题？',
        header: '题二',
        options: [{ label: '甲' }, { label: '乙' }],
      }),
    ])

  test('unansweredQuestions / canSubmit 同口径判未答与二次确认', () => {
    const ask = two()
    expect(askCard.unansweredQuestions(ask, undefined)).toEqual([0, 1])
    expect(askCard.unansweredQuestions(ask, ['甲'])).toEqual([1])
    expect(askCard.unansweredQuestions(ask, ['甲', '  '])).toEqual([1])
    expect(askCard.unansweredQuestions(ask, ['甲', '乙'])).toEqual([])
    expect(askCard.unansweredQuestions(ask, ['甲', askCard.SKIPPED_ANSWER])).toEqual([])
    expect(askCard.unansweredQuestions(ask, { 0: '甲' })).toEqual([1])
    expect(askCard.unansweredQuestions(ask, [undefined, { skipped: true }])).toEqual([0])
    expect(askCard.canSubmit(ask, ['甲'])).toBe(false)
    expect(askCard.canSubmit(ask, ['甲', '乙'])).toBe(true)
    expect(askCard.canSubmit(ask, ['甲'], true)).toBe(true)
  })

  test('askReduce 覆盖 notes、Tab、确认、提交、跳过', () => {
    const ask = two()
    let state = askCard.askInitialState(ask)
    expect(state.index).toBe(0)
    expect(state.confirming).toBe(false)
    expect(state.submitted).toBe(false)

    state = askCard.askReduce(state, { type: 'tab', delta: 1 })
    expect(state.index).toBe(1)
    state = askCard.askReduce(state, { type: 'tab', index: 0 })
    expect(state.index).toBe(0)

    state = askCard.askReduce(state, { type: 'note', value: '第一题笔记' })
    expect(askCard.askNoteOf(state.notes, 0)).toBe('第一题笔记')
    state = askCard.askReduce(state, { type: 'answer', value: '甲' })
    expect(state.answers[0]).toBe('甲')

    // 只答一题就提交：先进入确认态，再提交一次才真的过。
    state = askCard.askReduce(state, { type: 'submit' })
    expect(state.confirming).toBe(true)
    expect(state.submitted).toBe(false)
    state = askCard.askReduce(state, { type: 'submit' })
    expect(state.confirming).toBe(false)
    expect(state.submitted).toBe(true)
    expect(state.result?.[0]).toContain('甲')
    expect(state.result?.[0]).toContain('第一题笔记')
    expect(state.result?.[1]).toBe(askCard.SKIPPED_ANSWER)

    // 全答完直接提交；skip 记跳过并推进到下一题。
    let all = askCard.askInitialState(ask)
    all = askCard.askReduce(all, { type: 'answer', value: '甲' })
    all = askCard.askReduce(all, { type: 'skip' })
    expect(all.index).toBe(1)
    expect(all.answers[0]).toBe(askCard.SKIPPED_ANSWER)
    all = askCard.askReduce(all, { type: 'answer', value: '乙' })
    all = askCard.askReduce(all, { type: 'submit' })
    expect(all.confirming).toBe(false)
    expect(all.submitted).toBe(true)
    expect(all.result).toEqual([askCard.SKIPPED_ANSWER, '乙'])

    // 只写了笔记也算有内容：两题都有笔记时无需二次确认，笔记进结果。
    let noted = askCard.askInitialState(ask)
    noted = askCard.askReduce(noted, { type: 'note', index: 0, value: '笔记一' })
    noted = askCard.askReduce(noted, { type: 'note', index: 1, value: '笔记二' })
    noted = askCard.askReduce(noted, { type: 'submit' })
    expect(noted.confirming).toBe(false)
    expect(noted.submitted).toBe(true)
    expect(noted.result).toEqual(['笔记一', '笔记二'])
  })

  test('askCountdown：剩余秒与过期文案', () => {
    expect(askCard.askCountdown(10_000, 5_000)).toMatchObject({
      remainingSeconds: 5,
      expired: false,
    })
    expect(askCard.askCountdown(10_000, 5_000).text).toContain('剩余 5 秒')
    expect(askCard.askCountdown(10_000, 10_000).expired).toBe(true)
    expect(askCard.askCountdown(10_000, 10_000).text).toContain('已过期')
  })

  test('渲染：多题 Tab 分页、notes、倒计时、未答确认提示；单题不显示 Tab', async () => {
    const ask = two()
    const frame = await renderFrame(
      createElement(askCard.AskCard, {
        ask,
        index: 1,
        checked: [],
        highlight: 0,
        text: '',
        activeQuestion: 1,
        onActiveQuestionChange: () => undefined,
        notes: { 1: '第二题笔记' },
        onChange: () => undefined,
        deadlineAt: 10_000,
        now: 5_000,
        confirming: true,
        answers: ['甲', ''],
      }),
      200,
    )
    expect(frame.plain).toContain('✓ 1. 题一')
    expect(frame.plain).toContain('▸ 2. 题二')
    expect(frame.plain).toContain('第二题？')
    expect(frame.plain).toContain('第二题笔记')
    expect(frame.plain).toContain('剩余 5 秒后自动解决')
    expect(frame.plain).toContain('还有 1 题未作答')
    expect(frame.plain).toContain('确认提交')
    expect(frame.plain).toContain('Tab 切题')

    const single = askView([askQuestion({ question: '只有一题', header: '单题' })])
    const singleFrame = await renderFrame(
      createElement(askCard.AskCard, {
        ask: single,
        index: 0,
        checked: [],
        highlight: 0,
        text: '',
        deadlineAt: 5_000,
        now: 10_000,
      }),
      200,
    )
    expect(singleFrame.plain).toContain('只有一题')
    expect(singleFrame.plain).toContain('已过期')
    expect(singleFrame.plain).not.toContain('Tab 切题')
    expect(singleFrame.plain).not.toContain('▸ 1.')
  })

  test('点击命中：选项行内触发，同列右侧空白不触发', async () => {
    const clicked: number[] = []
    const regions: import('./click.js').ClickEntry[] = []
    const registerClick: import('./click.js').RegisterClick = (entry) => {
      regions.push(entry)
      return () => {
        const at = regions.indexOf(entry)
        if (at >= 0) regions.splice(at, 1)
      }
    }
    const ask = askView([
      askQuestion({
        options: [{ label: '方案甲', description: '说明' }, { label: '方案乙' }],
      }),
    ])
    const harness = await mountLive(
      createElement(askCard.AskCard, {
        ask,
        index: 0,
        checked: [],
        highlight: 0,
        text: '',
        onOptionClick: (option: number) => clicked.push(option),
        registerClick,
      }),
    )
    try {
      expect(regions).toHaveLength(1)
      const root = regionBox(regions[0]!)
      // 顶边框(1) + 标题(1) + 题干(1) → 第一项选项行
      const optionRow = root.top + 3
      const contentLeft = root.span.left + 2 // 左边框 1 + paddingX 1
      expect(regions[0]!.hit(contentLeft + 1, optionRow, root.top, root.height)).toBe(true)
      expect(clicked).toEqual([0])
      // 同一行、卡片右侧空白列（不在选项文本宽度内）不触发
      const blankCol = root.span.left + root.span.width - 4
      expect(regions[0]!.hit(blankCol, optionRow, root.top, root.height)).toBe(false)
      expect(clicked).toEqual([0])
      // 第二项行内点击 → 下标 1
      expect(regions[0]!.hit(contentLeft + 1, optionRow + 1, root.top, root.height)).toBe(true)
      expect(clicked).toEqual([0, 1])
    } finally {
      harness.unmount()
    }
  })
})

// ── 计划评审卡点击命中 ────────────────────────────────────────────────────────

describe('计划评审卡：反馈态命中行与折叠标记行', () => {
  const foldedPlan = (): PlanView => ({
    file: 'plans/refactor.md',
    title: '重构方案',
    text: Array.from({ length: 20 }, (_, index) => `- 第${String(index)}行`).join('\n'),
    decision: 'pending',
  })

  test('反馈态：点反馈文本不误触发 toggle，点其上方折叠标记行才 toggle', async () => {
    const actions: Array<string> = []
    const regions: import('./click.js').ClickEntry[] = []
    const registerClick: import('./click.js').RegisterClick = (entry) => {
      regions.push(entry)
      return () => {
        const at = regions.indexOf(entry)
        if (at >= 0) regions.splice(at, 1)
      }
    }
    const harness = await mountLive(
      createElement(planReview.PlanReviewCard, {
        plan: foldedPlan(),
        expanded: false,
        feedbacking: true,
        width: 100,
        onAction: (action: string) => actions.push(action),
        registerClick,
      }),
    )
    try {
      expect(regions).toHaveLength(1)
      const box = regionBox(regions[0]!)
      const contentLeft = box.span.left + 2
      const feedbackRow = box.top + box.height - 2
      expect(regions[0]!.hit(contentLeft + 1, feedbackRow, box.top, box.height)).toBe(false)
      expect(actions).toEqual([])
      const markerRow = box.top + box.height - 3
      expect(regions[0]!.hit(contentLeft + 1, markerRow, box.top, box.height)).toBe(true)
      expect(actions).toEqual(['toggle'])
    } finally {
      harness.unmount()
    }
  })

  test('非反馈态：折叠标记行在页脚上一行，页脚按钮仍可点', async () => {
    const actions: Array<string> = []
    const regions: import('./click.js').ClickEntry[] = []
    const registerClick: import('./click.js').RegisterClick = (entry) => {
      regions.push(entry)
      return () => {
        const at = regions.indexOf(entry)
        if (at >= 0) regions.splice(at, 1)
      }
    }
    const harness = await mountLive(
      createElement(planReview.PlanReviewCard, {
        plan: foldedPlan(),
        expanded: false,
        feedbacking: false,
        width: 100,
        onAction: (action: string) => actions.push(action),
        registerClick,
      }),
    )
    try {
      expect(regions).toHaveLength(1)
      const box = regionBox(regions[0]!)
      const contentLeft = box.span.left + 2
      const footerRow = box.top + box.height - 2
      expect(regions[0]!.hit(contentLeft + 1, footerRow, box.top, box.height)).toBe(true)
      expect(actions).toEqual(['approve'])
      const markerRow = box.top + box.height - 3
      expect(regions[0]!.hit(contentLeft + 1, markerRow, box.top, box.height)).toBe(true)
      expect(actions).toEqual(['approve', 'toggle'])
    } finally {
      harness.unmount()
    }
  })
})

// ── 差异块 ────────────────────────────────────────────────────────────────────

describe('差异块：diffLines 行号/主题色/高亮/折叠/折行与组件渲染', () => {
  test('diffLines：hunk 色、gutter/+−/行号、TAB 展开、语法高亮、缺号递增', () => {
    const diff = diffOf([
      hunk(
        [
          diffLine('context', 'const a = 1', 10, 10),
          diffLine('remove', '\tconst b = 2', 11, 11),
          diffLine('add', '\tconst c = 3', 12, 12),
          diffLine('context', 'return a', 13, 13),
        ],
        10,
        10,
      ),
    ])
    const lines = diffBlock.diffLines(diff, { expanded: true, width: 120, language: 'typescript' })
    const header = lines.find((line) => line.kind === 'hunk')
    expect(header?.text).toBe('@@ -10,4 +10,4 @@')
    expect(header?.spans[0]?.color).toBe(theme.PALETTE.accent)

    const add = lines.find((line) => line.kind === 'add')
    if (add === undefined) throw new Error('缺 add 行')
    expect(add.text.startsWith('  12 + ')).toBe(true)
    expect(add.text).toContain('    const c = 3')
    expect(add.text).not.toContain('\t')
    expect(add.oldLine).toBeNull()
    expect(add.newLine).toBe(12)
    const addColors = new Set(add.body.map((span) => span.color).filter((color) => color !== undefined))
    expect(addColors.size).toBeGreaterThanOrEqual(2)

    const remove = lines.find((line) => line.kind === 'remove')
    expect(remove?.text.startsWith('  11 − ')).toBe(true)
    expect(remove?.text).not.toContain('\t')
    expect(remove?.oldLine).toBe(11)
    expect(remove?.newLine).toBeNull()

    const context = lines.find((line) => line.kind === 'context')
    expect(context?.text.startsWith('  10   const a = 1')).toBe(true)
    expect(context?.oldLine).toBe(10)
    expect(context?.newLine).toBe(10)

    // 宿主没给行号时按 hunk 起点递增推算。
    const fallback = diffOf([
      hunk(
        [
          { kind: 'context', text: 'a', oldLine: null, newLine: null },
          { kind: 'remove', text: 'b', oldLine: null, newLine: null },
          { kind: 'add', text: 'c', oldLine: null, newLine: null },
          { kind: 'context', text: 'd', oldLine: null, newLine: null },
        ],
        5,
        7,
      ),
    ])
    const fallbackLines = diffBlock.diffLines(fallback, {
      expanded: true,
      width: 120,
      language: null,
    })
    const fallbackContent = fallbackLines.filter(
      (line) => line.kind === 'context' || line.kind === 'add' || line.kind === 'remove',
    )
    expect(fallbackContent.map((line) => line.text.slice(0, 5))).toEqual([
      '   5 ',
      '   6 ',
      '   8 ',
      '   7 ',
    ])
    expect(fallbackContent.map((line) => line.oldLine)).toEqual([5, 6, null, 7])
    expect(fallbackContent.map((line) => line.newLine)).toEqual([7, null, 8, 9])
  })

  test('diffLines：折叠跨 hunk 共享额度、truncated 提示、折行保样式', () => {
    const twenty = Array.from({ length: 20 }, (_, index) =>
      diffLine('add', `L${String(index)}`, 1, index + 1),
    )
    const folded = diffBlock.diffLines(diffOf([hunk(twenty)]), { expanded: false })
    expect(folded.filter((line) => line.kind === 'add')).toHaveLength(14)
    expect(folded.at(-1)?.kind).toBe('notice')
    expect(folded.at(-1)?.text).toBe('… 还有 6 行，v 展开/收起')

    const expanded = diffBlock.diffLines(diffOf([hunk(twenty)]), { expanded: true })
    expect(expanded.filter((line) => line.kind === 'add')).toHaveLength(20)
    expect(expanded.some((line) => line.kind === 'notice')).toBe(false)

    const thirteen = Array.from({ length: 13 }, (_, index) =>
      diffLine('add', `T${String(index)}`, 1, index + 1),
    )
    const truncated = diffBlock.diffLines(diffOf([hunk(thirteen)], { truncated: true }), {
      expanded: false,
    })
    expect(truncated.at(-1)?.text).toBe('… 还有 0 行（超预算已截断），v 展开/收起')

    const longBody = 'abcdefghijklmnopqrstuvwxyz0123456789'
    const wrapped = diffBlock.diffLines(
      diffOf([hunk([diffLine('add', longBody, 1, 1)])]),
      { expanded: true, width: 20, language: 'typescript' },
    )
    const rows = wrapped.filter((line) => line.kind === 'add')
    expect(rows.length).toBeGreaterThan(1)
    expect(rows[0]?.continuation).toBeUndefined()
    expect(rows.slice(1).every((line) => line.continuation === true)).toBe(true)
    for (const row of rows) expect(displayWidth(row.text)).toBeLessThanOrEqual(20)
    expect(rows.flatMap((line) => line.body).map((span) => span.text).join('')).toBe(longBody)
    expect(rows.flatMap((line) => line.body).some((span) => span.color !== undefined)).toBe(true)
  })

  test('DiffBlock 渲染：原有文本断言保留 + 新增行主题色/语法色 SGR', async () => {
    const diff = diffOf([hunk([diffLine('add', 'const x = 1')], 1, 1)])
    const { raw, plain } = await renderFrame(
      createElement(diffBlock.DiffBlock, { diff, expanded: true }),
      200,
    )
    expect(plain).toContain('将做的改动：/w/demo.ts')
    expect(plain).toContain('@@ -1,1 +1,1 @@')
    expect(plain).toContain('+ const x = 1')
    expect(raw).toContain(sgrRgb(theme.DIFF_COLOR.add))

    const addLine = diffBlock
      .diffLines(diff, { expanded: true, width: 190 })
      .find((line) => line.kind === 'add')
    const tokenColor = addLine?.body
      .map((span) => span.color)
      .find((color) => color !== undefined && color !== theme.DIFF_COLOR.add)
    if (tokenColor !== undefined) expect(raw).toContain(sgrRgb(tokenColor))
  })
})
