/**
 * statusline-config 测试：catalog/别名、配置归一、provider 输出清理、缓存/超时/失败、
 * 行拼装与 TUI 偏好序列化往返。
 *
 * @module dsc-tui/app/statusline-config.spec
 */
import { describe, expect, test } from 'vitest'
import { displayWidth } from './display-width.js'
import {
  CUSTOM_SEGMENT_PRIORITY,
  DEFAULT_HIDDEN_SEGMENTS,
  DEFAULT_STATUS_LINE_CONFIG,
  STATUS_SEGMENTS,
  STATUS_SEGMENT_ALIASES,
  clearStatusProviderCache,
  deserializeStatusLineConfig,
  formatStatusLine,
  normalizeProviderId,
  normalizeSegmentId,
  normalizeStatusLineConfig,
  normalizeStatusProviderConfig,
  orderedSegments,
  parseStatusLineConfig,
  providerOutput,
  readStatusLinePrefs,
  renderStatusLine,
  runStatusProvider,
  segmentColor,
  serializeStatusLineConfig,
  statusLineEntries,
  statusLinePrefsPatch,
  type StatusLineConfig,
  type StatusProviderCacheEntry,
  type StatusProviderConfig,
  type StatusProviderRunContext,
} from './statusline-config.js'

describe('catalog 与 id 规范化', () => {
  test('内置段齐全且对齐 StatusBar', () => {
    expect(STATUS_SEGMENTS.map((segment) => segment.id)).toEqual([
      'turn',
      'model',
      'queued',
      'effort',
      'cache',
      'tokens',
      'cost',
      'mode',
      'policy',
      'git',
      'background',
      'ctx',
      'cwd',
      'session',
      'scheduled',
      'chip',
    ])
    expect(DEFAULT_HIDDEN_SEGMENTS).toEqual(['effort', 'tokens', 'mode', 'session'])
    expect(STATUS_SEGMENT_ALIASES['context']).toBe('ctx')
    expect(STATUS_SEGMENT_ALIASES['queue']).toBe('queued')
    expect(STATUS_SEGMENT_ALIASES['status']).toBe('turn')
    for (const segment of STATUS_SEGMENTS) {
      expect(segment.label).not.toBe('')
      expect(segment.description).not.toBe('')
    }
  })

  test('normalizeSegmentId 接受大小写/空白/别名，未知返回 null', () => {
    expect(normalizeSegmentId('context')).toBe('ctx')
    expect(normalizeSegmentId('  Queue ')).toBe('queued')
    expect(normalizeSegmentId('STATUS')).toBe('turn')
    expect(normalizeSegmentId('chip')).toBe('chip')
    expect(normalizeSegmentId('nope')).toBeNull()
    expect(normalizeSegmentId('')).toBeNull()
    expect(normalizeSegmentId(123)).toBeNull()
  })

  test('normalizeProviderId 只收合法 slug 且禁止撞内置段/别名', () => {
    expect(normalizeProviderId('MyCPU')).toBe('mycpu')
    expect(normalizeProviderId(' cpu-usage_2 ')).toBe('cpu-usage_2')
    for (const bad of ['1abc', 'bad id', 'bad.id', 'a'.repeat(25), 'status', 'context', 'turn', '', null, 5]) {
      expect(normalizeProviderId(bad)).toBeNull()
    }
  })
})

describe('normalizeStatusLineConfig / orderedSegments', () => {
  test('默认配置：全段顺序，默认隐藏 effort/tokens/mode/session', () => {
    const def = normalizeStatusLineConfig()
    expect(def.order).toEqual(STATUS_SEGMENTS.map((segment) => segment.id))
    expect(def.hidden).toEqual(DEFAULT_HIDDEN_SEGMENTS)
    expect(def.colors).toEqual({})
    expect(def.customProviders).toEqual([])
    expect(DEFAULT_STATUS_LINE_CONFIG).toEqual(def)
    expect(orderedSegments()).toEqual([
      'turn',
      'model',
      'queued',
      'cache',
      'cost',
      'policy',
      'git',
      'background',
      'ctx',
      'cwd',
      'scheduled',
      'chip',
    ])
    expect(orderedSegments({ hidden: [] })).toEqual(STATUS_SEGMENTS.map((segment) => segment.id))
  })

  test('显式 order 去重置前、别名归一、未知段忽略、缺失段追加；hidden/colors 校验', () => {
    const config: StatusLineConfig = {
      order: ['context', 'model', 'status', 'context', 'bogus', 'mycpu'],
      hidden: ['queue', 'tokens', 'effort', 'context', 'nope', 'queue'],
      colors: { context: '#abc', model: '#112233', mycpu: '#0f0', bogus: '#fff', turn: 'red' },
      customProviders: [
        {
          id: ' MyCPU ',
          label: ' CPU ',
          command: '  cpu_usage  ',
          args: ['-x', 5 as unknown as string, '--long'],
          shell: true,
          timeoutMs: 5000,
          cacheMs: 1000,
          maxBytes: 10,
          maxWidth: 4,
          prefix: 'CPU',
          color: '#f00',
        },
        { id: 'mycpu', command: 'dup' },
        { id: 'status', command: 'collision' },
        { id: 'bad id', command: 'x' },
        { id: 'nocmd' },
        { id: 'empty', command: '   ' },
      ] as unknown as StatusProviderConfig[],
    }
    const normalized = normalizeStatusLineConfig(config)
    expect(normalized.order.slice(0, 4)).toEqual(['ctx', 'model', 'turn', 'mycpu'])
    expect(normalized.order.length).toBe(STATUS_SEGMENTS.length + 1)
    expect(new Set(normalized.order).size).toBe(normalized.order.length)
    expect(normalized.order).toContain('cwd')
    expect(normalized.order).toContain('chip')
    expect(normalized.hidden).toEqual(['queued', 'tokens', 'effort', 'ctx'])
    expect(normalized.colors).toEqual({
      ctx: '#AABBCC',
      model: '#112233',
      mycpu: '#00FF00',
    })
    expect(normalized.customProviders).toHaveLength(1)
    const provider = normalized.customProviders[0]!
    expect(provider.id).toBe('mycpu')
    expect(provider.label).toBe('CPU')
    expect(provider.command).toBe('cpu_usage')
    expect(provider.args).toEqual(['-x', '--long'])
    expect(provider.shell).toBe(true)
    expect(provider.timeoutMs).toBe(5000)
    expect(provider.cacheMs).toBe(1000)
    expect(provider.maxBytes).toBe(10)
    expect(provider.maxWidth).toBe(4)
    expect(provider.prefix).toBe('CPU')
    expect(provider.color).toBe('#FF0000')

    expect(orderedSegments(config).slice(0, 3)).toEqual(['model', 'turn', 'mycpu'])
    expect(orderedSegments(config)).not.toContain('ctx')
    expect(orderedSegments({ order: ['context', 'model'], hidden: ['model'] }).slice(0, 2)).toEqual([
      'ctx',
      'turn',
    ])
  })

  test('坏输入回落默认；provider 数值夹到范围、颜色非法丢弃', () => {
    for (const bad of [undefined, null, [], 'x', 42, { order: 'nope', hidden: 5, colors: [], customProviders: {} }]) {
      expect(normalizeStatusLineConfig(bad)).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    }
    const provider = normalizeStatusProviderConfig({
      id: 'clampme',
      command: 'echo\t ok ',
      timeoutMs: 1,
      cacheMs: -5,
      maxBytes: 99999,
      maxWidth: 0,
      color: 'red',
    })
    expect(provider).not.toBeNull()
    expect(provider?.timeoutMs).toBe(10)
    expect(provider?.cacheMs).toBe(0)
    expect(provider?.maxBytes).toBe(8192)
    expect(provider?.maxWidth).toBe(1)
    expect(provider?.command).toBe('echo ok')
    expect(provider?.label).toBe('clampme')
    expect(provider?.color).toBeUndefined()
    expect(
      normalizeStatusProviderConfig({ id: 'x1', command: 'x', args: Array.from({ length: 40 }, (_, i) => `a${i}`) })?.args,
    ).toHaveLength(32)
  })

  test('segmentColor：配置 colors 优先于 provider 自带颜色，别名可用', () => {
    const config: StatusLineConfig = {
      colors: { context: '#abc', cpu: '#111111' },
      customProviders: [{ id: 'cpu', command: 'cpu', color: '#222222' }],
    }
    expect(segmentColor(config, 'ctx')).toBe('#AABBCC')
    expect(segmentColor({ colors: { context: '#abc' } }, 'context')).toBe('#AABBCC')
    expect(segmentColor(config, 'cpu')).toBe('#111111')
    expect(segmentColor({ customProviders: [{ id: 'cpu', command: 'cpu', color: '#222' }] }, 'cpu')).toBe(
      '#222222',
    )
    expect(segmentColor(config, 'nope')).toBeUndefined()
  })
})

describe('providerOutput', () => {
  test('默认剥 ANSI/控制符/BiDi 并压成单行', () => {
    expect(providerOutput('\x1b[31m红\x1b[0m\n行\u202e\x07')).toBe('红 行')
    expect(providerOutput(' a   b\t c \n ')).toBe('a b c')
    expect(providerOutput('')).toBe('')
    expect(providerOutput(' \x1b[0m\n\t ')).toBe('')
    expect(providerOutput(123 as unknown as string)).toBe('')
  })

  test('sanitize=false 保留转义序列，但仍折叠空白', () => {
    const raw = '\x1b[31mred\x1b[0m\n  x'
    const out = providerOutput(raw, { sanitize: false, maxWidth: 80 })
    expect(out).toContain('\x1b[31mred\x1b[0m')
    expect(out).toBe('\x1b[31mred\x1b[0m x')
  })

  test('UTF-8 字节上限与显示宽度上限分别截断加省略号', () => {
    expect(providerOutput('abcdefghij', { maxBytes: 8 })).toBe('abcde…')
    expect(providerOutput('你好世界', { maxBytes: 8 })).toBe('你…')
    const wide = providerOutput('你好世界', { maxWidth: 5 })
    expect(wide).toBe('你好…')
    expect(displayWidth(wide)).toBe(5)
    expect(providerOutput('abcdef', { maxWidth: 4 })).toBe('abc…')
    expect(providerOutput('abcdef', { maxBytes: 0 })).toBe('')
    expect(providerOutput('abcdef', { maxWidth: 0 })).toBe('')
    expect(providerOutput('abcdef', { maxBytes: Number.NaN })).toBe('abcdef')
  })
})

describe('runStatusProvider', () => {
  test('同步 runner：传上下文、清理输出、加 prefix', async () => {
    let received: StatusProviderRunContext | undefined
    const result = await runStatusProvider(
      { id: 'cpu', command: 'echo', args: ['hi'], prefix: 'CPU', maxWidth: 20 },
      {
        now: () => 1000,
        runner: (context) => {
          received = context
          return '\x1b[32m50%\x1b[0m\n'
        },
      },
    )
    expect(received?.id).toBe('cpu')
    expect(received?.command).toBe('echo')
    expect(received?.args).toEqual(['hi'])
    expect(received?.shell).toBe(false)
    expect(received?.timeoutMs).toBe(1500)
    expect(received?.maxBytes).toBe(512)
    expect(received?.maxWidth).toBe(20)
    expect(received?.prefix).toBe('CPU')
    expect(received?.config.command).toBe('echo')
    expect(result).toEqual({
      id: 'cpu',
      ok: true,
      text: 'CPU 50%',
      cached: false,
      elapsedMs: 0,
    })
  })

  test('异步 runner 成功；失败/抛错/非字符串返回空文本与错误标记', async () => {
    const ok = await runStatusProvider({ id: 'async', command: 'x' }, { runner: async () => 'ok' })
    expect(ok.ok).toBe(true)
    expect(ok.text).toBe('ok')
    expect(ok.elapsedMs).toBeGreaterThanOrEqual(0)

    const thrown = await runStatusProvider(
      { id: 'bad', command: 'x' },
      {
        runner: () => {
          throw new Error('\x1b[31mboom\x1b[0m\nfail')
        },
      },
    )
    expect(thrown.ok).toBe(false)
    expect(thrown.text).toBe('')
    expect(thrown.error).toBe('boom fail')

    const rejected = await runStatusProvider(
      { id: 'reject', command: 'x' },
      { runner: () => Promise.reject(new Error('nope')) },
    )
    expect(rejected.ok).toBe(false)
    expect(rejected.error).toBe('nope')

    const nonString = await runStatusProvider(
      { id: 'weird', command: 'x' },
      { runner: (() => 42) as unknown as () => string },
    )
    expect(nonString.ok).toBe(false)
    expect(nonString.text).toBe('')
    expect(nonString.error).toBe('invalid-output')
  })

  test('超时失败不阻塞；timeoutMs=0 立即超时；缺 runner / 非法配置', async () => {
    const started = Date.now()
    const timedOut = await runStatusProvider(
      { id: 'hang', command: 'sleep' },
      { runner: () => new Promise<string>(() => {}), timeoutMs: 5 },
    )
    expect(Date.now() - started).toBeLessThan(1000)
    expect(timedOut).toEqual({
      id: 'hang',
      ok: false,
      text: '',
      error: 'timeout',
      cached: false,
      elapsedMs: timedOut.elapsedMs,
    })
    expect(timedOut.elapsedMs).toBeGreaterThanOrEqual(0)

    let called = false
    const immediate = await runStatusProvider(
      { id: 'zero', command: 'x' },
      {
        timeoutMs: 0,
        runner: () => {
          called = true
          return 'never'
        },
      },
    )
    expect(immediate.ok).toBe(false)
    expect(immediate.error).toBe('timeout')
    expect(called).toBe(false)

    const noRunner = await runStatusProvider({ id: 'norun', command: 'x' })
    expect(noRunner.ok).toBe(false)
    expect(noRunner.text).toBe('')
    expect(noRunner.error).toBe('runner-unavailable')

    let invalidCalled = false
    const invalid = await runStatusProvider(
      { id: 'status', command: 'x' } as unknown as { id: string; command: string },
      {
        runner: () => {
          invalidCalled = true
          return 'x'
        },
      },
    )
    expect(invalid.ok).toBe(false)
    expect(invalid.error).toBe('invalid-provider')
    expect(invalidCalled).toBe(false)
    const invalidEmpty = await runStatusProvider({ id: 'ok', command: '   ' })
    expect(invalidEmpty.ok).toBe(false)
    expect(invalidEmpty.error).toBe('invalid-provider')
  })

  test('TTL 缓存命中/过期/失败也缓存，可按传入 map 与 now 控制', async () => {
    let current = 1000
    let calls = 0
    const cache = new Map<string, StatusProviderCacheEntry>()
    const provider = { id: 'cachetest', command: 'echo', cacheMs: 5000 }
    const runner = (): string => {
      calls += 1
      return `v${String(calls)}`
    }
    const first = await runStatusProvider(provider, {
      runner,
      cacheMs: 5000,
      now: () => current,
      cache,
    })
    expect(first.text).toBe('v1')
    expect(first.cached).toBe(false)
    expect(calls).toBe(1)

    current += 1000
    const second = await runStatusProvider(provider, {
      runner,
      cacheMs: 5000,
      now: () => current,
      cache,
    })
    expect(second.text).toBe('v1')
    expect(second.cached).toBe(true)
    expect(second.elapsedMs).toBe(0)
    expect(calls).toBe(1)

    current += 4000 // age === 5000 → 过期
    const third = await runStatusProvider(provider, {
      runner,
      cacheMs: 5000,
      now: () => current,
      cache,
    })
    expect(third.text).toBe('v2')
    expect(third.cached).toBe(false)
    expect(calls).toBe(2)

    // 失败结果也缓存，二次调用直接拿错误标记不打 runner
    const failCache = new Map<string, StatusProviderCacheEntry>()
    let failCalls = 0
    const failRunner = (): string => {
      failCalls += 1
      throw new Error('down')
    }
    const fail1 = await runStatusProvider(
      { id: 'failcache', command: 'x', cacheMs: 1000 },
      { runner: failRunner, now: () => 100, cache: failCache },
    )
    const fail2 = await runStatusProvider(
      { id: 'failcache', command: 'x', cacheMs: 1000 },
      { runner: failRunner, now: () => 200, cache: failCache },
    )
    expect(fail1).toMatchObject({ ok: false, text: '', error: 'down', cached: false })
    expect(fail2).toMatchObject({ ok: false, text: '', error: 'down', cached: true })
    expect(failCalls).toBe(1)
  })

  test('模块级缓存可清空', async () => {
    clearStatusProviderCache()
    let calls = 0
    const provider = { id: 'globalcache', command: 'x', cacheMs: 1000 }
    const runner = (): string => {
      calls += 1
      return `g${String(calls)}`
    }
    const first = await runStatusProvider(provider, { runner, now: () => 100 })
    const second = await runStatusProvider(provider, { runner, now: () => 100 })
    expect(first.cached).toBe(false)
    expect(second.cached).toBe(true)
    expect(calls).toBe(1)
    clearStatusProviderCache()
    const third = await runStatusProvider(provider, { runner, now: () => 100 })
    expect(third.cached).toBe(false)
    expect(third.text).toBe('g2')
    expect(calls).toBe(2)
    clearStatusProviderCache()
  })
})

describe('行拼装：statusLineEntries / renderStatusLine', () => {
  const values = {
    turn: '◐ 执行中',
    model: 'deepseek-chat',
    queued: '排队 1 条',
    effort: 'effort max',
    cache: '缓存 80%',
    tokens: 'tok 1k↑ 2k↓',
    cost: '≈¥0.12 峰',
    mode: '模式 执行',
    policy: '权限 自动',
    git: '⎇ main',
    background: '⚙ 后台 1',
    ctx: 'ctx 4.9%',
    cwd: 'dsc',
    session: '会话 abc12345',
    scheduled: '⏱ 2 计划',
    chip: '✓ sub1',
  }

  test('默认顺序拼成一行，隐藏段不出现', () => {
    const line = renderStatusLine({ values })
    expect(line).toBe(
      [
        '◐ 执行中',
        'deepseek-chat',
        '排队 1 条',
        '缓存 80%',
        '≈¥0.12 峰',
        '权限 自动',
        '⎇ main',
        '⚙ 后台 1',
        'ctx 4.9%',
        'dsc',
        '⏱ 2 计划',
        '✓ sub1',
      ].join(' · '),
    )
    expect(line).not.toContain('effort max')
    expect(line).not.toContain('tok 1k')
    expect(line).not.toContain('模式 执行')
    expect(line).not.toContain('会话 abc12345')
    expect(formatStatusLine({ values })).toBe(line)
    expect(renderStatusLine({ values: {} })).toBe('')
    expect(renderStatusLine({ values: { model: ' \x1b[31m \n ' } })).toBe('')
  })

  test('order/别名/hidden/colors 与条目颜色', () => {
    const config: StatusLineConfig = {
      order: ['context', 'model', 'turn', 'cpu'],
      hidden: ['git', 'ctx'],
      colors: { model: '#abc', cpu: '#0f0' },
      customProviders: [{ id: 'cpu', label: 'CPU', command: 'cpu', color: '#f00' }],
    }
    const entries = statusLineEntries({
      config,
      values: { turn: '◐ 空闲', model: '\x1b[31mm\x1b[0m\n', ctx: 'ctx 4.9%' },
      providerOutputs: { cpu: '12%' },
    })
    expect(entries.map((entry) => entry.id)).toEqual(['model', 'turn', 'cpu'])
    expect(entries.map((entry) => entry.text)).toEqual(['m', '◐ 空闲', '12%'])
    expect(entries[0]?.color).toBe('#AABBCC')
    expect(entries[2]?.color).toBe('#00FF00')
    expect(entries[2]?.priority).toBe(CUSTOM_SEGMENT_PRIORITY)
    expect(renderStatusLine({ config, values: { turn: '◐ 空闲', model: 'm' }, providerOutputs: { cpu: '12%' } })).toBe(
      'm · ◐ 空闲 · 12%',
    )
    expect(renderStatusLine({ values: { model: 'm', turn: '◐' }, separator: ' | ', config: { order: ['turn', 'model'] } })).toBe(
      '◐ | m',
    )
  })

  test('宽度不足按优先级整段丢弃，仅剩一段超宽才截断', () => {
    const config: StatusLineConfig = { order: ['turn', 'model', 'cwd'], hidden: [] }
    const values = { turn: '执行', model: 'm', cwd: '/a/b' }
    expect(renderStatusLine({ config, values, width: 15 })).toBe('执行 · m · /a/b')
    expect(renderStatusLine({ config, values, width: 11 })).toBe('执行 · m')
    expect(renderStatusLine({ config, values, width: 8 })).toBe('执行 · m')
    expect(renderStatusLine({ config, values, width: 7 })).toBe('执行')
    expect(renderStatusLine({ config, values, width: 3 })).toBe('执…')
    expect(renderStatusLine({ config, values, width: 0 })).toBe('')
  })
})

describe('TUI 偏好持久化 helper', () => {
  const config: StatusLineConfig = {
    order: ['context', 'model'],
    hidden: ['ctx'],
    colors: { model: '#abc' },
    customProviders: [{ id: 'cpu', command: 'cpu', args: ['-a'] }],
  }

  test('serialize → parse 往返幂等且带末尾换行', () => {
    const text = serializeStatusLineConfig(config)
    expect(text.endsWith('\n')).toBe(true)
    const parsed = parseStatusLineConfig(text)
    expect(parsed).toEqual(normalizeStatusLineConfig(config))
    expect(serializeStatusLineConfig(parsed)).toBe(text)
    expect(deserializeStatusLineConfig(parsed)).toEqual(parsed)
    expect(deserializeStatusLineConfig(text)).toEqual(parsed)
  })

  test('坏档/空串回落默认，不抛异常', () => {
    expect(parseStatusLineConfig('{bad')).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    expect(parseStatusLineConfig('')).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    expect(parseStatusLineConfig(null)).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    expect(parseStatusLineConfig(undefined)).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    expect(parseStatusLineConfig([])).toEqual(DEFAULT_STATUS_LINE_CONFIG)
  })

  test('statusLinePrefsPatch / readStatusLinePrefs', () => {
    const patch = statusLinePrefsPatch(config)
    expect(Object.keys(patch)).toEqual(['statusLine'])
    expect(typeof patch.statusLine).toBe('string')
    expect(readStatusLinePrefs({ statusLine: patch.statusLine, other: 1 })).toEqual(
      normalizeStatusLineConfig(config),
    )
    expect(readStatusLinePrefs({ statusLine: '{bad' })).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    expect(readStatusLinePrefs({})).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    expect(readStatusLinePrefs(null)).toEqual(DEFAULT_STATUS_LINE_CONFIG)
    expect(readStatusLinePrefs('nope')).toEqual(DEFAULT_STATUS_LINE_CONFIG)
  })
})
