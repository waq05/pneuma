/**
 * StatusBar 扩展测试：布局覆盖（顺序重排 / 隐藏 / 颜色覆盖 / 自定义 provider 段）。
 *
 * 纯 helper 断言段模型（颜色、priority、截断），Ink 假 stdout 断言单行帧里的重排、
 * 隐藏与 provider 显示/丢弃。默认（无 layout）输出由 `status-bar.spec.ts` 另行钉住。
 *
 * @module dsc/packages/tui/app/status-extras.spec
 */
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { render } from 'ink'
import { afterAll, describe, expect, test } from 'vitest'
import type { RuntimeSnapshot, RuntimeSurfaces, StatusBarPrefsView, StatusView } from '@pneuma/runtime/contract.js'
import { DEFAULT_STATUS_BAR_PREFS } from '@pneuma/runtime/contract.js'
import {
  DEFAULT_PROVIDER_PRIORITY,
  StatusBar,
  applyStatusSegmentLayout,
  buildStatusSegments,
  normalizeStatusBarLayout,
  type StatusBarSegment,
} from './StatusBar.js'
import { displayWidth } from './display-width.js'

const SESSION_ID = '/w/ab12cd34-5678.jsonl'

const STATUS: StatusView = {
  turnState: 'idle',
  model: 'deepseek-v3.2',
  effort: 'default',
  usage: { inputTokens: 9500, outputTokens: 1200, cacheHitTokens: 8000, cacheMissTokens: 1500 },
  contextWindow: 1_000_000,
  contextUsed: 12_000,
  contextSegments: { system: 3000, prompt: 2000, assistant: 4000, thinking: 1000, tools: 2000 },
  progress: { turns: 0, steps: 0 },
  cost: { total: 0.04, peakNow: true },
  sessionId: SESSION_ID,
  cwd: 'D:\\dsc\\src',
}

const SURFACES = {
  pendingApproval: null,
  pendingQuestion: null,
  pendingPlan: null,
  goal: null,
  todos: { total: 0, done: 0, active: null },
  mode: { options: [{ id: 'build', label: '执行', hint: '' }], current: 'build' },
  policy: {
    options: [{ id: 'auto-edit', label: '自动编辑', hint: '' }],
    current: 'auto-edit',
    reviewer: 'user',
    reviewerOptions: [
      { id: 'user', label: '本人审阅', hint: '' },
      { id: 'auto-review', label: 'AI 复核', hint: '' },
    ],
  },
} as unknown as RuntimeSurfaces

const ALL_ON: StatusBarPrefsView = {
  ...DEFAULT_STATUS_BAR_PREFS,
  effort: true,
  tokens: true,
  mode: true,
  session: true,
}

const textSeg = (id: string, overrides: Partial<Extract<StatusBarSegment, { kind: 'text' }>> = {}): StatusBarSegment => ({
  kind: 'text',
  id,
  text: id,
  tone: 'secondary',
  priority: 5,
  ...overrides,
})

describe('① normalizeStatusBarLayout 归一', () => {
  test('缺省/坏输入回落空布局', () => {
    for (const bad of [undefined, null, 'x', 42, []]) {
      expect(normalizeStatusBarLayout(bad)).toEqual({ order: [], hidden: [], colors: {} })
    }
  })

  test('order/hidden 去空去重；colors 只收非空字符串；provider 校验与默认值', () => {
    const normalized = normalizeStatusBarLayout({
      order: [' model ', 5, 'model', '', 'turn'],
      hidden: ['ctx', null, 'ctx', 'cwd'],
      colors: { model: ' #123456 ', ctx: 3, '': '#fff', cache: '' },
      provider: { id: ' my-prov ', render: () => 'x', priority: 2, intervalMs: 500 },
    })
    expect(normalized.order).toEqual(['model', 'turn'])
    expect(normalized.hidden).toEqual(['ctx', 'cwd'])
    expect(normalized.colors).toEqual({ model: '#123456' })
    expect(normalized.provider?.id).toBe('my-prov')
    expect(normalized.provider?.priority).toBe(2)
    expect(normalized.provider?.intervalMs).toBe(500)

    const defaults = normalizeStatusBarLayout({
      provider: { id: 'p', render: () => 'x', priority: Number.NaN, intervalMs: -1 },
    })
    expect(defaults.provider?.priority).toBe(DEFAULT_PROVIDER_PRIORITY)
    expect(defaults.provider?.intervalMs).toBeUndefined()

    expect(normalizeStatusBarLayout({ provider: { id: '', render: () => 'x' } }).provider).toBeUndefined()
    expect(normalizeStatusBarLayout({ provider: { id: 'p' } }).provider).toBeUndefined()
    expect(normalizeStatusBarLayout({ provider: { id: 'p', render: 'nope' } }).provider).toBeUndefined()
  })
})

describe('② applyStatusSegmentLayout：组内重排、隐藏、颜色覆盖、原件不动', () => {
  test('order 置前、未列出的按原序在后；hidden 过滤；colors 覆盖', () => {
    const originalLeft = [textSeg('turn'), textSeg('model'), textSeg('cache')]
    const originalRight = [textSeg('ctx'), textSeg('cwd')]
    const groups = { left: originalLeft, right: originalRight }
    const applied = applyStatusSegmentLayout(groups, {
      order: ['model', 'turn', 'cwd', 'ctx'],
      hidden: ['cache'],
      colors: { model: '#123456', ctx: '#abcdef' },
    })
    expect(applied.left.map((segment) => segment.id)).toEqual(['model', 'turn'])
    expect(applied.right.map((segment) => segment.id)).toEqual(['cwd', 'ctx'])
    const model = applied.left.find((segment) => segment.id === 'model')
    const ctx = applied.right.find((segment) => segment.id === 'ctx')
    expect(model?.kind === 'text' ? model.color : undefined).toBe('#123456')
    expect(ctx?.kind === 'text' ? ctx.color : undefined).toBe('#abcdef')
    // 入参段对象不被原地改。
    const originalModel = originalLeft[1]
    expect(originalModel?.kind === 'text' ? originalModel.color : undefined).toBeUndefined()
    expect(originalLeft).toHaveLength(3)
  })

  test('没有 layout 时保持原顺序与颜色', () => {
    const left = [textSeg('turn'), textSeg('model')]
    const applied = applyStatusSegmentLayout({ left, right: [] }, undefined)
    expect(applied.left.map((segment) => segment.id)).toEqual(['turn', 'model'])
    expect(applied.left[0]).toBe(left[0])
  })
})

describe('③ buildStatusSegments：默认段序与 layout 叠加', () => {
  test('默认配置与全开的段序与旧版一致', () => {
    const base = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: DEFAULT_STATUS_BAR_PREFS,
    })
    expect(base.left.map((segment) => segment.id)).toEqual(['turn', 'model', 'cache', 'cost', 'policy'])
    expect(base.right.map((segment) => segment.id)).toEqual(['ctx', 'cwd'])

    const all = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: ALL_ON,
    })
    expect(all.left.map((segment) => segment.id)).toEqual([
      'turn',
      'model',
      'effort',
      'cache',
      'tokens',
      'cost',
      'mode',
      'policy',
    ])
    expect(all.right.map((segment) => segment.id)).toEqual(['ctx', 'cwd', 'session'])
  })

  test('layout 的 order / hidden / colors 作用到 build 结果', () => {
    const built = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: ALL_ON,
      layout: { order: ['model', 'turn', 'session'], hidden: ['cache', 'mode'], colors: { model: '#ff0000' } },
    })
    expect(built.left.map((segment) => segment.id).slice(0, 2)).toEqual(['model', 'turn'])
    expect(built.left.map((segment) => segment.id)).not.toContain('cache')
    expect(built.left.map((segment) => segment.id)).not.toContain('mode')
    expect(built.right.map((segment) => segment.id)[0]).toBe('session')
    const model = built.left.find((segment) => segment.id === 'model')
    expect(model?.kind === 'text' ? model.color : undefined).toBe('#ff0000')
  })
})

describe('④ provider 段：清理、截断、颜色、替换、隐藏、抛错安全', () => {
  test('render 输出压成单行并按 priority 入组', () => {
    let calls = 0
    const built = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: DEFAULT_STATUS_BAR_PREFS,
      layout: {
        provider: {
          id: 'custom',
          render: () => {
            calls += 1
            return '  A\nB  '
          },
          priority: 4,
          intervalMs: 250,
        },
      },
      budget: 80,
    })
    expect(calls).toBe(1)
    const segment = built.left.find((item) => item.id === 'custom')
    expect(segment?.kind).toBe('text')
    if (segment?.kind === 'text') {
      expect(segment.text).toBe('A B')
      expect(segment.priority).toBe(4)
    }
  })

  test('超长输出按预算截断（最多半幅）并补省略号', () => {
    const built = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: DEFAULT_STATUS_BAR_PREFS,
      layout: { provider: { id: 'long', render: () => 'X'.repeat(100) } },
      budget: 40,
    })
    const segment = built.left.find((item) => item.id === 'long')
    expect(segment?.kind).toBe('text')
    if (segment?.kind === 'text') {
      expect(displayWidth(segment.text)).toBe(20)
      expect(segment.text.endsWith('…')).toBe(true)
    }
  })

  test('colors 覆盖 provider 颜色；同 id 原位替换内置段；隐藏时连 render 都不调', () => {
    const colored = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: DEFAULT_STATUS_BAR_PREFS,
      layout: { colors: { custom: '#abcdef' }, provider: { id: 'custom', render: () => 'ok' } },
    })
    const custom = colored.left.find((item) => item.id === 'custom')
    expect(custom?.kind === 'text' ? custom.color : undefined).toBe('#abcdef')

    const replaced = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: DEFAULT_STATUS_BAR_PREFS,
      layout: { provider: { id: 'model', render: () => 'custom-model' } },
    })
    const models = replaced.left.filter((item) => item.id === 'model')
    expect(models).toHaveLength(1)
    expect(models[0]?.kind === 'text' ? models[0].text : undefined).toBe('custom-model')

    let hiddenCalls = 0
    const hidden = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: DEFAULT_STATUS_BAR_PREFS,
      layout: {
        hidden: ['custom'],
        provider: {
          id: 'custom',
          render: () => {
            hiddenCalls += 1
            return 'never'
          },
        },
      },
    })
    expect(hiddenCalls).toBe(0)
    expect(hidden.left.some((item) => item.id === 'custom')).toBe(false)
  })

  test('render 抛错只当空段，不拖垮渲染', () => {
    const built = buildStatusSegments({
      status: STATUS,
      surfaces: SURFACES,
      subagents: [],
      queued: 0,
      config: DEFAULT_STATUS_BAR_PREFS,
      layout: {
        provider: {
          id: 'bad',
          render: () => {
            throw new Error('boom')
          },
        },
      },
    })
    expect(built.left.some((item) => item.id === 'bad')).toBe(false)
  })
})

// ── Ink 渲染 ─────────────────────────────────────────────────────────────────

const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
stdout.columns = 110
stdout.rows = 10
stdout.isTTY = false
let output = ''
stdout.on('data', (chunk: Buffer) => {
  output += String(chunk)
})
let instance: ReturnType<typeof render> | null = null

const sleep = (ms: number): Promise<void> => new Promise((resolveTick) => setTimeout(resolveTick, ms))

function clean(frame: string): string {
  return frame.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
}

async function settleOutput(minMs = 120): Promise<void> {
  const startedAt = Date.now()
  const deadline = startedAt + 2_000
  let previous = -1
  let stable = 0
  while (Date.now() < deadline) {
    await sleep(20)
    if (output.length === previous) stable += 1
    else {
      stable = 0
      previous = output.length
    }
    if (Date.now() - startedAt >= minMs && stable >= 3) return
  }
}

/** 当前帧的可见行（最后一帧剥 SGR）。 */
function frameLines(): string[] {
  const at = output.lastIndexOf('\x1b[2K')
  const lines = clean(at >= 0 ? output.slice(at) : output)
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  return lines
}

interface RenderBarOptions {
  columns?: number
  config?: StatusBarPrefsView
  status?: StatusView
  surfaces?: RuntimeSurfaces
  subagents?: RuntimeSnapshot['subagents']
  queued?: number
  layout?: Parameters<typeof StatusBar>[0]['layout']
}

async function renderBar(options: RenderBarOptions = {}): Promise<string> {
  const {
    columns = 110,
    config = DEFAULT_STATUS_BAR_PREFS,
    status = STATUS,
    surfaces = SURFACES,
    subagents = [],
    queued = 0,
    layout,
  } = options
  instance?.unmount()
  instance = null
  output = ''
  stdout.columns = columns
  instance = render(
    createElement(StatusBar, { status, surfaces, subagents, queued, config, ...(layout === undefined ? {} : { layout }) }),
    { stdout: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false },
  )
  await settleOutput()
  return frameLines().join('\n')
}

afterAll(() => {
  instance?.unmount()
  instance = null
})

describe('⑤ Ink 帧：默认与空 layout 一致、隐藏、组内重排', () => {
  test('无 layout 与 layout={} 输出相同且恒为一行', async () => {
    const base = await renderBar()
    const empty = await renderBar({ layout: {} })
    expect(empty).toBe(base)
    expect(base.split('\n')).toHaveLength(1)
    expect(base).toContain('● 空闲')
    expect(base).toContain('deepseek-v3.2')
  })

  test('hidden 隐藏指定段，其余照常', async () => {
    const frame = await renderBar({ layout: { hidden: ['model', 'cache', 'cost'] } })
    expect(frame).not.toContain('deepseek-v3.2')
    expect(frame).not.toContain('缓存')
    expect(frame).not.toContain('≈¥')
    expect(frame).toContain('● 空闲')
    expect(frame).toContain('权限 自动编辑')
    expect(frame).toContain('ctx 1.2%')
    expect(frame).toContain('dsc/src')
    expect(frame.split('\n')).toHaveLength(1)
  })

  test('order 在左右组内重排段顺序', async () => {
    const frame = await renderBar({
      columns: 160,
      config: { ...DEFAULT_STATUS_BAR_PREFS, session: true },
      layout: { order: ['model', 'turn', 'session', 'ctx'] },
    })
    expect(frame).toContain('deepseek-v3.2')
    expect(frame).toContain('● 空闲')
    expect(frame.indexOf('deepseek-v3.2')).toBeLessThan(frame.indexOf('● 空闲'))
    expect(frame.indexOf('会话 ab12cd34')).toBeGreaterThan(-1)
    expect(frame.indexOf('会话 ab12cd34')).toBeLessThan(frame.indexOf('ctx 1.2%'))
    expect(frame.indexOf('ctx 1.2%')).toBeLessThan(frame.indexOf('dsc/src'))
    expect(frame.split('\n')).toHaveLength(1)
  })
})

describe('⑥ Ink 帧：provider 显示、截断、优先级丢弃、定时刷新', () => {
  test('provider 文本出现在帧里且仍是一行', async () => {
    const frame = await renderBar({
      columns: 120,
      layout: { provider: { id: 'custom', render: () => 'P:ready' } },
    })
    expect(frame).toContain('P:ready')
    expect(frame.split('\n')).toHaveLength(1)
  })

  test('长 provider 输出按宽度截断并补省略号，整行不超终端列', async () => {
    const frame = await renderBar({
      columns: 80,
      layout: { provider: { id: 'long', render: () => 'X'.repeat(100) } },
    })
    expect(frame).toContain('…')
    expect(frame).not.toContain('X'.repeat(40))
    const lines = frame.split('\n')
    expect(lines).toHaveLength(1)
    expect(displayWidth(lines[0]!.trimEnd())).toBeLessThanOrEqual(80)
  })

  test('窄终端按 priority 整段丢弃 provider；宽终端保留', async () => {
    const narrowConfig: StatusBarPrefsView = {
      ...DEFAULT_STATUS_BAR_PREFS,
      cache: false,
      cost: false,
      policy: false,
    }
    const provider = { id: 'custom', render: () => 'CUSTOM-SEG', priority: 0 }
    const narrow = await renderBar({ columns: 40, config: narrowConfig, layout: { provider } })
    expect(narrow).not.toContain('CUSTOM-SEG')
    expect(narrow).toContain('● 空闲')
    expect(narrow).toContain('deepseek-v3.2')
    expect(narrow.split('\n')).toHaveLength(1)

    const wide = await renderBar({ columns: 120, config: narrowConfig, layout: { provider } })
    expect(wide).toContain('CUSTOM-SEG')
    expect(wide.split('\n')).toHaveLength(1)
  })

  test('hidden 的 provider 不渲染', async () => {
    const frame = await renderBar({
      columns: 120,
      layout: { hidden: ['custom'], provider: { id: 'custom', render: () => 'SHOULD-NOT-SHOW' } },
    })
    expect(frame).not.toContain('SHOULD-NOT-SHOW')
  })

  test('provider.intervalMs 触发定时重绘', async () => {
    instance?.unmount()
    instance = null
    output = ''
    stdout.columns = 120
    let calls = 0
    instance = render(
      createElement(StatusBar, {
        status: STATUS,
        surfaces: SURFACES,
        subagents: [],
        queued: 0,
        config: DEFAULT_STATUS_BAR_PREFS,
        layout: {
          provider: {
            id: 'tick',
            render: () => {
              calls += 1
              return `tick${String(calls)}`
            },
            intervalMs: 60,
          },
        },
      }),
      { stdout: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false },
    )
    try {
      const deadline = Date.now() + 1_500
      while (Date.now() < deadline && calls < 2) await sleep(30)
      expect(calls).toBeGreaterThanOrEqual(2)
      expect(clean(output)).toContain('tick')
    } finally {
      instance.unmount()
      instance = null
    }
  })
})
