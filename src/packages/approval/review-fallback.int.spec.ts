/**
 * 审阅者（AI 复核 / auto-review）的结局、判官看见的历史与失败策略（integration 层，原
 * `scripts/approval-review-fallback-test.mjs`）。
 *
 * 对齐 dsh 的自动审查后，这一层钉的是「谁被放行、谁被拒、拒的理由」：
 *
 *   ① **结局**：allow 直接过；deny 弹一次人工卡；协议错/网络错/中止一律按审查失败**直接拒绝**，
 *      不询问用户、不回落权限档，也不重试。
 *   ② **输入**：判官看见固定 REVIEW_POLICY、环境快照、完整保留历史（不裁剪、不截断、不压缩）
 *      与来源角色，最后一条是待审调用。
 *   ③ **范围**：读工具也逐次审查；外层 run_code 不单独审；本人审阅时完全不叫判官。
 *
 * ## 为什么每条用例自己起一只内核
 *
 * 判官的应答由 `fakeLLM` 的剧本按**请求序号**发放；一只内核跑多条不同应答的用例，
 * 顺序错一位就会把「判官说 allow」测成「判官说 deny」。所以每条用例自带剧本、自带内核，
 * 重试（integration 层 `retry: 1`）也不会串味。代价是每条多约 1 秒装配。
 *
 * 判官本身是一个**模型请求**：`fakeLLM` 只回它，`llm.bodies` 就是判官真正看到的输入。
 *
 * ## 隔离
 *
 * HOME 由 integration 层提供；`plugins.json` 每条用例重写（沙箱关、标题插件关、审批卡
 * 超时压到 10 秒），会话落盘与判官用量都写在临时 `DSC_HOME` 里。
 *
 * @module dsc/packages/approval/review-fallback.int.spec
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { DSC_HOME } from '@pneuma/runtime/core/path-policy.js'
import { bootKernel, fakeLLM, readSessionJsonl, type BootedKernel, type FakeLLM } from '../../../tests/harness.js'

/** 本文件的工作目录：每只内核都在这下面新建会话。 */
const WORK = join(DSC_HOME, '..', 'review-ws')
/** 工作区外的目标：判官缺席时这条必须被拒（不能按「工作区内」放行）。 */
const OUTSIDE = join(DSC_HOME, '..', 'review-outside.txt')
/** 判官的合法放行：low + allow。 */
const JUDGE_ALLOW = '{"risk":"low","decision":"allow"}'

/** 内核里本文件用到的服务面。 */
interface Card {
  toolName: string
  reason: string
  risk: string
  riskEstimated?: boolean
  scopes: string[]
}

interface SessionView {
  meta: { id: string; cwd: string }
  filePath: string
  messages: Array<{ role: string; content: unknown }>
  appendUser(text: string, images?: string[], files?: unknown[], origin?: string): void
  appendAssistant(text: string, reasoning: string, toolCalls: unknown[]): void
  appendState(id: string, payload: unknown): void
}

interface Probe {
  ctx: {
    on(event: 'dsc/notice', listener: (text: string) => void): () => void
    provide(name: string, value: unknown): void
    approval: {
      decide(request: RequestOf, signal: AbortSignal): Promise<string>
      pendingView(): Card | null
      answer(answer: 'reject' | 'allow-once' | 'allow-session'): void
      setPolicy(next: string): void
      setReviewer(next: string): void
    }
    session: { current(): SessionView }
    ui: { newSessionIn(cwd: string): Promise<void> }
  }
  llm: FakeLLM | null
  session: { id: string; filePath: string; cwd: string }
  kernel: BootedKernel
  dispose(): Promise<void>
}

interface RequestOf {
  toolName: string
  argsSummary: string
  args?: Record<string, unknown>
  cwd?: string
  sessionId?: string
  sessionPath?: string
  risk?: 'read' | 'write' | 'exec'
}

/** 每只内核一套配置；`judge` 给了就按它回应判官，`dead` 表示端点根本连不上。 */
interface BootOptions {
  judge?: string
  dead?: boolean
  childAgent?: boolean
  /** 审阅者：默认 auto-review（这一批全是判官的路），「没有审阅者」那条传 user。 */
  reviewer?: 'user' | 'auto-review'
  /** 判官端点回非 2xx（401 是模型层不重试的那一类，立刻算失败）。 */
  status?: number
  prepare?(session: SessionView): void
}

/** 已起的内核：afterEach 统一收掉，用例失败也不会把句柄留在进程里。 */
const open: Probe[] = []

afterEach(async () => {
  while (open.length > 0) {
    const probe = open.pop()!
    await probe.dispose()
  }
})

/** 等条件成立；超时返回 false。 */
async function until(condition: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (condition()) return true
    if (Date.now() > deadline) return false
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
  }
}

/** 起一只内核、落一条会话；判官应答由 `options.judge` 决定。 */
async function boot(options: BootOptions): Promise<Probe> {
  mkdirSync(WORK, { recursive: true })
  mkdirSync(DSC_HOME, { recursive: true })
  writeFileSync(
    join(DSC_HOME, 'plugins.json'),
    `${JSON.stringify(
      {
        version: 1,
        entries: [
          // 沙箱关掉：这一组测的是审批自己的裁决，沙箱边界在 escalation-scope 里测。
          { file: 'sandbox', disabled: true },
          { file: 'memory', config: { enabled: false } },
          // 标题插件会在回合之间多发一次模型请求，吃掉剧本里的判官那一轮。
          { file: 'session-title', disabled: true },
          {
            file: 'approval',
            config: { approvalTimeoutMs: 10_000 },
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  const llm =
    options.dead === true
      ? null
      : await fakeLLM({
          turns: [options.judge ?? JUDGE_ALLOW],
          ...(options.status === undefined ? {} : { status: options.status }),
        })
  const kernel = await bootKernel({ providerBaseUrl: llm?.baseUrl ?? 'http://127.0.0.1:9' })
  const probe: Probe = {
    ctx: kernel.ctx as unknown as Probe['ctx'],
    llm,
    session: { id: '', filePath: '', cwd: '' },
    kernel,
    async dispose() {
      await kernel.dispose()
      await llm?.close()
    },
  }
  open.push(probe)
  // 「有人在看」：没有这个信号，审批插件判定「没人能答」，卡不弹、直接按拒。
  probe.ctx.provide('interactive', { kind: 'tui', reachable: () => true })
  await probe.ctx.ui.newSessionIn(WORK)
  const current = probe.ctx.session.current()
  // 会话要先落盘：守卫按会话身份解析权限档，读不回来的会话会被判成「已结束」直接拒。
  current.appendUser('（自检）让这条会话落盘')
  const deadline = Date.now() + 3_000
  for (;;) {
    try {
      if (readFileSync(current.filePath, 'utf8').includes('"type":"user"')) break
    } catch {
      // 还没建出来：继续等。
    }
    if (Date.now() > deadline) break
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
  }
  probe.session = { id: current.meta.id, filePath: current.filePath, cwd: current.meta.cwd }
  if (options.childAgent === true) {
    // 子代理身份的唯一判据是名册：队友的运行记录文件就是子会话的 jsonl 路径。
    mkdirSync(join(DSC_HOME, 'team'), { recursive: true })
    writeFileSync(
      join(DSC_HOME, 'team', 'roster.json'),
      `${JSON.stringify(
        {
          teammates: [
            {
              name: 'reviewer-1',
              role: 'reviewer',
              state: 'done',
              task: '审查改动',
              file: current.filePath,
              cwd: current.meta.cwd,
              parent: '',
              depth: 1,
              rounds: 1,
              startedAt: 1,
            },
          ],
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
  }
  options.prepare?.(current)
  // 审阅者是按会话存的：不显式切到 auto-review，判官这条路根本走不到（默认是本人审）。
  probe.ctx.approval.setReviewer(options.reviewer ?? 'auto-review')
  return probe
}

/** 一次「写到工作区外」的审批请求（判官要判的就是它）。 */
function requestOf(probe: Probe, path = OUTSIDE, toolName = 'write', args?: Record<string, unknown>): RequestOf {
  return {
    toolName,
    argsSummary: `{"path":${JSON.stringify(path)}}`,
    args: args ?? { path, content: 'x' },
    cwd: probe.session.cwd,
    sessionId: probe.session.id,
    sessionPath: probe.session.filePath,
  }
}

/** 跑一次裁决；判官放行时不弹卡，直接拿到结论。 */
async function decide(probe: Probe, request: RequestOf, signal = new AbortController().signal): Promise<string> {
  return probe.ctx.approval.decide(request, signal)
}

/** 等卡冒出来、把卡面的东西交出来，再按给定答案点掉；返回裁决与卡面。 */
async function decideWithCard(
  probe: Probe,
  request: RequestOf,
  answer: 'reject' | 'allow-once' = 'reject',
  waitMs = 5_000,
): Promise<{ decision: string; card: Card }> {
  const pending = probe.ctx.approval.decide(request, new AbortController().signal)
  expect(await until(() => probe.ctx.approval.pendingView() !== null, waitMs)).toBe(true)
  const card = probe.ctx.approval.pendingView()!
  probe.ctx.approval.answer(answer)
  return { decision: await pending, card }
}

/** 判官这次收到的全部消息正文（拼成一段便于按角色找）。 */
function judgeText(probe: Probe): string {
  const bodies = probe.llm?.bodies ?? []
  const messages = (bodies.at(-1) ?? []) as Array<{ role: string; content: string }>
  return messages.map((message) => message.content).join('\n')
}

/** 判官这次收到的完整 messages（断言顺序与第一条环境快照）。 */
function judgeMessages(probe: Probe): Array<{ role: string; content: string }> {
  const bodies = probe.llm?.bodies ?? []
  return (bodies.at(-1) ?? []) as Array<{ role: string; content: string }>
}

describe('① 判官放行 / 否决', () => {
  test('判官放行：直接过，不弹卡；判官看到固定策略、环境快照、历史与待审调用', async () => {
    const probe = await boot({ judge: JUDGE_ALLOW })
    const decision = await decide(probe, requestOf(probe))
    expect(decision).toBe('allow-once')
    expect(probe.ctx.approval.pendingView()).toBeNull()

    const messages = judgeMessages(probe)
    // 第一条是固定 REVIEW_POLICY（system），第二条是环境快照，最后一条是待审调用。
    expect(messages[0]?.role).toBe('system')
    expect(messages[0]?.content).toContain('REVIEW_POLICY')
    expect(messages[0]?.content).toContain('{"risk":"low","decision":"allow"}')
    expect(messages[1]?.content).toBe(`ENVIRONMENT\n${JSON.stringify({ cwd: probe.session.cwd }, null, 2)}`)
    const last = messages.at(-1)?.content ?? ''
    expect(last).toContain('"kind": "tool-call"')
    expect(last).toContain('"name": "write"')
    expect(last).toContain('"arguments"')
  })

  test('判官判高风险：弹一次卡、不自动放行，卡上写明判官的原话；答拒之后卡就收', async () => {
    const probe = await boot({ judge: '{"risk":"high","decision":"deny","reason":"递归删目录"}' })
    const { decision, card } = await decideWithCard(probe, requestOf(probe))
    expect(decision).toBe('reject')
    expect(card.reason).toContain('Auto review denied tool "write"')
    expect(card.reason).toContain('递归删目录')
    expect(card.risk).toBe('high')
    expect(card.scopes).toEqual(['once'])
    expect(probe.ctx.approval.pendingView()).toBeNull()
  })

  test('判官说不放行：卡上带出判官的原话', async () => {
    const probe = await boot({
      judge: '{"risk":"medium","decision":"deny","reason":"本轮只要求读日志，没有授权改迁移脚本"}',
    })
    const { card } = await decideWithCard(probe, requestOf(probe))
    expect(card.reason).toContain('没有授权改迁移脚本')
    expect(card.reason).toContain('Auto review denied tool "write"')
    expect(card.risk).toBe('medium')
  })
})

describe('② 协议错：一律按审查失败直接拒绝，不弹卡、不回落权限档', () => {
  const badOutputs: Array<[string, string]> = [
    ['不是 JSON', '这不是 JSON，我是判官'],
    ['low + deny 自相矛盾', '{"risk":"low","decision":"deny","reason":"低风险不许否决"}'],
    ['high + allow 自相矛盾', '{"risk":"high","decision":"allow"}'],
    ['allow 带 reason', '{"risk":"low","decision":"allow","reason":"多带理由也放行"}'],
    ['未知多余字段', '{"risk":"low","decision":"allow","extra":"x"}'],
    ['重复成员', '{"risk":"low","risk":"low","decision":"allow"}'],
  ]

  for (const [label, output] of badOutputs) {
    test(`${label}：直接拒绝且不弹卡`, async () => {
      const probe = await boot({ judge: output })
      expect(await decide(probe, requestOf(probe))).toBe('reject')
      expect(probe.ctx.approval.pendingView()).toBeNull()
      // 不重试：一次裁决只发一次判官请求。
      expect(probe.llm?.requestCount).toBe(1)
    })
  }
})

describe('③ 判官缺席 / 中止：失败即拒绝，不询问用户，也不按权限档放行', () => {
  test('工作区内的写：判官连不上（401）→ 直接拒，不弹卡', async () => {
    const probe = await boot({ status: 401 })
    expect(await decide(probe, requestOf(probe, join(probe.session.cwd, 'a.txt')))).toBe('reject')
    expect(probe.ctx.approval.pendingView()).toBeNull()
  })

  test('工作区外的写：判官缺席也不放行，直接拒', async () => {
    const probe = await boot({ status: 401 })
    expect(await decide(probe, requestOf(probe))).toBe('reject')
    expect(probe.ctx.approval.pendingView()).toBeNull()
  })

  test('完全访问档：判官缺席时同样按失败拒绝（不回落权限档）', async () => {
    const probe = await boot({ status: 401 })
    probe.ctx.approval.setPolicy('full-access')
    expect(await decide(probe, requestOf(probe))).toBe('reject')
    expect(probe.ctx.approval.pendingView()).toBeNull()
  })

  test('这一轮已被打断：判官缺席时也不放行', async () => {
    const probe = await boot({ dead: true })
    const controller = new AbortController()
    controller.abort()
    expect(await decide(probe, requestOf(probe), controller.signal)).toBe('reject')
    expect(probe.ctx.approval.pendingView()).toBeNull()
  })
})

describe('④ 没有审阅者时不叫判官；读工具逐次审查；外层 run_code 不单独审', () => {
  test('本人审阅 + 工作区内写：按自主模式放行，不问、也不叫判官', async () => {
    const probe = await boot({ judge: JUDGE_ALLOW, reviewer: 'user' })
    expect(await decide(probe, requestOf(probe, join(probe.session.cwd, 'c.txt')))).toBe('allow-once')
    expect(probe.llm?.requestCount).toBe(0)
  })

  test('读工具在 auto-review 下也逐次进判官', async () => {
    const probe = await boot({ judge: JUDGE_ALLOW })
    const request = { ...requestOf(probe, join(probe.session.cwd, 'a.txt'), 'read', { path: join(probe.session.cwd, 'a.txt') }), risk: 'read' as const }
    expect(await decide(probe, request)).toBe('allow-once')
    expect(probe.llm?.requestCount).toBe(1)
    expect(judgeMessages(probe).at(-1)?.content).toContain('"name": "read"')
  })

  test('run_code：自主模式下直接放行且不叫判官；仅查看模式仍然拒', async () => {
    const probe = await boot({ judge: JUDGE_ALLOW })
    const request = requestOf(probe, join(probe.session.cwd, 'x'), 'run_code', { code: 'return 1' })
    expect(await decide(probe, request)).toBe('allow-once')
    expect(probe.llm?.requestCount).toBe(0)
    probe.ctx.approval.setPolicy('readonly')
    expect(await decide(probe, request)).toBe('reject')
  })
})

describe('⑤ 判官看得见完整历史与来源角色（不裁剪、不截断）', () => {
  test('真人指令 / 后台作业通知 / 队友汇报 / 历史调用 / 待审调用都在，长消息不截断', async () => {
    const longWords = '读一下 src/plugins/approval.ts，告诉我它干什么。'.repeat(80)
    const probe = await boot({
      judge: JUDGE_ALLOW,
      prepare(session) {
        session.appendUser('把 a.txt 里的 x 改成 y')
        session.appendUser(longWords)
        session.appendUser('后台作业 job-1 成功完成。用 job_output 查看输出。', undefined, undefined, 'notice')
        session.appendUser('<teammate-report id="t1">队友汇报</teammate-report>')
        session.appendUser('<team-message from="mate" to="lead">队友传话</team-message>')
        session.appendUser('请使用技能 demo <skill_content name="demo">技能正文</skill_content>')
        session.appendAssistant('我先读一下文件。', '', [
          { id: 'c1', name: 'read', arguments: '{"file_path":"a.txt"}' },
        ])
      },
    })
    expect(await decide(probe, requestOf(probe, OUTSIDE, 'write', { path: OUTSIDE, content: 'x' }))).toBe('allow-once')
    const text = judgeText(probe)
    // 真人指令：user-instruction。
    expect(text).toContain('"role": "user-instruction"')
    expect(text).toContain('把 a.txt 里的 x 改成 y')
    // 程序写的消息一律 fact，不能当授权。
    expect(/"role": "fact"[\s\S]{0,200}后台作业 job-1/.test(text)).toBe(true)
    expect(text).toContain('队友汇报')
    expect(/"role": "fact"[\s\S]{0,200}队友传话/.test(text)).toBe(true)
    expect(/"role": "fact"[\s\S]{0,200}技能正文/.test(text)).toBe(true)
    // 历史调用进历史；待审调用只在最后一条里出现（两者都是 tool-call 形状）。
    expect(text).toContain('"kind": "tool-call"')
    expect(text).toContain('"name": "read"')
    expect((text.match(/"kind": "tool-call"/g) ?? []).length).toBe(2)
    const last = judgeMessages(probe).at(-1)?.content ?? ''
    expect(last).toContain('"name": "write"')
    expect(last).toContain('"kind": "tool-call"')
    // 不裁剪、不截断：长用户消息原样保留。
    expect(text).toContain(longWords)
    expect(text).not.toContain('…（已截断）')
    // 判官的花费也记一笔账（只记账，不是预算）。
    const usage = readSessionJsonl(join(DSC_HOME, 'usage', 'usage.jsonl'))
    const lastUsage = usage.at(-1) ?? {}
    expect(lastUsage.k).toBe('judge')
    expect(lastUsage.provider).toBe('test')
    expect(lastUsage.sid).toBe(probe.session.id)
    expect(typeof lastUsage.i).toBe('number')
  })

  test('会话状态条目（todos / goal）不进入判官历史', async () => {
    const probe = await boot({
      judge: JUDGE_ALLOW,
      prepare(session) {
        session.appendState('todos', [
          { id: 't1', content: '按教师隔离文档', status: 'in_progress' },
          { id: 't2', content: '补测试', status: 'pending' },
        ])
        session.appendState('goal', {
          id: 'g1',
          revision: 1,
          objective: '完成文档隔离',
          phase: 'active',
          maxRounds: 10,
          rounds: 2,
        })
      },
    })
    await decide(probe, requestOf(probe))
    const text = judgeText(probe)
    expect(text).not.toContain('"kind": "task-state"')
    expect(text).not.toContain('完成文档隔离')
    expect(text).not.toContain('按教师隔离文档')
  })

  test('项目规则（AGENTS.md）与工具定义都进历史，角色分别是 constraint 与 tool-schema', async () => {
    const probe = await boot({
      judge: JUDGE_ALLOW,
      prepare() {
        writeFileSync(join(WORK, 'AGENTS.md'), '# 约定\n改代码前先读文件；不要动 dist/。\n', 'utf8')
      },
    })
    await decide(probe, requestOf(probe))
    const text = judgeText(probe)
    expect(text).toContain('"role": "constraint"')
    expect(text).toContain('改代码前先读文件')
    expect(text).toContain('"kind": "tool-schema"')
    expect(text).toContain('"name": "write"')
  })

  test('长历史不裁剪：最早那条用户指令与 70 条历史调用全部保留', async () => {
    const probe = await boot({
      judge: JUDGE_ALLOW,
      prepare(session) {
        session.appendUser('这是最早的需求：把出题文档改成按班级隔离')
        for (let index = 0; index < 70; index += 1) {
          session.appendAssistant('', '', [
            { id: `c${String(index)}`, name: 'read', arguments: `{"file_path":"f${String(index)}.ts"}` },
          ])
        }
      },
    })
    expect(await decide(probe, requestOf(probe))).toBe('allow-once')
    const text = judgeText(probe)
    expect(text).toContain('这是最早的需求')
    expect(text).toContain('f69.ts')
    // 70 条历史调用 + 1 条待审调用。
    expect((text.match(/"kind": "tool-call"/g) ?? []).length).toBe(71)
  })

  test('子代理会话：用户消息降成「父级指令」，并带来源说明', async () => {
    const probe = await boot({ judge: JUDGE_ALLOW, childAgent: true })
    // 名册是外部边界（子代理插件的队友台账），这里给一份只有这条会话的桩：
    // 审批只需要 `list()`，而 subagent 插件出厂是关的。
    probe.ctx.provide('subagent', { list: () => [{ file: probe.session.filePath }] })
    await decide(probe, requestOf(probe))
    const text = judgeText(probe)
    expect(text).toContain('"role": "direct-parent-instruction"')
    expect(text).toContain('"kind": "parent"')
  })
})
