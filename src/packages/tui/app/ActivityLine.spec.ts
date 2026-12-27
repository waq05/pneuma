/**
 * 通用直播活动行测试：文本 / 计时 / 详情上限 / 动画帧 / 无动画降级 / 后台与打断点击。
 *
 * FORCE_COLOR=3 必须在 import ink 之前设好（chalk 只在模块加载时探测一次色彩能力），
 * 所以牵 ink 的模块一律动态 import。
 *
 * @module dsc/packages/tui/app/ActivityLine.spec
 */
process.env.FORCE_COLOR = '3'

import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { describe, expect, test } from 'vitest'
import { absoluteTop, measuredSpan, type ClickEntry, type RegisterClick } from './click.js'
import { displayWidth } from './display-width.js'

const { render } = await import('ink')
const { ActivityLine, activityElapsed, activityLineRows } = await import('./ActivityLine.js')

const sleep = (ms: number): Promise<void> => new Promise((resolveTick) => setTimeout(resolveTick, ms))

const ANSI = /\x1b\[[0-9;?<]*[A-Za-z]/g
const clean = (text: string): string => text.replace(ANSI, '')

/** 挂载一只假 stdout 渲染实例（读累计输出，可多拍观察动画）。 */
function mount(
  props: Parameters<typeof ActivityLine>[0],
  columns = 70,
): {
  output: () => string
  unmount: () => void
} {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = columns
  stdout.rows = 12
  stdout.isTTY = false
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += String(chunk)
  })
  const instance = render(createElement(ActivityLine, props), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  return { output: () => output, unmount: () => instance.unmount() }
}

/** 等累计输出稳定（同 status-bar.spec 的口径，慢机也不抓半帧）。 */
async function settle(get: () => string, minMs = 120): Promise<void> {
  const startedAt = Date.now()
  const deadline = startedAt + 2_000
  let previous = -1
  let stable = 0
  while (Date.now() < deadline) {
    await sleep(20)
    const length = get().length
    if (length === previous) stable += 1
    else {
      stable = 0
      previous = length
    }
    if (Date.now() - startedAt >= minMs && stable >= 3) return
  }
}

/** 取最近一帧（最后一次清行之后的尾巴）并剥 SGR，按行返回（去掉末尾空行）。 */
function lastFrameLines(raw: string): string[] {
  const at = raw.lastIndexOf('\x1b[2K')
  const cleaned = clean(at >= 0 ? raw.slice(at) : raw)
  const lines = cleaned.split('\n').map((line) => line.replace(/\r$/, ''))
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  return lines
}

describe('① activityElapsed 纯函数', () => {
  test('秒 / 分 / 小时；非法或不足 1 秒回 0s', () => {
    expect(activityElapsed(0)).toBe('0s')
    expect(activityElapsed(-5)).toBe('0s')
    expect(activityElapsed(Number.NaN)).toBe('0s')
    expect(activityElapsed(999)).toBe('0s')
    expect(activityElapsed(1000)).toBe('1s')
    expect(activityElapsed(48_000)).toBe('48s')
    expect(activityElapsed(192_000)).toBe('3m12s')
    expect(activityElapsed(3_725_000)).toBe('1h2m')
  })
})

describe('② activityLineRows 纯函数：结构、3 行详情上限、宽度裁剪', () => {
  const input = {
    title: 'T'.repeat(100),
    details: ['第一行详情', '第二行详情', '第三行详情', '第四行不该出现'],
    elapsedMs: 125_000,
    status: 'working' as const,
    backgroundWorks: [
      { id: 'job-1', title: 'pnpm dev', kind: 'job' },
      { id: 'term-1', title: 'zsh-session', kind: 'terminal' },
    ],
    width: 40,
  }

  test('行序：title → details(≤3) → background → hint', () => {
    const rows = activityLineRows(input)
    expect(rows.map((row) => row.kind)).toEqual([
      'title',
      'detail',
      'detail',
      'detail',
      'background',
      'background',
      'hint',
    ])
    const joined = rows.map((row) => row.text).join('\n')
    expect(joined).toContain('第一行详情')
    expect(joined).toContain('第三行详情')
    expect(joined).not.toContain('第四行不该出现')
    expect(joined).toContain('⚙ pnpm dev')
    expect(joined).toContain('▣ zsh-session')
    expect(joined).toContain('Esc 打断')
  })

  test('title 裁剪预留前缀与耗时；所有行宽度 ≤ width', () => {
    const rows = activityLineRows(input)
    const title = rows[0]!
    expect(title.elapsed).toBe('2m5s')
    expect(title.text.endsWith('…')).toBe(true)
    // 2 列前缀 + 标题 + 3 列「 · 」+ 4 列耗时 = 40 上限内。
    expect(displayWidth(title.text)).toBeLessThanOrEqual(40 - 2 - (3 + displayWidth('2m5s')))
    for (const row of rows) {
      expect(displayWidth(row.text), JSON.stringify(row.text)).toBeLessThanOrEqual(40)
    }
    const workRow = rows.find((row) => row.kind === 'background')
    expect(workRow?.workId).toBe('job-1')
    expect(workRow?.workKind).toBe('job')
  })

  test('idle 无默认 hint；显式 interruptHint 空串抑制；自定义文案生效', () => {
    const idleRows = activityLineRows({ title: '就绪', status: 'idle', width: 40 })
    expect(idleRows.map((row) => row.kind)).toEqual(['title'])
    expect(idleRows.some((row) => row.kind === 'hint')).toBe(false)

    const silent = activityLineRows({ title: '工作中', status: 'working', interruptHint: '', width: 40 })
    expect(silent.some((row) => row.kind === 'hint')).toBe(false)

    const custom = activityLineRows({
      title: '等待审批',
      status: 'approval',
      interruptHint: '按 Esc 拒绝',
      width: 40,
    })
    expect(custom.find((row) => row.kind === 'hint')?.text).toBe('按 Esc 拒绝')
  })
})

describe('③ Ink 渲染：标题 / 详情 / 计时 / 提示', () => {
  test('approval 状态：标题 + 3 行详情 + 计时 + 自定义提示，共 5 行且不超宽', async () => {
    const mounted = mount({
      title: '等待审批：bash',
      details: ['命令 rm -rf build', '影响 1 个目录', '第三行详情', '第四行不该出现'],
      elapsedMs: 192_000,
      status: 'approval',
      interruptHint: '按 Esc 拒绝',
      animations: false,
      width: 60,
    })
    try {
      await settle(mounted.output)
      const lines = lastFrameLines(mounted.output())
      const text = lines.join('\n')
      expect(text).toContain('等待审批：bash')
      expect(text).toContain('3m12s')
      expect(text).toContain('命令 rm -rf build')
      expect(text).toContain('第三行详情')
      expect(text).toContain('按 Esc 拒绝')
      expect(text).not.toContain('第四行不该出现')
      expect(lines).toHaveLength(5)
      for (const line of lines) {
        expect(displayWidth(line.trimEnd()), JSON.stringify(line)).toBeLessThanOrEqual(60)
      }
    } finally {
      mounted.unmount()
    }
  })

  test('窄宽 28 列：长标题与长详情裁剪为单行、不挤行', async () => {
    const mounted = mount({
      title: '这是一个很长很长很长很长的活动标题',
      details: ['这是一条很长很长很长很长很长的详情行'],
      elapsedMs: 3000,
      status: 'working',
      animations: false,
      width: 28,
    })
    try {
      await settle(mounted.output)
      const lines = lastFrameLines(mounted.output())
      expect(lines).toHaveLength(3)
      for (const line of lines) {
        expect(displayWidth(line.trimEnd()), JSON.stringify(line)).toBeLessThanOrEqual(28)
      }
      expect(lines.join('\n')).toContain('…')
      expect(lines.join('\n')).toContain('3s')
    } finally {
      mounted.unmount()
    }
  })
})

describe('④ 动画帧：运行中 ShimmerText 扫光有多色；无动画降级静止', () => {
  test('animations=true 连续出帧，标题出现多种真彩色 SGR', async () => {
    const mounted = mount({
      title: '正在执行任务',
      elapsedMs: 2000,
      status: 'working',
      width: 60,
    })
    try {
      let raw = ''
      let colors = new Set<string>()
      const deadline = Date.now() + 1_500
      while (Date.now() < deadline) {
        raw = mounted.output()
        colors = new Set(raw.match(/38;2;\d+;\d+;\d+/g) ?? [])
        if (colors.size >= 2) break
        await sleep(40)
      }
      expect(clean(raw)).toContain('正在执行任务')
      // 扫光逐字混色 → 至少两种真彩前景色（首帧静态单色不算）。
      expect(colors.size).toBeGreaterThanOrEqual(2)
    } finally {
      mounted.unmount()
    }
  })

  test('animations=false：标题/spinner 静态，输出长度不再变化', async () => {
    const mounted = mount({
      title: '静默执行',
      elapsedMs: 2000,
      status: 'working',
      animations: false,
      width: 60,
    })
    try {
      await settle(mounted.output)
      const first = mounted.output()
      await sleep(180)
      expect(mounted.output()).toBe(first)
      expect(clean(first)).toContain('静默执行')
      expect(clean(first)).toContain('2s')
      // 只有一个静态前景色（accent），没有逐字扫光。
      const colors = new Set(first.match(/38;2;\d+;\d+;\d+/g) ?? [])
      expect(colors.size).toBeLessThanOrEqual(1)
    } finally {
      mounted.unmount()
    }
  })

  test('idle 不订阅动画：输出恒定，无默认打断提示', async () => {
    const mounted = mount({
      title: '空闲标题',
      status: 'idle',
      width: 60,
    })
    try {
      await settle(mounted.output)
      const first = mounted.output()
      await sleep(180)
      expect(mounted.output()).toBe(first)
      const text = lastFrameLines(first).join('\n')
      expect(text).toContain('● 空闲标题')
      expect(text).not.toContain('Esc 打断')
    } finally {
      mounted.unmount()
    }
  })
})

describe('⑤ 后台作业行与打断提示的点击控制', () => {
  const workFlow = {
    title: '任务运行中',
    elapsedMs: 1000,
    status: 'working' as const,
    backgroundWorks: [
      { id: 'job-1', title: 'pnpm dev', kind: 'job' },
      { id: 'term-2', title: 'zsh', kind: 'terminal' },
    ],
    animations: false,
    width: 60,
  }

  test('两行后台 + 提示行各登记一个点击区，点中派发对应回调', async () => {
    const entries: ClickEntry[] = []
    const registerClick: RegisterClick = (entry) => {
      entries.push(entry)
      return () => {}
    }
    const focused: string[] = []
    let interrupts = 0
    const mounted = mount({
      ...workFlow,
      onFocusBackground: (id) => focused.push(id),
      onInterrupt: () => {
        interrupts += 1
      },
      registerClick,
    })
    try {
      await settle(mounted.output)
      const text = lastFrameLines(mounted.output()).join('\n')
      expect(text).toContain('⚙ pnpm dev')
      expect(text).toContain('▣ zsh')
      expect(text).toContain('Esc 打断')
      expect(entries).toHaveLength(3)

      const located = entries
        .map((entry) => ({ entry, top: absoluteTop(entry.node.current), span: measuredSpan(entry.node.current) }))
        .filter(
          (item): item is { entry: ClickEntry; top: number; span: { left: number; width: number } } =>
            item.top !== null && item.span !== null,
        )
        .sort((a, b) => a.top - b.top)
      expect(located).toHaveLength(3)

      // 行外 / 列外都不命中。
      const first = located[0]!
      expect(first.entry.hit(first.span.left + 1, first.top + 9, first.top, 1)).toBe(false)
      expect(first.entry.hit(first.span.left + first.span.width + 4, first.top, first.top, 1)).toBe(false)

      for (const item of located) {
        expect(item.entry.hit(item.span.left + 1, item.top, item.top, 1)).toBe(true)
      }
      expect(focused).toEqual(['job-1', 'term-2'])
      expect(interrupts).toBe(1)
    } finally {
      mounted.unmount()
    }
  })

  test('没有回调时背景行不可点（不登记点击区）', async () => {
    const entries: ClickEntry[] = []
    const mounted = mount({
      ...workFlow,
      registerClick: (entry) => {
        entries.push(entry)
        return () => {}
      },
    })
    try {
      await settle(mounted.output)
      expect(entries).toHaveLength(0)
    } finally {
      mounted.unmount()
    }
  })
})
