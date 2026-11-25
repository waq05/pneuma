/**
 * @pneuma/llm 的包级测试：钉 4 条不变量。
 * 为什么只钉这些：这个包对外只有插件对象，装配面、包形态、入口与文档四条就够，端点选择要真配置才跑得动。
 * @module @pneuma/llm/tests
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { after, test } from 'node:test'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
let passed = 0

// 入口在 test 里再 import 一次也可以，但输出上限的用例直接用插件对象装配，
// 放一份在顶层省得两条用例各 import 一次。
const { llmPlugin } = await import('../../../../lib/packages/llm/index.js')

// 装配行：id 或 name 写歪了，这个包就永远关不掉、也永远认不对，所以逐字比对。
test('cordis.patch.yml 的装配行认的是 @pneuma/llm', () => {
  const patch = read('../cordis.patch.yml')
  assert.match(patch, /^\s*-\s*id: llm\s*$/m, '装配行的 id 必须正好是 llm')
  assert.ok(patch.includes("name: '@pneuma/llm'"), "装配行的 name 必须是 '@pneuma/llm'")
  passed += 1
})

// 包形态：ESM + 两个导出入口 + 装配指向本目录的 cordis.patch.yml。
test('package.json 是 ESM 功能包，装配指向 cordis.patch.yml', () => {
  const pkg = JSON.parse(read('../package.json'))
  assert.equal(pkg.name, '@pneuma/llm')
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
  const mod = await import('../../../../lib/packages/llm/index.js')
  const keys = Object.keys(mod).filter((key) => /Plugin$/.test(key))
  assert.equal(keys.length, 1, '入口应当恰好导出一个 *Plugin 对象')
  const plugin = mod[keys[0]]
  assert.equal(typeof plugin, 'object')
  assert.equal(typeof plugin.name, 'string')
  // 插件名 = 包名去掉 @pneuma/ 前缀 = 装配行的 id；三者不一致说明装配时认错了包。
  assert.equal(plugin.name, pkg.name.slice('@pneuma/'.length))
  assert.equal(plugin.name, 'llm')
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

// ── setOutputCap：按会话的请求输出上限（0.9.1，DSH SDK 的 initialize.maxTokens）──

/**
 * 一份能跑 apply 的最小配置：两个模型，一个声明了 maxTokens、一个没声明。
 *
 * 为什么要两个：协议要求上限「与模型声明的上限取更小的那个」，模型没声明时直接用上限。
 * 只留一个模型就测不出这两条分支的差别。
 */
const config = {
  defaultProvider: 'p',
  defaultModel: 'm',
  providers: {
    p: {
      name: 'p',
      displayName: '',
      baseUrl: 'http://example.invalid',
      apiKey: 'k',
      models: [
        {
          id: 'm',
          displayName: 'm',
          contextWindow: 1000,
          maxTokens: 500,
          thinkingLevels: [],
          modalities: ['text'],
        },
        {
          id: 'bare',
          displayName: 'bare',
          contextWindow: 1000,
          thinkingLevels: [],
          modalities: ['text'],
        },
      ],
    },
  },
}

/** 假会话：状态存在一个 Map 里，够 `state()` / `appendState()` 用。 */
function fakeSession(id) {
  const state = new Map()
  return {
    meta: { id },
    state: (key) => state.get(key),
    appendState: (key, value) => state.set(key, value),
    /** 测试自己读原始状态用。 */
    raw: state,
  }
}

/** 装一次插件，拿到它 provide 的 llm 服务。 */
function loadService(current) {
  const captured = { service: null, changed: 0 }
  llmPlugin.apply(
    {
      session: { current: () => current },
      on: () => () => {},
      get: () => undefined,
      emit: () => {
        captured.changed += 1
      },
      provide: (name, service) => {
        captured.service = service
      },
    },
    config,
  )
  return captured
}

test('setOutputCap：与模型上限取 min、null 回落、切模型不丢', () => {
  const session = fakeSession('s1')
  const { service } = loadService(session)

  // 没设上限：用模型自己声明的 500。
  assert.equal(service.route().maxTokens, 500)

  service.setOutputCap(100)
  assert.equal(service.route().maxTokens, 100, '上限小于模型声明时取上限')
  assert.deepEqual(session.state('llm-output-cap'), { maxTokens: 100 })

  service.setOutputCap(2000)
  assert.equal(service.route().maxTokens, 500, '上限大于模型声明时取模型声明')

  // 上限存在独立条目里：切模型（整份替换 model 状态）不该把它清掉。
  service.setOutputCap(100)
  service.setModel('p', 'm')
  assert.equal(service.route().maxTokens, 100, 'setModel 之后上限仍在')

  // null = 清掉上限，回落到模型配置。
  service.setOutputCap(null)
  assert.equal(service.route().maxTokens, 500, 'null 之后回落到模型声明的上限')
  assert.equal(session.state('llm-output-cap'), null)
  passed += 1
})

test('setOutputCap：模型没声明上限时直接用上限；两条路由入口都生效', () => {
  const session = fakeSession('s1')
  const other = fakeSession('s2')
  const { service } = loadService(session)

  service.setModel('p', 'bare')
  service.setOutputCap(120)
  assert.equal(service.route().maxTokens, 120, '模型没声明 maxTokens 时直接用上限')

  service.setOutputCap(300, other)
  assert.equal(service.routeForSession(other).maxTokens, 300, 'routeForSession 读的是那条会话自己的上限')
  assert.equal(service.route().maxTokens, 120, '给别的会话设上限不影响当前会话')

  assert.throws(() => service.setOutputCap(0), /正整数/, '非正整数上限要当场报错')
  passed += 1
})

test('routeTo 传会话才叠上限；routeForSession 可显式关掉（辅助请求不被截断）', () => {
  const session = fakeSession('s1')
  const { service } = loadService(session)

  // 用一个没声明 maxTokens 的模型，这样「有没有叠上限」一眼看得出来。
  service.setModel('p', 'bare')
  service.setOutputCap(100)

  assert.equal(
    service.routeTo('p', 'bare', 'default').maxTokens,
    undefined,
    'routeTo 不传 session 时语义不变（只按端点/模型组路由）',
  )
  assert.equal(
    service.routeTo('p', 'bare', 'default', session).maxTokens,
    100,
    'routeTo 传了会话就叠上它的输出上限（工牌模型的队友据此继承）',
  )
  assert.equal(
    service.routeForSession(session, { withOutputCap: false }).maxTokens,
    undefined,
    '压缩摘要这类辅助请求显式关掉上限，回到模型声明的值',
  )
  assert.equal(service.routeForSession(session).maxTokens, 100, 'routeForSession 默认仍然叠上限')
  passed += 1
})

after(() => {
  console.log('通过 ' + String(passed) + ' 项')
})
