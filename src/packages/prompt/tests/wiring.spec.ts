/**
 * prompt 装配面（`packages/prompt/index.ts`）：系统提示分段注册 / 骨架过滤 / 命名投影链 /
 * 环境快照与上报台账。
 *
 * 假 ctx 只提供 llm / skills / session / emit，`apply` 是真的；提示词拼装走真实的
 * `session-core/prompt`，因此 AGENTS.md 与预算口径也是真的（临时目录里写文件）。
 * `DSC_HOME` 在任何 import 之前指进临时目录。
 *
 * @module dsc/packages/prompt/tests/wiring.spec
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test, vi } from 'vitest'
import { CONTEXT_INJECTION_KINDS } from '@pneuma/runtime/contract.js'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-prompt-wiring-'))
process.env['DSC_HOME'] = HOME
const ROOT = mkdtempSync(join(tmpdir(), 'dsc-prompt-cwd-'))

type PromptModule = typeof import('../index.js')
const promptPlugin: PromptModule['promptPlugin'] = (await import('../index.js')).promptPlugin

afterAll(() => {
  delete process.env['DSC_HOME']
  rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/** 一条消息（内容形状由用例自己决定）。 */
type Message = { role: string; content: unknown; [key: string]: unknown }

/** rewrite 的上报条目。 */
interface InjectionReport {
  kind: string
  source: string
  where: string
  chars: number
  preview: string
}

/** 最小假会话：env-facts 的 hash 去重与批量落点状态都要真读真写。 */
interface FakeSession {
  meta: { id: string; cwd: string }
  state(id: string): { hash?: string; text?: string; keys?: string[] } | undefined
  appendState(id: string, payload: { hash?: string; text?: string; keys?: string[] }): void
}

interface PromptService {
  register(
    id: string,
    text: (scope?: unknown) => string,
    options?: { order?: number; block?: 'agents-md' },
  ): () => void
  registerEnvFacts(id: string, fn: (session?: unknown) => string): () => void
  registerProjection(
    id: string,
    fn: (messages: Message[], session?: unknown, report?: (view: InjectionReport) => void) => Message[],
    options?: { order?: number },
  ): () => void
  sections(scope?: unknown): Array<{ id: string; text: string; from?: string; chars?: number }>
  registerSkeletonFilter(id: string, fn: (ids: readonly string[], scope?: unknown) => readonly string[]): () => void
  systemPrompt(cwd: string, scope?: unknown): string
  systemPromptParts(cwd: string, scope?: unknown): { text: string; sections: Array<{ id: string; from?: string }> }
  rewrite(
    messages: Message[],
    session?: unknown,
    report?: (view: InjectionReport) => void,
  ): Message[]
}

interface Harness {
  service: PromptService
  notices: string[]
}

/** 假 ctx 真 apply。worldState=true 时 `ctx.get('worldState')` 有值（走 world-state 的尾部快照口径）。 */
function fakeCtx(
  options: {
    passed?: Record<string, unknown>
    modalities?: string[]
    session?: FakeSession
    worldState?: boolean | { isActive?: (sessionId: string) => boolean }
    gate?: { usedTokens: number; windowTokens: number }
  } = {},
): Harness {
  const notices: string[] = []
  const services = new Map<string, unknown>()
  const session =
    options.session ??
    ({
      meta: { id: 'sess-1', cwd: ROOT },
      state: () => undefined,
      appendState: () => undefined,
    } satisfies FakeSession)
  const ctx = {
    llm: { model: 'dsc-model', provider: 'deepseek', inputModalities: options.modalities ?? [] },
    skills: { catalogText: () => '<available_skills>demo</available_skills>' },
    session: { current: () => session },
    get(name: string) {
      if (name === 'worldState') {
        if (options.worldState === true) return {}
        if (typeof options.worldState === 'object') return options.worldState
        return undefined
      }
      if (name === 'compact' && options.gate !== undefined) {
        return { contextGate: () => options.gate }
      }
      return undefined
    },
    provide(name: string, value: unknown) {
      services.set(name, value)
    },
    emit(name: string, payload?: unknown) {
      if (name === 'dsc/notice') notices.push(String(payload))
    },
  }
  promptPlugin.apply(ctx as never, options.passed as never)
  return { service: services.get('prompt') as PromptService, notices }
}

/** 一个会记账的假会话。 */
function recordingSession(id: string, cwd = ROOT): { session: FakeSession; states: Array<{ id: string; payload: unknown }> } {
  const map = new Map<string, unknown>()
  const states: Array<{ id: string; payload: unknown }> = []
  return {
    states,
    session: {
      meta: { id, cwd },
      state: (key) => map.get(key) as { hash?: string; text?: string; keys?: string[] } | undefined,
      appendState: (key, payload) => {
        map.set(key, payload)
        states.push({ id: key, payload })
      },
    },
  }
}

/**
 * 用「已经落盘的会话状态」造一个**新进程里的会话**：只读得到旧状态，写走自己的账本。
 * 用来验「日志原文 + 命名投影」可复算：换插件实例重放同一份历史，输出要逐字节相同。
 */
function resumedSession(
  id: string,
  persisted: ReadonlyMap<string, unknown>,
  cwd = ROOT,
): { session: FakeSession; states: Array<{ id: string; payload: unknown }> } {
  const map = new Map(persisted)
  const states: Array<{ id: string; payload: unknown }> = []
  return {
    states,
    session: {
      meta: { id, cwd },
      state: (key) => map.get(key) as { hash?: string; text?: string; keys?: string[] } | undefined,
      appendState: (key, payload) => {
        map.set(key, payload)
        states.push({ id: key, payload })
      },
    },
  }
}

/** 造一个 cwd 并写入 AGENTS.md。 */
function projectWithInstructions(body: string, name = 'proj'): string {
  const dir = join(ROOT, `${name}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'AGENTS.md'), body, 'utf8')
  return dir
}

describe('系统提示分段', () => {
  test('核心段 + 插件段 + 模型信息都在；退订只撤自己那份，重复注册后者顶前者', () => {
    const h = fakeCtx()
    const dir = projectWithInstructions('项目规则一句话', 'register')
    const off = h.service.register('demo', () => '来自插件的一段', { order: 300 })
    const parts = h.service.systemPromptParts(dir)
    const ids = parts.sections.map((section) => section.id)
    expect(ids).toEqual(expect.arrayContaining(['identity', 'behavior', 'tool-rules', 'demo', 'instructions', 'skills', 'model']))
    expect(parts.text).toContain('来自插件的一段')
    expect(parts.text).toContain('项目规则一句话')
    expect(parts.text).toContain('当前模型：dsc-model（provider deepseek）')
    expect(parts.text).toContain('<available_skills>demo</available_skills>')
    expect(parts.sections.find((section) => section.id === 'demo')?.from).toBe('plugin:demo')

    const offLate = h.service.register('demo', () => '后来那段')
    off()
    expect(h.service.systemPrompt(dir)).toContain('后来那段')
    expect(h.service.systemPrompt(dir)).not.toContain('来自插件的一段')
    offLate()
    expect(h.service.systemPrompt(dir)).not.toContain('后来那段')
  })

  test('段正文抛错只跳过这一段；scope.cwd 决定读哪份 AGENTS.md', () => {
    const h = fakeCtx()
    const dirA = projectWithInstructions('A 的规则', 'scope-a')
    const dirB = projectWithInstructions('B 的规则', 'scope-b')
    h.service.register('boom', () => {
      throw new Error('炸了')
    })
    expect(h.service.systemPrompt(dirA)).toContain('A 的规则')
    expect(h.service.systemPrompt(dirA, { cwd: dirB })).toContain('B 的规则')
    // sections(scope) 也把 scope 原样交给段取词函数
    h.service.register('scoped', (scope) => `cwd:${(scope as { cwd?: string } | undefined)?.cwd ?? 'none'}`)
    expect(h.service.sections({ cwd: 'C:/scope' }).find((section) => section.id === 'scoped')?.text).toBe('cwd:C:/scope')
  })

  test('块归并：agents-md 段并进指令块，不单独成段', () => {
    const h = fakeCtx()
    const dir = projectWithInstructions('项目规则', 'block')
    h.service.register('memory', () => '记忆索引正文', { block: 'agents-md' })
    const parts = h.service.systemPromptParts(dir)
    expect(parts.text).toContain('长期记忆索引')
    expect(parts.text).toContain('记忆索引正文')
    expect(parts.sections.some((section) => section.id === 'memory')).toBe(false)
    expect(parts.sections.some((section) => section.id === 'instructions')).toBe(true)
  })

  test('骨架过滤：留哪些段；过滤器抛错当它不存在并说明', () => {
    const h = fakeCtx()
    const dir = projectWithInstructions('规则', 'filter')
    h.service.registerSkeletonFilter('minimal', (ids) => ids.filter((id) => id === 'identity' || id === 'model'))
    expect(h.service.systemPromptParts(dir).sections.map((section) => section.id)).toEqual(['identity', 'model'])

    h.service.registerSkeletonFilter('boom', () => {
      throw new Error('取舍炸了')
    })
    const parts = h.service.systemPromptParts(dir)
    // 崩掉的那一位当不存在：前一位的取舍结果原样保留。
    expect(parts.sections.map((section) => section.id)).toEqual(['identity', 'model'])
    expect(h.notices.at(-1)).toContain('提示词段取舍 boom 这轮没跑成')
  })

  test('指令预算：配置夹在 4k~200k，超长文件只留头尾', () => {
    const tight = fakeCtx({ passed: { instructionBudget: 1 } })
    const dir = projectWithInstructions('y'.repeat(5000), 'budget')
    expect(tight.service.systemPrompt(dir)).toContain('过长，中间省略')

    const roomy = fakeCtx({ passed: { instructionBudget: 999_999 } })
    const text = roomy.service.systemPrompt(dir)
    expect(text).toContain('y'.repeat(5000))
    expect(text).not.toContain('过长，中间省略')
  })
})

describe('命名投影链', () => {
  test('内核保留名不许顶掉；自定义投影按 order 跑，崩了只跳过并说一声', () => {
    const h = fakeCtx()
    expect(() => h.service.registerProjection('fold-system', (messages) => messages)).toThrow('内核保留的')
    expect(() => h.service.registerProjection('drop-images', (messages) => messages)).toThrow('内核保留的')

    const off = h.service.registerProjection('marker', (messages) =>
      messages.map((message) => ({ ...message, content: `${String(message.content)}|marker` })),
    { order: 100 })
    const messages: Message[] = [{ role: 'user', content: '你好' }]
    const out = h.service.rewrite(messages)
    expect(out[0]?.content).toBe('你好|marker')
    // env-facts 永远追加在末尾（order 600）。
    expect(out.at(-1)).toMatchObject({ role: 'user' })
    expect(String(out.at(-1)?.content)).toContain('环境事实：')

    off()
    h.service.registerProjection('boom', () => {
      throw new Error('投影炸了')
    })
    expect(h.service.rewrite(messages)[0]?.content).toBe('你好')
    expect(h.notices.at(-1)).toContain('投影 boom 这轮没跑成')
  })

  test('fold-system：多条 system 并进头部；tool-result-prune 切掉超长工具结果', () => {
    const h = fakeCtx()
    const folded = h.service.rewrite([
      { role: 'system', content: 'A' },
      { role: 'system', content: 'B' },
      { role: 'user', content: '问' },
    ])
    expect(folded[0]).toMatchObject({ role: 'system', content: 'A\n\nB' })
    expect(folded.filter((message) => message.role === 'system')).toHaveLength(1)

    // P2a 起是批量落点：单条候选自己就得能省出阈值（16K 字符）才会当场切。
    // 9K 的正文切开只省约 3.8K，不够一批——那正是这一轮要的语义，所以这里用 30K。
    const long = 'x'.repeat(30_000)
    const recent = Array.from({ length: 4 }, () => ({ role: 'tool', content: '最近的结果' }))
    const pruned = h.service.rewrite([{ role: 'tool', content: long }, ...recent])
    expect(String(pruned[0]?.content)).toContain('省掉了')
    expect(String(pruned[0]?.content).length).toBeLessThan(long.length)
  })

  test('tool-result-prune 批量落点：同一份历史投影两次逐字节相同（invariant 的二次派生）', () => {
    const h = fakeCtx()
    const long = 'x'.repeat(30_000)
    const recent = Array.from({ length: 4 }, () => ({ role: 'tool', content: '最近的结果' }))
    const messages: Message[] = [{ role: 'tool', content: long }, ...recent]
    const first = h.service.rewrite(messages)
    const second = h.service.rewrite(messages)
    // 第二次进来时 key 已在粘性集合里：输出必须与第一次逐字节相同，否则 invariant 每轮误报。
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  test('批量决定落会话状态：新进程读回同一份状态，投影输出逐字节相同', () => {
    // 一份同时触发两条批量的历史：1 条超长工具结果（单条就够 16K 字符），4 条带图的
    // 工具结果（工具图预算 2 张 → 前两张是候选，凑够 2 张一批）。
    const imageTool = (n: number): Message => ({
      role: 'tool',
      content: [
        { type: 'text', text: `屏幕截图 ${String(n)}` },
        { type: 'image_url', image_url: { url: `data:image/png;base64,IMG${String(n)}` } },
      ],
    })
    const messages: Message[] = [
      { role: 'tool', content: 'x'.repeat(30_000) },
      ...Array.from({ length: 4 }, (_, index) => imageTool(index)),
    ]

    // 「进程 A」：真会话，批量决定写进会话状态。
    const first = recordingSession('sess-batch')
    const pluginA = fakeCtx({ session: first.session })
    const outputA = pluginA.service.rewrite(messages, first.session)
    // 两条批量都真的推进了，并且都落了状态。
    const pruneState = first.states.filter((entry) => entry.id === 'tool-result-prune-batch').at(-1)
    const imageState = first.states.filter((entry) => entry.id === 'image-diet-batch').at(-1)
    expect((pruneState?.payload as { keys?: string[] }).keys).toHaveLength(1)
    expect((imageState?.payload as { keys?: string[] }).keys).toHaveLength(2)
    expect(JSON.stringify(outputA)).toContain('省掉了')

    // 「进程 B」：新插件实例，只拿到落盘状态；同一份历史重放。
    const persisted = new Map<string, unknown>()
    for (const entry of first.states) persisted.set(entry.id, entry.payload)
    const resumed = resumedSession('sess-batch', persisted)
    const pluginB = fakeCtx({ session: resumed.session })
    const outputB = pluginB.service.rewrite(messages, resumed.session)

    expect(JSON.stringify(outputB)).toBe(JSON.stringify(outputA))
    // 状态已经够了，新进程不该再写一条（hash 去重）。
    expect(resumed.states).toHaveLength(0)
  })

  test('历史压缩变短：旧批量集合作废并写回空集合，重发的同 url 图不被误卸', () => {
    const first = recordingSession('sess-shrink')
    // 声明图片能力：否则 drop-images（900）会把图全剥，看不到 image-diet 的决定。
    const plugin = fakeCtx({ session: first.session, modalities: ['text', 'image'] })
    const imageTool = (imageUrl: string): Message => ({
      role: 'tool',
      content: [
        { type: 'text', text: '屏幕截图' },
        { type: 'image_url', image_url: { url: imageUrl } },
      ],
    })
    const urlA = 'data:image/png;base64,IMG-A'
    // 4 条工具图：工具图预算 2 张 → 前两张凑一批卸掉，state 记下「做决定时 4 条消息」。
    plugin.service.rewrite(
      [imageTool(urlA), imageTool('data:image/png;base64,IMG-B'), imageTool('data:image/png;base64,IMG-C'), imageTool('data:image/png;base64,IMG-D')],
      first.session,
    )
    const stored = first.states.filter((entry) => entry.id === 'image-diet-batch').at(-1)?.payload as
      | { length?: number; keys?: string[] }
      | undefined
    expect(stored?.keys).toHaveLength(2)
    expect(stored?.length).toBe(4)

    // 压缩：历史缩成 2 条，旧图所在消息整条没了；用户又贴回同一张图（当前位置 1，只出现一次）。
    const compacted: Message[] = [
      { role: 'assistant', content: '（压缩摘要）' },
      { role: 'user', content: [{ type: 'text', text: '又贴一次' }, { type: 'image_url', image_url: { url: urlA } }] },
    ]
    const after = plugin.service.rewrite(compacted, first.session)
    // 变短那一轮不卸新图：它按预算该留，不能被旧 hash 兜底带走。
    const images = after.flatMap((message) =>
      Array.isArray(message.content) ? message.content.filter((part) => (part as { type?: string }).type === 'image_url') : [],
    )
    expect(images).toHaveLength(1)
    // 作废后的空集合写回状态（长度 = 本轮的 2），下一轮历史变长也不会让旧决定复活。
    const rewritten = first.states.filter((entry) => entry.id === 'image-diet-batch').at(-1)?.payload as
      | { length?: number; keys?: string[] }
      | undefined
    expect(rewritten?.keys).toHaveLength(0)
    expect(rewritten?.length).toBe(2)
  })

  test('drop-images：模型不声明图片输入时换成一句说明；声明了原样保留', () => {
    const image: Message = { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }
    const blind = fakeCtx({ modalities: [] })
    const dropped = blind.service.rewrite([{ ...image }])
    expect(dropped[0]?.content).toEqual([{ type: 'text', text: '看图\n（当前模型没有声明照片输入能力，图像没有随请求发送）' }])

    const sighted = fakeCtx({ modalities: ['text', 'image'] })
    const kept = sighted.service.rewrite([{ ...image }])
    expect(Array.isArray(kept[0]?.content)).toBe(true)
    expect((kept[0]?.content as Array<{ type: string }>).some((part) => part.type === 'image_url')).toBe(true)
  })
})

describe('环境快照与上报台账', () => {
  test('片段按登记顺序拼进快照，落状态条目；同一份环境不重复上报', () => {
    const { session, states } = recordingSession('sess-env')
    const h = fakeCtx({ session })
    h.service.registerEnvFacts('mode', () => '当前模式：plan')
    h.service.registerEnvFacts('sandbox', () => '沙箱：workspace-write')
    h.service.registerEnvFacts('boom', () => {
      throw new Error('片段炸了')
    })

    const reports: InjectionReport[] = []
    const out = h.service.rewrite([{ role: 'user', content: '开始' }], session, (view) => reports.push(view))
    const snapshot = String(out.at(-1)?.content)
    expect(snapshot).toContain('环境事实：')
    expect(snapshot).toContain('当前模式：plan')
    expect(snapshot).toContain('沙箱：workspace-write')
    expect(snapshot).toContain('本条是程序在每次请求时自动附上的当前环境快照')
    expect(snapshot).not.toContain('片段炸了')
    expect(states.some((entry) => entry.id === 'env-facts')).toBe(true)

    expect(reports.map((report) => report.kind)).toEqual(
      expect.arrayContaining([CONTEXT_INJECTION_KINDS.envFacts, 'mode', 'sandbox']),
    )
    expect(reports[0]).toMatchObject({ source: 'env-facts', where: 'user-tail' })
    expect(reports[0]!.chars).toBeGreaterThan(0)
    expect(reports[0]!.preview.length).toBeGreaterThan(0)

    // 同一份环境再跑一遍：注入照发（快照仍在），但不再新增上报卡。
    const before = reports.length
    const again = h.service.rewrite([{ role: 'user', content: '继续' }], session, (view) => reports.push(view))
    expect(again).toHaveLength(2)
    expect(reports).toHaveLength(before)
  })

  test('envRefreshMs > 0：环境没变且没到点就整条不发', () => {
    const { session } = recordingSession('sess-refresh')
    const h = fakeCtx({ passed: { envRefreshMs: 60_000 }, session })
    const first = h.service.rewrite([{ role: 'user', content: '一' }], session)
    expect(first).toHaveLength(2)

    const secondMessages: Message[] = [{ role: 'user', content: '二' }]
    const second = h.service.rewrite(secondMessages, session)
    // 没追加环境快照（前面 image-diet 会换一层数组，所以按长度与内容断言）。
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ role: 'user', content: '二' })
  })

  test('reasoning-replay 投影：缺省 last-turn 剥掉旧回合思考，环境变量可切回 all', () => {
    const { session } = recordingSession('sess-reasoning')
    const h = fakeCtx({ session })
    const messages: Message[] = [
      { role: 'user', content: '一' },
      { role: 'assistant', content: '答一', reasoning_content: '旧思考' },
      { role: 'user', content: '二' },
      { role: 'assistant', content: '答二', reasoning_content: '本轮思考' },
    ]
    const out = h.service.rewrite(messages, session)
    expect(out[1]?.['reasoning_content']).toBeUndefined()
    expect(out[3]?.['reasoning_content']).toBe('本轮思考')

    const previous = process.env['DSC_REASONING_REPLAY']
    process.env['DSC_REASONING_REPLAY'] = 'all'
    try {
      const all = h.service.rewrite(messages, session)
      expect(all[1]?.['reasoning_content']).toBe('旧思考')
    } finally {
      if (previous === undefined) delete process.env['DSC_REASONING_REPLAY']
      else process.env['DSC_REASONING_REPLAY'] = previous
    }
  })

  test('world-state 尾部快照：只有秒级时钟在变时，不重复上报注入卡、不重复写状态条目', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-21T09:00:00Z'))
      const { session, states } = recordingSession('sess-env-clock')
      const h = fakeCtx({ session, worldState: true })
      h.service.registerEnvFacts('mode', () => '当前模式：执行')

      const reports: InjectionReport[] = []
      const first = h.service.rewrite([{ role: 'user', content: '开始' }], session, (view) => reports.push(view))
      expect(String(first.at(-1)?.content)).toContain('当前时间：')
      expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.envFacts)).toHaveLength(1)

      vi.setSystemTime(new Date('2026-12-21T09:00:05Z'))
      const second = h.service.rewrite([{ role: 'user', content: '继续' }], session, (view) => reports.push(view))
      const secondSnapshot = String(second.at(-1)?.content)
      // 注入照发，且带的是最新时钟
      expect(secondSnapshot).toContain('2026-12-21')
      expect(secondSnapshot).not.toBe(String(first.at(-1)?.content))
      // 只有时钟变了：整段快照不再新增上报卡，状态条目也不新增
      expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.envFacts)).toHaveLength(1)
      expect(states.filter((entry) => entry.id === 'env-facts')).toHaveLength(1)

      // 真正变化（片段文本变了）仍然上报
      h.service.registerEnvFacts('mode', () => '当前模式：plan')
      vi.setSystemTime(new Date('2026-12-21T09:00:10Z'))
      h.service.rewrite([{ role: 'user', content: '切计划' }], session, (view) => reports.push(view))
      expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.envFacts)).toHaveLength(2)
      expect(states.filter((entry) => entry.id === 'env-facts')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('world-state 尾部快照 + envRefreshMs > 0：只有时钟变化仍按未变跳过注入', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-21T09:00:00Z'))
      const { session } = recordingSession('sess-env-clock-refresh')
      const h = fakeCtx({ session, worldState: true, passed: { envRefreshMs: 60_000 } })
      expect(h.service.rewrite([{ role: 'user', content: '一' }], session)).toHaveLength(2)

      vi.setSystemTime(new Date('2026-12-21T09:00:05Z'))
      const second = h.service.rewrite([{ role: 'user', content: '二' }], session)
      expect(second).toHaveLength(1)
      expect(second[0]).toMatchObject({ role: 'user', content: '二' })
    } finally {
      vi.useRealTimers()
    }
  })

  test('退订片段后快照里不再出现它', () => {
    const { session } = recordingSession('sess-off')
    const h = fakeCtx({ session })
    const off = h.service.registerEnvFacts('mode', () => '当前模式：plan')
    expect(String(h.service.rewrite([{ role: 'user', content: 'x' }], session).at(-1)?.content)).toContain('当前模式：plan')
    off()
    expect(String(h.service.rewrite([{ role: 'user', content: 'y' }], session).at(-1)?.content)).not.toContain('当前模式：plan')
  })
})

describe('world-state 按会话 opt-out', () => {
  test('isActive=false：系统提示保留模型/技能/指令，env-facts 回落旧环境快照', () => {
    mkdirSync(join(ROOT, 'optout-proj'), { recursive: true })
    writeFileSync(join(ROOT, 'optout-proj', 'AGENTS.md'), '# 项目说明\nopt-out 也要读指令\n', 'utf8')
    const { session } = recordingSession('sess-optout', join(ROOT, 'optout-proj'))
    const h = fakeCtx({ session, worldState: { isActive: () => false } })

    const parts = h.service.systemPromptParts(join(ROOT, 'optout-proj'), { sessionId: session.meta.id })
    expect(parts.text).toContain('opt-out 也要读指令')
    expect(parts.text).toContain('<available_skills>demo</available_skills>')
    expect(parts.text).toContain('当前模型：dsc-model（provider deepseek）')

    const out = h.service.rewrite([{ role: 'user', content: '你好' }], session)
    const tail = String(out.at(-1)?.content)
    expect(tail).toContain('环境事实：')
    expect(tail).toContain('今天：')
    expect(tail).not.toContain('当前时间：')
  })

  test('isActive=true 时系统提示只留稳定段，不含指令/技能/模型', () => {
    mkdirSync(join(ROOT, 'active-proj'), { recursive: true })
    writeFileSync(join(ROOT, 'active-proj', 'AGENTS.md'), '# 项目说明\nactive 时指令进 history 段\n', 'utf8')
    const { session } = recordingSession('sess-active', join(ROOT, 'active-proj'))
    const h = fakeCtx({ session, worldState: { isActive: () => true } })

    const parts = h.service.systemPromptParts(join(ROOT, 'active-proj'), { sessionId: session.meta.id })
    expect(parts.text).not.toContain('active 时指令进 history 段')
    expect(parts.text).not.toContain('<available_skills>demo</available_skills>')
    expect(parts.text).not.toContain('当前模型：dsc-model')
  })
})

describe('context-budget 用量提醒', () => {
  test('75%/90% 滞回：各报一次、同档不重复、回落重置后可再报，档位变化即使百分比取整相同也重报', () => {
    expect(CONTEXT_INJECTION_KINDS.contextBudget).toBe('context-budget')
    const { session } = recordingSession('sess-budget')
    const gate = { usedTokens: 0, windowTokens: 1000 }
    const h = fakeCtx({ session, gate })
    const reports: InjectionReport[] = []
    const run = (used: number): Message[] => {
      gate.usedTokens = used
      return h.service.rewrite([{ role: 'user', content: `步 ${String(used)}` }], session, (view) => reports.push(view))
    }
    const budgetMessages = (out: Message[]): Message[] =>
      out.filter((message) => String(message.content).includes('（提醒：上下文已用约'))

    // 低负载（50%）：不提醒
    expect(budgetMessages(run(500))).toHaveLength(0)
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(0)

    // 越过 75%：提醒一次并上报一张卡
    const at76 = budgetMessages(run(760))
    expect(at76).toHaveLength(1)
    expect(String(at76[0]?.content)).toContain('约 76%')
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(1)
    expect(reports.at(-1)).toMatchObject({
      kind: CONTEXT_INJECTION_KINDS.contextBudget,
      source: 'context-budget',
      where: 'user-tail',
    })

    // 同档（仍 ≥75% 且 <90%）：不重复提醒
    expect(budgetMessages(run(800))).toHaveLength(0)
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(1)

    // 越过 90%：再提醒一次
    const at91 = budgetMessages(run(910))
    expect(at91).toHaveLength(1)
    expect(String(at91[0]?.content)).toContain('约 91%')
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(2)

    // 回落到阈值以下：重置档位，不提醒
    expect(budgetMessages(run(600))).toHaveLength(0)

    // 回到 75% 档（与首次 76% 时正文取整相同）：去掉旧台账后应当重新提醒并上报
    const again = budgetMessages(run(760))
    expect(again).toHaveLength(1)
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(3)

    // 同一取整百分比（90%）跨档位：先回落重置，band 1（89.6%）→ band 2（90.4%）仍要上报
    expect(budgetMessages(run(600))).toHaveLength(0)
    const band1At90 = budgetMessages(run(896))
    expect(band1At90).toHaveLength(1)
    expect(String(band1At90[0]?.content)).toContain('约 90%')
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(4)
    const band2At90 = budgetMessages(run(904))
    expect(band2At90).toHaveLength(1)
    expect(String(band2At90[0]?.content)).toContain('约 90%')
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(5)

    // 2→1→2：不从 90% 回落到底、只降到 75% 档，再越回 90% 也要重新提醒（忘掉 90% 台账）
    expect(budgetMessages(run(800))).toHaveLength(0)
    const backTo90 = budgetMessages(run(910))
    expect(backTo90).toHaveLength(1)
    expect(String(backTo90[0]?.content)).toContain('约 91%')
    expect(reports.filter((report) => report.kind === CONTEXT_INJECTION_KINDS.contextBudget)).toHaveLength(6)
  })
})
