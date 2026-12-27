/**
 * 富 `/status` 卡片测试：字段齐全、颜色语义、长内容按宽度 wrap、Ink 渲染不出框。
 *
 * @module dsc/packages/tui/app/StatusCard.spec
 */
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { render } from 'ink'
import { describe, expect, test } from 'vitest'
import type { RuntimeSurfaces, StatusView } from '@pneuma/runtime/contract.js'
import { StatusCard, statusCardLines, type StatusCardLine, type StatusCardView } from './StatusCard.js'
import { displayWidth } from './display-width.js'
import { PALETTE } from './theme.js'

const SESSION_ID = '/w/ab12cd34-5678.jsonl'

const STATUS: StatusView = {
  turnState: 'idle',
  model: 'deepseek-v3.2',
  provider: 'deepseek-official',
  effort: 'default',
  usage: { inputTokens: 9500, outputTokens: 1200, cacheHitTokens: 8000, cacheMissTokens: 1500 },
  contextWindow: 1_000_000,
  contextUsed: 12_000,
  contextSegments: { system: 3000, prompt: 2000, assistant: 4000, thinking: 1000, tools: 2000 },
  progress: { turns: 2, steps: 5 },
  cost: { total: 0.04, peakNow: true },
  sessionId: SESSION_ID,
  cwd: 'D:\\dsc\\src',
}

const SURFACES = {
  mode: { options: [{ id: 'build', label: '执行', hint: '' }], current: 'build' },
  policy: {
    options: [{ id: 'auto-edit', label: '自动编辑', hint: '' }],
    current: 'auto-edit',
    reviewer: 'auto-review',
    reviewerOptions: [],
  },
  git: { repo: true, branch: 'feat/ui-motion-layout', detached: false, dirtyFileCount: 3 },
  backgroundWorks: [
    { id: 'job-1', kind: 'job', title: 'pnpm dev', startedAt: 1 },
    { id: 'term-1', kind: 'terminal', title: 'zsh', startedAt: 2 },
  ],
} as unknown as Partial<RuntimeSurfaces>

const RICH_VIEW: StatusCardView = {
  status: STATUS,
  surfaces: SURFACES,
  sessionTitle: '动效与布局打磨',
  turnUsage: { inputTokens: 1500, outputTokens: 300, cacheHitTokens: 1000, cacheMissTokens: 500 },
  rateLimits: [
    { name: 'requests', used: 10, limit: 100, window: '1m' },
    { name: 'tokens', used: 80, limit: 100, status: 'ok' },
  ],
  usageStats: {
    sinceTs: 1,
    totalInputTokens: 20_000,
    totalOutputTokens: 5000,
    totalCacheHitTokens: 8000,
    totalCacheMissTokens: 2000,
    totalTurns: 12,
    activeDays: 3,
    currentStreakDays: 2,
    longestStreakDays: 4,
    peakDay: null,
    days: [],
    models: [],
    totalCostCny: 0.12,
  },
  queue: { queued: 1, notices: 2 },
}

const lineText = (line: StatusCardLine): string => line.text
const allText = (lines: readonly StatusCardLine[]): string => lines.map(lineText).join('\n')

/** 收集所有 span 的颜色（按颜色判断语义色有没有落到对应字段）。 */
const spanColors = (lines: readonly StatusCardLine[]): string[] =>
  lines.flatMap((line) => line.spans.map((span) => span.color).filter((color): color is string => color !== undefined))

/** 找包含某段文本的 span 的颜色。 */
const colorOf = (lines: readonly StatusCardLine[], needle: string): string | undefined => {
  for (const line of lines) {
    for (const span of line.spans) {
      if (span.text.includes(needle)) return span.color
    }
  }
  return undefined
}

describe('① statusCardLines 富字段：会话/模型/端点/强度/权限/上下文/用量/费用/git/限额/后台', () => {
  const lines = statusCardLines(RICH_VIEW, 72)
  const text = allText(lines)

  test('会话标题与短 id', () => {
    expect(text).toContain('动效与布局打磨')
    expect(text).toContain('ab12cd34')
  })

  test('模型与端点', () => {
    expect(text).toContain('deepseek-v3.2')
    expect(text).toContain('@ deepseek-official')
  })

  test('思考强度、模式、权限、审阅者', () => {
    expect(text).toContain('思考强度')
    expect(text).toContain('default')
    expect(text).toContain('模式')
    expect(text).toContain('执行')
    expect(text).toContain('自动编辑')
    expect(text).toContain('审阅者')
    expect(text).toContain('AI 复核')
  })

  test('上下文占用条、读数与百分比', () => {
    expect(text).toContain('█')
    expect(text).toContain('░')
    expect(text).toContain('12.0k / 1.0M')
    expect(text).toContain('1.2%')
  })

  test('本轮与累计 tokens', () => {
    expect(text).toContain('本轮')
    expect(text).toContain('1.5k↑')
    expect(text).toContain('300↓')
    expect(text).toContain('累计')
    expect(text).toContain('9.5k↑')
    expect(text).toContain('1.2k↓')
  })

  test('缓存命中率与命中量', () => {
    expect(text).toContain('命中 84%')
    expect(text).toContain('8.0k / 9.5k')
  })

  test('费用、git 分支与改动、全局用量', () => {
    expect(text).toContain('≈¥0.04 峰')
    expect(text).toContain('⎇ feat/ui-motion-layout')
    expect(text).toContain('3 处改动')
    expect(text).toContain('12 轮请求')
  })

  test('速率限制与后台/排队计数', () => {
    expect(text).toContain('requests 10/100 · 10% · 窗口 1m')
    expect(text).toContain('tokens 80/100 · 80%')
    expect(text).toContain('⚙ 2 个后台作业')
    expect(text).toContain('⌛ 排队 1 条')
    expect(text).toContain('📨 待投递 2 条')
  })

  test('每行显示宽度不超给定宽度', () => {
    for (const line of lines) {
      expect(displayWidth(line.text), JSON.stringify(line.text)).toBeLessThanOrEqual(72)
    }
  })
})

describe('② 颜色语义', () => {
  test('标题/模型强调色，权限用权限色，费用警告色，git 脏改动警告色', () => {
    const lines = statusCardLines(RICH_VIEW, 80)
    expect(colorOf(lines, '状态')).toBe(PALETTE.accent)
    expect(colorOf(lines, 'deepseek-v3.2')).toBe(PALETTE.accent)
    expect(colorOf(lines, '自动编辑')).toBe(PALETTE.permission)
    expect(colorOf(lines, 'AI 复核')).toBe(PALETTE.permission)
    expect(colorOf(lines, '≈¥0.04 峰')).toBe(PALETTE.warning)
    expect(colorOf(lines, '⎇ feat/ui-motion-layout')).toBe(PALETTE.accent)
    expect(colorOf(lines, '3 处改动')).toBe(PALETTE.warning)
  })

  test('上下文压力：≥80% 琥珀、≥95% 红', () => {
    const warn = statusCardLines(
      { status: { ...STATUS, contextUsed: 850_000 } },
      80,
    )
    expect(spanColors(warn)).toContain(PALETTE.warning)
    expect(allText(warn)).toContain('85.0%')

    const danger = statusCardLines(
      { status: { ...STATUS, contextUsed: 960_000 } },
      80,
    )
    expect(spanColors(danger)).toContain(PALETTE.error)
    expect(allText(danger)).toContain('96.0%')
  })

  test('速率限制 status=exceeded 用失败红', () => {
    const lines = statusCardLines(
      { status: STATUS, rateLimits: [{ name: 'quota', used: 100, limit: 100, status: 'exceeded' }] },
      80,
    )
    expect(colorOf(lines, '100/100 · 100%')).toBe(PALETTE.error)
  })

  test('等待审批状态词用等待色', () => {
    const lines = statusCardLines(
      { status: { ...STATUS, turnState: 'awaiting-approval' } },
      80,
    )
    expect(colorOf(lines, '等待审批')).toBe(PALETTE.warning)
  })
})

describe('③ 长内容按宽度 wrap', () => {
  test('长模型 / 长会话标题在 34 列内自动折行且每行不超宽', () => {
    const lines = statusCardLines(
      {
        ...RICH_VIEW,
        sessionTitle: '这是一个非常非常非常非常非常长的会话标题用来验证固定宽度折行不会溢出卡片边界',
        status: { ...STATUS, model: 'deepseek-v3.2-very-long-model-name-for-wrapping-check' },
      },
      34,
    )
    expect(lines.length).toBeGreaterThan(10)
    for (const line of lines) {
      expect(displayWidth(line.text), JSON.stringify(line.text)).toBeLessThanOrEqual(34)
    }
    // 内容没被截掉：所有文本拼回去包含完整的长标题与长模型名（折行只拆行不丢字）。
    expect(lines.map((line) => line.text).join('').includes('deepseek-v3.2-very-long-model-name-for-wrapping-check')).toBe(
      true,
    )
    expect(lines.map((line) => line.text).join('').includes('不会溢出卡片边界')).toBe(true)
  })

  test('极端窄宽（3 列）也不抛、每行宽度仍受约束', () => {
    const lines = statusCardLines(RICH_VIEW, 3)
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      // 宽字符单字本身 2 列；wrap 按至少 2 列处理，双宽字符能放下。
      expect(displayWidth(line.text)).toBeLessThanOrEqual(3)
    }
  })
})

describe('④ 可选字段缺席时降级', () => {
  const minimal: StatusCardView = {
    status: {
      ...STATUS,
      usage: null,
      contextWindow: 0,
      contextUsed: 0,
      cost: undefined,
      cwd: undefined,
      provider: undefined,
      sessionId: null,
    },
  }

  test('不崩，缺的段不画', () => {
    const lines = statusCardLines(minimal, 64)
    const text = allText(lines)
    expect(text).toContain('状态')
    expect(text).toContain('未打开会话')
    expect(text).toContain('deepseek-v3.2')
    expect(text).toContain('--%')
    expect(text).not.toContain('≈¥')
    expect(text).not.toContain('Git')
    expect(text).not.toContain('限额')
    expect(text).not.toContain('后台')
    expect(text).not.toContain('全局')
  })

  test('速率限制脏输入忽略而不是抛错', () => {
    const lines = statusCardLines(
      {
        status: STATUS,
        rateLimits: { nope: 5, bad: null, good: { used: 1, limit: 2 } } as Record<string, unknown>,
      },
      64,
    )
    const text = allText(lines)
    expect(text).toContain('good 1/2 · 50%')
    expect(text).not.toContain('nope')
  })
})

describe('⑤ StatusCard 组件渲染（Ink）', () => {
  /** 等输出稳定（与 status-bar.spec 同款）。 */
  async function settleFrame(output: () => string): Promise<void> {
    const startedAt = Date.now()
    const deadline = startedAt + 2_000
    let previous = -1
    let stable = 0
    while (Date.now() < deadline) {
      await new Promise((resolveTick) => setTimeout(resolveTick, 20))
      const length = output().length
      if (length === previous) stable += 1
      else {
        stable = 0
        previous = length
      }
      if (Date.now() - startedAt >= 120 && stable >= 3) return
    }
  }

  const clean = (frame: string): string => frame.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')

  test('scroll + viewportLines 只画窗口内的行（越界夹住）', async () => {
    const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
    stdout.columns = 80
    stdout.rows = 40
    stdout.isTTY = false
    let output = ''
    stdout.on('data', (chunk: Buffer) => {
      output += String(chunk)
    })
    const instance = render(
      createElement(StatusCard, { view: RICH_VIEW, width: 72, scroll: 2, viewportLines: 4 }),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )
    try {
      await settleFrame(() => output)
      const at = output.lastIndexOf('\x1b[2K')
      const frame = clean(at >= 0 ? output.slice(at) : output)
      const lines = frame
        .split('\n')
        .map((line) => line.replace(/\r$/, ''))
        .filter((line) => line.trim() !== '')
      expect(lines.length).toBeLessThanOrEqual(8) // 4 内容行 + 上下边框 + 余量
      const all = statusCardLines(RICH_VIEW, 68)
      const firstVisible = all[2]?.text.trim().slice(0, 6) ?? ''
      const firstLine = all[0]?.text.trim().slice(0, 6) ?? ''
      const text = lines.join('\n')
      if (firstVisible !== '') expect(text).toContain(firstVisible)
      if (firstLine !== '') expect(text).not.toContain(firstLine)
    } finally {
      instance.unmount()
    }
  })

  test('宽 72 渲染出关键字段且所有可见行不超过 72 列', async () => {
    const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
    stdout.columns = 80
    stdout.rows = 40
    stdout.isTTY = false
    let output = ''
    stdout.on('data', (chunk: Buffer) => {
      output += String(chunk)
    })
    const instance = render(createElement(StatusCard, { view: RICH_VIEW, width: 72 }), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    })
    try {
      await settleFrame(() => output)
      const at = output.lastIndexOf('\x1b[2K')
      const frame = clean(at >= 0 ? output.slice(at) : output)
      const lines = frame
        .split('\n')
        .map((line) => line.replace(/\r$/, ''))
        .filter((line) => line.trim() !== '')
      expect(lines.length).toBeGreaterThan(10)
      const text = lines.join('\n')
      expect(text).toContain('deepseek-v3.2')
      expect(text).toContain('自动编辑')
      expect(text).toContain('1.2%')
      expect(text).toContain('动效与布局打磨')
      for (const line of lines) {
        expect(displayWidth(line.trimEnd()), JSON.stringify(line)).toBeLessThanOrEqual(72)
      }
      // 有圆角边框（卡片形态）。
      expect(lines[0]).toContain('╭')
      expect(lines[lines.length - 1]).toContain('╰')
    } finally {
      instance.unmount()
    }
  })
})
