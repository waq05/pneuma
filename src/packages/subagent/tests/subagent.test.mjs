/**
 * @pneuma/subagent 的包级测试：钉 10 条不变量。
 * 为什么只钉这些：入口只有插件对象，派活要会话与模型；能便宜钉住的是装配面、包形态、入口、
 * 文档、agent-roles 里那张不落盘的出厂角色表，以及 2026-11-06 并入的共享任务板
 * （team_task 工具、板子提示段、设置分区里的 board 子开关）装配面。
 * @module @pneuma/subagent/tests
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
let passed = 0

// 临时 HOME + DSC_HOME：apply 会铺出厂角色、读插件配置，真实 ~/.dsc 一个字节都不许动。
// 必须在 import lib 产物之前设好——DSC_HOME 与 homedir() 都在模块加载时取一次。
const home = mkdtempSync(join(tmpdir(), 'numa-subagent-test-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSC_HOME = join(home, '.dsc')
mkdirSync(process.env.DSC_HOME, { recursive: true })

const pkg = JSON.parse(read('../package.json'))
const mod = await import('../../../../lib/packages/subagent/index.js')
const roles = await import('../../../../lib/packages/subagent/agent-roles.js')
const { Session } = await import('../../../../lib/core/session.js')

// 假 ctx：apply 只用这几个面；effect 真跑回调、把返回的 disposer 收下，
// 否则 syncTools 里的注册根本不会发生，断言无从谈起。
function fakeContext() {
  const captured = { tools: [], sections: undefined, prompts: [], provided: {} }
  const ctx = {
    session: { current: () => ({ meta: { id: 'package-test' } }) },
    tools: {
      register: (entry) => {
        captured.tools.push(entry)
        return () => {}
      },
      list: () => captured.tools,
    },
    prompt: {
      register: (id, render) => {
        captured.prompts.push({ id, render })
        return () => {}
      },
    },
    settings: {
      about: () => ({ home: process.env.DSC_HOME }),
      registerSection: (spec) => {
        captured.sections = spec
        return () => {}
      },
    },
    provide: (name, service) => {
      captured.provided[name] = service
    },
    effect: (execute) => {
      const off = execute()
      return typeof off === 'function' ? off : () => {}
    },
    transcript: { touch: () => {} },
    llm: {},
    approval: {},
    // 队友的会话归属解析登记在 `guards` 上（P0-8 收口）：假 ctx 也要给这两个口，
    // 否则 apply 里 `ctx.guards.registerSessionResolver` 直接抛，整条装配测不起来。
    guards: {
      register: () => () => {},
      registerSessionResolver: () => () => {},
      gate: () => ({ action: 'defer' }),
      observe: () => {},
    },
    // 内核会话表：默认查不到任何会话（`subagent` 工具查不到父会话就报错，见 G6 那条用例）。
    agent: { sessionById: () => undefined },
    get: () => undefined,
  }
  return { ctx, captured }
}

// 装配行：id 或 name 写歪了，这个包就永远关不掉、也永远认不对，所以逐字比对。
test('cordis.patch.yml 的装配行认的是 @pneuma/subagent', () => {
  const patch = read('../cordis.patch.yml')
  assert.match(patch, /^\s*-\s*id: subagent\s*$/m, '装配行的 id 必须正好是 subagent')
  assert.ok(patch.includes("name: '@pneuma/subagent'"), "装配行的 name 必须是 '@pneuma/subagent'")
  passed += 1
})

// 包形态：ESM + 两个导出入口 + 装配指向本目录的 cordis.patch.yml（库包则相反）。
test('package.json 是 ESM 功能包，装配指向 cordis.patch.yml', () => {
  assert.equal(pkg.type, 'module')
  assert.ok(pkg.exports['.'].default, 'exports 必须有 "."')
  assert.ok(pkg.exports['./package.json'], 'exports 必须有 "./package.json"')
  if (pkg.pneuma.library === true) {
    assert.equal(pkg.pneuma.bundle, undefined, '库包不该有 bundle.patch')
  } else {
    assert.equal(pkg.pneuma.bundle.patch, './cordis.patch.yml')
  }
  passed += 1
})

// 入口真能加载：lib 产物已构建，这里直接 import 并检查插件对象的三件事。
test('lib 入口能加载，插件名与 apply 对得上', () => {
  assert.equal(typeof mod.subagentPlugin, 'object')
  assert.equal(typeof mod.subagentPlugin.name, 'string')
  assert.equal(mod.subagentPlugin.name, pkg.name.split('/').pop())
  assert.equal(mod.subagentPlugin.name, 'subagent')
  assert.equal(typeof mod.subagentPlugin.apply, 'function')
  passed += 1
})

// 文档面：这两段是给模型和给维护者的固定入口，删掉就没人知道边界在哪。
test('README 的 Model Experience 与 Known Limitations 两段都在', () => {
  const readme = read('../README.md')
  assert.ok(readme.includes('## Model Experience'), '缺 ## Model Experience')
  assert.ok(readme.includes('## Known Limitations'), '缺 ## Known Limitations')
  passed += 1
})

// 出厂角色表：四个名字是写死的，explorer 的工牌只能是读类工具、且不许要授权。
test('出厂角色：四个内置角色，explorer 只有读工具且不许要授权', () => {
  assert.deepEqual(roles.builtinRoleNames(), ['critic', 'explorer', 'reviewer', 'writer'])
  const explorer = roles.builtinRole('explorer')
  assert.notEqual(explorer, null)
  assert.equal(explorer.builtin, true)
  assert.deepEqual(explorer.tools, ['read', 'glob', 'grep'])
  assert.equal(explorer.approval, 'forbid')
  assert.equal(roles.builtinRole('no-such-role'), null)
  passed += 1
})

// 任务板工具：板子是只读风险的工具，认领/结项/删除这些动作必须在枚举里，否则模型调不动。
test('apply 注册的 team_task 是只读风险，action 枚举覆盖认领与结项', () => {
  const { ctx, captured } = fakeContext()
  mod.subagentPlugin.apply(ctx)
  const tool = captured.tools.find((entry) => entry.name === 'team_task')
  assert.notEqual(tool, undefined, '板子默认开，必须注册 team_task')
  assert.equal(tool.risk, 'read')
  assert.deepEqual(tool.parameters.required, ['action'])
  const actions = tool.parameters.properties.action.enum
  for (const action of ['create', 'list', 'claim', 'complete', 'delete', 'set_dependencies']) {
    assert.ok(actions.includes(action), 'action 枚举缺 ' + action)
  }
  assert.equal(typeof tool.run, 'function')
  passed += 1
})

// 板子子开关：关掉只撤板子（工具 + 提示段），派活与名册照常。
test('board 关掉后没有 team_task 与板子提示段，subagent 照常', () => {
  const { ctx, captured } = fakeContext()
  mod.subagentPlugin.apply(ctx, { board: false })
  assert.equal(captured.tools.some((entry) => entry.name === 'team_task'), false, 'board=false 不该注册 team_task')
  assert.equal(captured.tools.some((entry) => entry.name === 'subagent'), true, 'board=false 不影响派活工具')
  assert.deepEqual(captured.prompts.map((entry) => entry.id), ['subagent'], '只该剩子智能体提示段')
  passed += 1
})

// 反方向也要成立：只要一块共享待办、不要派活时，关掉 allowDelegation 不能把板子带走。
test('allowDelegation 关掉后板子仍在（只想要共享待办的用法）', () => {
  const { ctx, captured } = fakeContext()
  mod.subagentPlugin.apply(ctx, { allowDelegation: false })
  assert.equal(captured.tools.some((entry) => entry.name === 'subagent'), false, '派活工具该撤下')
  assert.equal(captured.tools.some((entry) => entry.name === 'team_task'), true, '板子该留着')
  assert.deepEqual(captured.prompts.map((entry) => entry.id), ['team'])
  passed += 1
})

// 合并后的接缝：提示段必须提 team_task（分开时子智能体提示不提板子，模型就不会用），
// 设置分区仍是 subagent，板子字段收在 board 分组里，清空按钮跟着搬过来。
test('提示段提 team_task，设置分区仍是 subagent 且带任务板分组', () => {
  const { ctx, captured } = fakeContext()
  mod.subagentPlugin.apply(ctx)
  assert.deepEqual(captured.prompts.map((entry) => entry.id).sort(), ['subagent', 'team'])

  const subagentPrompt = captured.prompts.find((entry) => entry.id === 'subagent').render()
  assert.ok(subagentPrompt.includes('team_task'), '子智能体提示段必须提一句 team_task')
  const boardPrompt = captured.prompts.find((entry) => entry.id === 'team').render()
  assert.ok(boardPrompt.includes('# 共享任务板'), '板子提示段缺标题')

  const section = captured.sections
  assert.equal(section.id, 'subagent')
  assert.deepEqual((section.groups ?? []).map((group) => group.id), ['board'])
  const fields = section.fields()
  const boardField = fields.find((field) => field.key === 'board')
  assert.notEqual(boardField, undefined, '缺 board 子开关')
  assert.equal(boardField.group, 'board')
  assert.equal(fields.some((field) => field.action === 'clear-board'), true, '清空任务板按钮要跟着搬过来')
  assert.equal(section.values().board, true, '板子默认开')
  assert.equal(typeof section.action, 'function')

  // 分组标题中文是「任务板」：design 里点名的那一条，直接读本包的界面字典钉住。
  const zh = JSON.parse(read('../locale/ui.zh.json'))
  assert.equal(zh['group.board.title'], '任务板')
  passed += 1
})

// 协作工具豁免：只读角色（explorer 的工牌只有 read/glob/grep）也要能认领任务，
// 所以 team_task 必须走这份豁免表，而不是挤进每个角色的 tools 白名单。
test('协作工具豁免表包含 team_task，且不夹带文件类工具', () => {
  assert.ok(mod.COLLAB_TOOL_NAMES.includes('team_task'), 'team_task 必须在协作工具豁免表里')
  for (const name of ['read', 'write', 'edit', 'bash', 'glob', 'grep']) {
    assert.equal(mod.COLLAB_TOOL_NAMES.includes(name), false, `${name} 不该进协作工具豁免表`)
  }
  passed += 1
})

// 一次性小工（对照 dsh 的 one-shot）：spawn 要有一个开关，模型才选得出来。
// keep 缺省 = 留用（寻常队友），所以它不能进 required，否则每次派活都得表态。
test('subagent 工具有 keep 开关，缺省留用，描述里讲清一次性是什么', () => {
  const { ctx, captured } = fakeContext()
  mod.subagentPlugin.apply(ctx)
  const tool = captured.tools.find((entry) => entry.name === 'subagent')
  assert.notEqual(tool, undefined, '派活工具默认开')
  const keep = tool.parameters.properties.keep
  assert.notEqual(keep, undefined, 'spawn 要能选一次性（keep 参数）')
  assert.equal(keep.type, 'boolean')
  assert.ok(keep.description.includes('一次性'), 'keep 的描述要说出「一次性」三个字')
  assert.equal((tool.parameters.required ?? []).includes('keep'), false, 'keep 不填默认留用，不能必填')
  assert.ok(tool.description.includes('一次性'), '工具描述要讲清 keep=false 的后果')
  passed += 1
})

// G6：superagent 的 worker 会话是执行器自己造的，不经常驻 agent 名册。它调这个工具时
// 父会话必须查得到（内核 `ctx.agent.attach` 登记过）；查不到要报错，**不能**回落
// `ctx.session.current()`——那会把队友派到用户正看着的会话名下，名册、额度、任务板
// 全落到错的那条会话上。
test('subagent 工具：父会话查不到就报错，查得到就按那条会话干活', async () => {
  const { ctx, captured } = fakeContext()
  mod.subagentPlugin.apply(ctx)
  const tool = captured.tools.find((entry) => entry.name === 'subagent')
  const runCtx = {
    cwd: process.cwd(),
    sessionId: 'worker-t1',
    sessionPath: join(home, 'nowhere.jsonl'),
    signal: new AbortController().signal,
  }
  // 查不到：同步报错（不是 rejected promise），错误里点明「不在内核的会话表里」与怎么补。
  assert.throws(() => tool.run({ action: 'list' }, runCtx), /不在内核的会话表里/)
  // 查得到：按那条会话报名单（假会话没有队友，所以是空名单 + 角色表）。
  ctx.agent.sessionById = (sessionId) => (sessionId === 'worker-t1' ? { meta: { id: 'worker-t1' } } : undefined)
  const listed = await tool.run({ action: 'list' }, runCtx)
  assert.match(listed, /本会话没有在队或收工的队友/, '查得到就按那条会话报名单')
  passed += 1
})

// ── 子代理生命周期事件（0.9.1，DSH SDK 的 subagent.started / subagent.finished）────

/**
 * 一个能真跑一轮「派活」的假 ctx：会话是真的（`Session.create` 写到临时 DSC_HOME），
 * 模型流是假的（一句话交结论），其余服务只要够 apply 与 MiniAgent 用。
 *
 * 为什么要真的会话：这两条事件要用 `session.meta.id` 当子会话 id，且 revive 路径要
 * 从磁盘读回同一条会话——造假对象验不到这两点。
 */
function liveContext(parentSession) {
  const captured = { tools: [], prompts: [], sections: undefined, provided: {}, emitted: [], opened: [], routeToCalls: [] }
  const route = {
    api: 'openai-completions',
    baseUrl: 'http://example.invalid',
    apiKey: 'test-key',
    model: 'fake-model',
    maxTokens: 500,
  }
  const ctx = {
    session: {
      current: () => parentSession,
      open: async (filePath) => {
        captured.opened.push(filePath)
      },
    },
    tools: {
      register: (entry) => {
        captured.tools.push(entry)
        return () => {}
      },
      list: () => captured.tools,
    },
    prompt: {
      register: (id, render) => {
        captured.prompts.push({ id, render })
        return () => {}
      },
    },
    settings: {
      about: () => ({ home: process.env.DSC_HOME }),
      registerSection: (spec) => {
        captured.sections = spec
        return () => {}
      },
    },
    provide: (name, service) => {
      captured.provided[name] = service
    },
    effect: (execute) => {
      const off = execute()
      return typeof off === 'function' ? off : () => {}
    },
    emit: (name, payload) => {
      captured.emitted.push({ name, payload })
    },
    transcript: { touch: () => {}, emit: () => {}, system: () => {} },
    llm: {
      model: 'fake-model',
      routeForSession: () => route,
      // 记下第 4 项：工牌指定模型时要带父会话，输出上限才继承得到。
      routeTo: (provider, model, effort, session) => {
        captured.routeToCalls.push({ provider, model, effort, session })
        return route
      },
      // 子代理第一轮就交正文、不调工具：MiniAgent 会走「message → turn/end」，
      // settle 于是带着 lastText 发 finished。
      stream: async () => ({ text: '做完了，证据在 README.md:1', toolCalls: [], finishReason: 'completed', usage: null }),
    },
    approval: {},
    guards: {
      register: () => () => {},
      registerSessionResolver: () => () => {},
      gate: () => ({ action: 'defer' }),
      observe: () => {},
    },
    agent: {
      sessionById: (id) => (id === parentSession.meta.id ? parentSession : undefined),
      attach: () => {},
      detach: () => {},
      hasAgent: () => false,
      followup: () => {},
    },
    get: () => undefined,
  }
  return { ctx, captured }
}

/** 轮询等待一个条件成立（异步回合不会在 `tool.run` 返回前结束）。 */
async function waitFor(predicate, label, timeoutMs = 8000) {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等不到${label}（${String(timeoutMs)}ms）`)
    await new Promise((done) => setTimeout(done, 20))
  }
}

/**
 * 等文件里出现某个片段。
 *
 * 为什么需要：会话日志用 `createWriteStream` 异步落盘，`subagent-ended` 发出时 meta 行
 * 可能还在缓冲区里；这时另一个实例去 `Session.load`（复活路径）会读不到 `origin:subagent`，
 * 被判成「不是队友记录」而复活失败。真实使用里隔了人点开那一行的时延，测试里必须显式等。
 */
async function waitForFile(file, needle, timeoutMs = 3000) {
  const startedAt = Date.now()
  for (;;) {
    try {
      if (readFileSync(file, 'utf8').includes(needle)) return
    } catch {
      // 文件还没建出来：下一拍再试。
    }
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等不到 ${file} 里出现 ${needle}`)
    await new Promise((done) => setTimeout(done, 20))
  }
}

test('spawn 发 subagent-started，settle 发 subagent-ended（字段按协议）', async () => {
  const parent = Session.create(home)
  try {
    const { ctx, captured } = liveContext(parent)
    mod.subagentPlugin.apply(ctx)
    const tool = captured.tools.find((entry) => entry.name === 'subagent')
    assert.notEqual(tool, undefined, 'subagent 工具必须注册')

    const runCtx = {
      cwd: home,
      sessionId: parent.meta.id,
      sessionPath: parent.filePath,
      signal: new AbortController().signal,
    }
    const reply = await tool.run(
      { action: 'spawn', role: 'explorer', task: '读一下 README，回报它的结构', context: 'fresh', background: true, name: 'probe' },
      runCtx,
    )
    assert.match(reply, /已派给 probe/, `派活应答：${reply}`)

    const started = captured.emitted.filter((entry) => entry.name === 'dsc/subagent-started')
    assert.equal(started.length, 1, '新派一条会话只发一次 started')
    const childId = started[0].payload.childSessionId
    assert.equal(started[0].payload.parentSessionId, parent.meta.id, 'parentSessionId 是派活的那条会话')
    assert.notEqual(childId, parent.meta.id, 'childSessionId 是新建的子会话，不是父会话')

    await waitFor(
      () => captured.emitted.some((entry) => entry.name === 'dsc/subagent-ended'),
      'subagent-ended',
    )
    const ended = captured.emitted.filter((entry) => entry.name === 'dsc/subagent-ended')
    assert.equal(ended.length, 1, '一次 run 只发一条 ended')
    const payload = ended[0].payload
    assert.equal(payload.provider, 'spawn', 'numa 的队友是 spawn 后端')
    assert.equal(payload.agentId, childId, '本地 run 的 agentId 等于 childSessionId')
    assert.equal(payload.childSessionId, childId)
    assert.equal(payload.parentSessionId, parent.meta.id)
    assert.equal(payload.stopReason, 'completed')
    assert.equal(payload.status, 'ok', 'completed → ok')
    assert.equal(payload.lastAssistantMessage, '做完了，证据在 README.md:1', '最后一段正文原样带出')
    passed += 1
  } finally {
    parent.close()
  }
})

test('工牌指定模型时 routeTo 带上父会话（继承 SDK 的输出上限）', async () => {
  const parent = Session.create(home)
  try {
    const { ctx, captured } = liveContext(parent)
    // defaultModel 让 explorer 的工牌也带模型，于是走 routeTo 分支（不是 routeForSession）。
    mod.subagentPlugin.apply(ctx, { defaultModel: 'fake-route/fake-model' })
    const tool = captured.tools.find((entry) => entry.name === 'subagent')
    const runCtx = {
      cwd: home,
      sessionId: parent.meta.id,
      sessionPath: parent.filePath,
      signal: new AbortController().signal,
    }
    const reply = await tool.run(
      { action: 'spawn', role: 'explorer', task: '读一下 README，回报它的结构', context: 'fresh', background: true, name: 'routed-1' },
      runCtx,
    )
    assert.match(reply, /已派给 routed-1/, `派活应答：${reply}`)
    await waitFor(() => captured.routeToCalls.length > 0, 'routeTo 调用')

    const call = captured.routeToCalls.at(-1)
    assert.equal(call.provider, 'fake-route', '工牌模型按端点/模型拆开传给 routeTo')
    assert.equal(call.model, 'fake-model')
    assert.equal(call.session, parent, '第 4 项必须传派它的会话：routeTo 据此叠 SDK 的输出上限')
    // 等这一轮真的收工，别把异步回合留到下一个用例的时序里。
    await waitFor(
      () => captured.emitted.some((entry) => entry.name === 'dsc/subagent-ended'),
      'routed-1 收工',
    )
    passed += 1
  } finally {
    parent.close()
  }
})

test('复活已收工的队友不发 subagent-started（同一会话不能挂两遍）', async () => {
  const parent = Session.create(home)
  try {
    // 第一个实例：真派一个队友，名册与它的会话文件落盘（名册写在临时 DSC_HOME 下）。
    const first = liveContext(parent)
    mod.subagentPlugin.apply(first.ctx)
    const tool = first.captured.tools.find((entry) => entry.name === 'subagent')
    const runCtx = {
      cwd: home,
      sessionId: parent.meta.id,
      sessionPath: parent.filePath,
      signal: new AbortController().signal,
    }
    await tool.run(
      { action: 'spawn', role: 'explorer', task: '读一下 README，回报它的结构', context: 'fresh', background: true, name: 'revived-1' },
      runCtx,
    )
    await waitFor(
      () => first.captured.emitted.some((entry) => entry.name === 'dsc/subagent-ended'),
      '第一个实例的 subagent-ended',
    )
    const original = first.captured.emitted.find((entry) => entry.name === 'dsc/subagent-started').payload
    // 等会话日志的 meta 行真的落盘：复活路径按 `origin:subagent` 认队友记录，
    // 异步写流还没冲出去时去 load 会读不到（测试要等，真实使用里隔了人工点击的时延）。
    const rosterFirst = JSON.parse(readFileSync(join(process.env.DSC_HOME, 'team', 'roster.json'), 'utf8'))
    const firstRecord = rosterFirst.teammates.find((entry) => entry.name === 'revived-1')
    assert.notEqual(firstRecord, undefined, '名册里记着这位队友')
    await waitForFile(firstRecord.file, '"origin":"subagent"')

    // 第二个实例（同一临时 HOME，= 「重开一个窗口」）：从名册点开那位队员走复活。
    const second = liveContext(parent)
    mod.subagentPlugin.apply(second.ctx)
    const team = second.captured.provided.team
    assert.notEqual(team, undefined, 'apply 必须 provide team 服务')
    await team.open('revived-1')

    const started = second.captured.emitted.filter((entry) => entry.name === 'dsc/subagent-started')
    assert.equal(started.length, 0, '复活加载的是已存在的会话，绝不能再发 started')

    const revived = team.list().find((entry) => entry.name === 'revived-1')
    assert.notEqual(revived, undefined, '复活之后名册里那位还在')
    assert.equal(revived.attached, true, '复活后它是本进程里活着的（能接新话）')
    assert.equal(revived.sessionId, parent.meta.id, '父会话仍是派它的那条')

    const roster = JSON.parse(readFileSync(join(process.env.DSC_HOME, 'team', 'roster.json'), 'utf8'))
    const record = roster.teammates.find((entry) => entry.name === 'revived-1')
    assert.notEqual(record, undefined, '名册里记着这位队友')
    assert.ok(record.file.includes(original.childSessionId), '复活读回的就是新派时那条子会话')
    assert.equal(second.captured.opened.at(-1), record.file, '复活后打开的是名册里记的那条会话')
    passed += 1
  } finally {
    parent.close()
  }
})

after(() => {
  console.log('通过 ' + String(passed) + ' 项')
})
