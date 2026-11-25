/**
 * @pneuma/goal 的包级测试：钉 5 条不变量。
 * 为什么只钉这些：目标包的阶段与轮次上限是写死的常量表，改歪会让自动续跑停不下来，所以额外钉这张表。
 * @module @pneuma/goal/tests
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
let passed = 0

// 临时 HOME + DSC_HOME：apply 读插件配置、Session.create 把日志写进 DSC_HOME，
// 真实 ~/.dsc 一个字节都不许动。必须在 import lib 产物之前设好（模块加载时取一次）。
const home = mkdtempSync(join(tmpdir(), 'numa-goal-test-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSC_HOME = join(home, '.dsc')
mkdirSync(process.env.DSC_HOME, { recursive: true })

// 装配行：id 或 name 写歪了，这个包就永远关不掉、也永远认不对，所以逐字比对。
test('cordis.patch.yml 的装配行认的是 @pneuma/goal', () => {
  const patch = read('../cordis.patch.yml')
  assert.match(patch, /^\s*-\s*id: goal\s*$/m, '装配行的 id 必须正好是 goal')
  assert.ok(patch.includes("name: '@pneuma/goal'"), "装配行的 name 必须是 '@pneuma/goal'")
  passed += 1
})

// 包形态：ESM + 两个导出入口 + 装配指向本目录的 cordis.patch.yml。
test('package.json 是 ESM 功能包，装配指向 cordis.patch.yml', () => {
  const pkg = JSON.parse(read('../package.json'))
  assert.equal(pkg.name, '@pneuma/goal')
  assert.equal(pkg.type, 'module')
  assert.ok(pkg.exports['.'].default, 'exports 必须有 "."')
  assert.ok(pkg.exports['./package.json'], 'exports 必须有 "./package.json"')
  assert.equal(pkg.pneuma.bundle.patch, './cordis.patch.yml')
  assert.notEqual(pkg.pneuma.library, true, '功能包不该标成库包')
  passed += 1
})

// 入口真能加载：lib 产物已构建，这里直接 import 并检查插件对象的三件事。
test('lib 入口能加载，插件名与 apply 对得上', async () => {
  const pkg = JSON.parse(read('../package.json'))
  const mod = await import('../../../../lib/packages/goal/index.js')
  const keys = Object.keys(mod).filter((key) => /Plugin$/.test(key))
  assert.equal(keys.length, 1, '入口应当恰好导出一个 *Plugin 对象')
  const plugin = mod[keys[0]]
  assert.equal(typeof plugin, 'object')
  assert.equal(typeof plugin.name, 'string')
  // 插件名 = 包名去掉 @pneuma/ 前缀 = 装配行的 id；三者不一致说明装配时认错了包。
  assert.equal(plugin.name, pkg.name.slice('@pneuma/'.length))
  assert.equal(plugin.name, 'goal')
  assert.equal(typeof plugin.apply, 'function')
  passed += 1
})

// 文档面：这两段是给模型和给维护者的固定入口，删掉就没人知道边界在哪。
test('README 的 Model Experience 与 Known Limitations 两段都在', () => {
  const readme = read('../README.md')
  assert.ok(readme.includes('## Model Experience'), '缺 ## Model Experience')
  assert.ok(readme.includes('## Known Limitations'), '缺 ## Known Limitations')
  passed += 1
})

const goal = await import('../../../../lib/packages/goal/goal.js')
const goalPluginModule = await import('../../../../lib/packages/goal/index.js')
const { Session } = await import('../../../../lib/core/session.js')

test('阶段表与轮次上限是常量，且上限高于缺省值', () => {
  assert.deepEqual(goal.GOAL_PHASES, ['active', 'paused', 'blocked', 'complete'])
  assert.equal(goal.DEFAULT_MAX_GOAL_ROUNDS, 24)
  assert.equal(goal.MAX_GOAL_ROUNDS_CAP, 256)
  assert.ok(goal.MAX_GOAL_ROUNDS_CAP > goal.DEFAULT_MAX_GOAL_ROUNDS)
  passed += 1
})

// ── persist：目标快照必须落进会话日志（0.9.1，DSH SDK 的 /goal 恢复依赖它）────────

/**
 * 装一次 goal 插件，拿到它 provide 的 goal 服务。
 *
 * 假 ctx 只实现 apply 会碰到的面：effect 真执行回调（否则工具 / 命令 / 设置都不注册），
 * 其余是空壳。会话用真的 Session：这一条测的就是「日志里有没有那条 state」。
 */
function loadGoalService(session) {
  const captured = { service: null }
  const noop = () => () => {}
  goalPluginModule.goalPlugin.apply(
    {
      session: { current: () => session },
      get: () => undefined,
      emit: () => {},
      provide: (name, service) => {
        if (name === 'goal') captured.service = service
      },
      effect: (execute) => {
        const off = execute()
        return typeof off === 'function' ? off : () => {}
      },
      surfaces: { register: noop },
      tools: { register: noop },
      compact: { registerCarry: noop },
      commands: { register: noop },
      on: noop,
      waiting: { anyFor: () => false },
      settings: {
        about: () => ({ home: process.env.DSC_HOME }),
        registerSection: noop,
      },
      transcript: { system: () => {}, touch: () => {} },
      agent: { followup: () => {} },
    },
    {},
  )
  return captured.service
}

/**
 * 等会话日志里出现至少两条 goal 状态并返回它们。
 *
 * 为什么要等：`Session` 用 `createWriteStream` 追加写，返回时文件可能还没建好、
 * 最后一行也可能只写了半截——直接读会 ENOENT 或 JSON.parse 失败。
 *
 * @param {string} file 会话 jsonl 路径。
 * @param {(rows: object[]) => boolean} done 读到什么程度算齐了。
 */
async function readGoalRecords(file, done) {
  const deadline = Date.now() + 3000
  for (;;) {
    let goalRows = []
    try {
      goalRows = readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((record) => record.type === 'state' && record.id === 'goal')
    } catch {
      // 文件还没建出来，或最后一行写了半截：下一拍再试。
    }
    if (done(goalRows)) return goalRows
    if (Date.now() > deadline) throw new Error(`等不到 ${file} 里的 goal 状态`)
    await new Promise((finish) => setTimeout(finish, 20))
  }
}

test('persist：建目标写进会话日志，清空写 null 盖掉上一条', async () => {
  const session = Session.create(home)
  try {
    const service = loadGoalService(session)
    assert.notEqual(service, null, 'apply 必须 provide goal 服务')

    service.goals.create('把协议补完')
    service.persist()
    assert.equal(session.state('goal')?.objective, '把协议补完', '建目标之后会话状态里有目标')
    // 核心的写盘策略：还没说过话时状态先攒着（不为了一个默认值在磁盘上建空会话）。
    // 真实 SDK 流程里 `/goal <文本>` 紧接着就投一轮用户消息，这条消息会把攒下的状态一起落盘；
    // 这里补一条用户消息模拟同一条路径，然后才去读文件。
    session.appendUser('开始干活')

    // 清空：快照变 null，日志里要追加一条 null 盖掉上一条真目标。
    const cleared = service.goals.clearByUser()
    assert.equal(cleared.ok, true)
    service.persist()
    assert.equal(session.state('goal'), null, '清空之后会话状态是 null')

    const records = await readGoalRecords(
      session.filePath,
      (rows) => rows.length >= 2 && rows.at(-1).payload === null,
    )
    assert.ok(records.length >= 2, '日志里至少有建目标与清空两条 goal 状态')
    assert.equal(records.at(-1).payload, null, '最后一条是 null（恢复会话据此判「没有目标」）')
    assert.equal(records.at(-2).payload.objective, '把协议补完', '倒数第二条是刚建的目标原文')
    passed += 1
  } finally {
    session.close()
  }
})

after(() => {
  console.log('通过 ' + String(passed) + ' 项')
})
