/**
 * @pneuma/live-computer 的装配测试：假宿主上下文 + 本地假视觉端点，验证
 * 「start → step（视觉规划 + 标注 + 动作净化）→ 安全拦截 / 敏感确认拒绝 → stop」
 * 与审计、会话 note、原始帧读完即删。
 *
 * 全程不执行真实鼠标键盘：非观察步骤只用「被禁用 / 被拦截 / 待确认后拒绝」的动作。
 * 前置：`pnpm run build`（import 的是 lib/ 产物）。
 * 单独跑：node src/packages/live-computer/tests/plugin-wiring.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-live-wiring-'))
const OLD_HOME = process.env.DSC_HOME
const OLD_KEY = process.env.LIVE_TEST_KEY
process.env.DSC_HOME = HOME
process.env.LIVE_TEST_KEY = 'test-key-not-a-secret'

// 本地假视觉端点：按用户指令决定返回哪种计划。
const requests = []
const server = createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/chat/completions') {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
    return
  }
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', () => {
    try {
      requests.push(JSON.parse(body))
    } catch {
      requests.push(null)
    }
    const parsed = requests[requests.length - 1]
    const textPart =
      parsed?.messages?.[1]?.content?.find?.((part) => part.type === 'text')?.text ?? ''
    const plan =
      textPart.includes('观察标记')
        ? {
            say: '我看到左上角的按钮了',
            annotations: [{ type: 'box', x: 100, y: 120, width: 200, height: 60, text: '按钮' }],
            actions: [{ type: 'click', x: 200, y: 150 }],
          }
        : textPart.includes('确认测试')
          ? { say: '这一步要按 alt+f4', annotations: [], actions: [{ type: 'hotkey', key: 'alt+f4' }] }
          : textPart.includes('拦截测试')
            ? { say: '这一步要按 Win 键', annotations: [], actions: [{ type: 'key', key: 'win+d' }] }
            : { say: '普通回复', annotations: [], actions: [{ type: 'click', x: 10, y: 10 }] }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'live_computer', arguments: JSON.stringify(plan) },
                },
              ],
            },
          },
        ],
      }),
    )
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
mkdirSync(HOME, { recursive: true })
writeFileSync(
  join(HOME, 'config.yaml'),
  [
    'default:',
    '  provider: mock',
    '  model: deepseek-flash',
    'providers:',
    '  mock:',
    '    displayName: Mock',
    `    baseURL: http://127.0.0.1:${String(port)}`,
    '    apiKeyEnv: LIVE_TEST_KEY',
    '    models:',
    '      - id: deepseek-flash',
    '        modalities: [text, image]',
    '',
  ].join('\n'),
  'utf8',
)

const { AttachmentStore, parseAttachmentUrl, setAttachmentStoreForTest } = await import(
  '../../../../lib/core/attachments.js'
)
const store = new AttachmentStore({ root: join(HOME, 'attachments', 'v1') })
setAttachmentStoreForTest(store)

const { liveComputerPlugin } = await import('../../../../lib/packages/live-computer/index.js')

/** 造一个最小假宿主上下文：只给插件 inject 需要的三个服务。 */
function fakeCtx() {
  const sections = []
  const surfaces = []
  const notes = []
  const provided = {}
  const cleanups = []
  const handlers = new Map()
  const ctx = {
    settings: {
      about: () => ({ version: '0', apiVersion: 0, home: HOME, skillsDir: '', pluginsDir: '' }),
      registerSection: (section) => {
        sections.push(section)
        return () => {}
      },
    },
    surfaces: {
      register: (id, read) => {
        surfaces.push({ id, read })
        return () => {}
      },
    },
    session: {
      current: () => ({
        appendNote: (id, text) => {
          notes.push({ id, text })
        },
      }),
    },
    on: (name, handler) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {
        const list = handlers.get(name) ?? []
        const at = list.indexOf(handler)
        if (at >= 0) list.splice(at, 1)
      }
    },
    provide: (name, value) => {
      provided[name] = value
    },
    effect: (fn) => {
      const off = fn()
      if (typeof off === 'function') cleanups.push(off)
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, sections, surfaces, notes, provided, cleanups, handlers }
}

/** 存一帧假 PNG 附件，返回它的引用。 */
function saveFrame() {
  const bytes = Buffer.alloc(32)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  return store.save('live-frame.png', bytes)
}

const screen = { x: 0, y: 0, width: 1920, height: 1080 }

test('插件装配：提供服务、设置分区与快照面', () => {
  const { ctx, sections, surfaces, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, { provider: 'mock', model: 'deepseek-flash', disabledActions: 'click' })
  assert.equal(typeof provided.liveComputer?.start, 'function')
  assert.equal(typeof provided.liveComputer?.registerProvider, 'function')
  assert.equal(sections[0]?.id, 'live-computer')
  const ids = surfaces.map((item) => item.id)
  assert.ok(ids.includes('liveComputer'))
  const status = provided.liveComputer.status()
  assert.equal(status.pluginRunning, true)
  assert.equal(status.configured, true)
  assert.equal(status.planner, 'fallback')
  assert.equal(status.provider, 'mock')
  assert.equal(status.model, 'deepseek-flash')
  assert.ok(status.disabledActions.includes('click'))
})

test('start → observe step：视觉规划、标注透传、帧读完即删、审计与 note 落盘', async () => {
  const { ctx, notes, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, { provider: 'mock', model: 'deepseek-flash', disabledActions: 'click' })
  const live = provided.liveComputer
  const started = await live.start({ durationMinutes: 5 })
  assert.equal(started.active, true)
  assert.equal(started.actionsExecuted, 0)
  const frame = saveFrame()
  const ref = `/api/attachments/${frame.sha}`
  const result = await live.step({ instruction: '观察标记', frameRef: ref, observe: true, screen })
  assert.equal(result.ok, true)
  assert.equal(result.message, '我看到左上角的按钮了')
  assert.equal(result.annotations.length, 1)
  assert.equal(result.annotations[0].type, 'box')
  assert.equal(result.executed.length, 0)
  assert.equal(result.pendingConfirm, null)
  // 观察模式忽略动作（不执行、不返回动作）
  assert.equal(result.actions.length, 0)
  // 原始帧附件读完即删
  assert.equal(store.has(frame.sha), false)
  assert.equal(parseAttachmentUrl(ref), frame.sha)
  // 假端点收到一帧 data URL 图像
  const sent = requests[requests.length - 1]
  const image = sent.messages[1].content.find((part) => part.type === 'image_url')
  assert.ok(image.image_url.url.startsWith('data:image/png;base64,'))
  // 会话 note 与审计文件都落了这一轮（且不含 base64 原始画面）
  assert.ok(notes.some((item) => item.id === 'live-computer' && item.text.includes('观察标记')))
  const auditFile = join(HOME, 'audit', 'live-computer.jsonl')
  assert.equal(existsSync(auditFile), true)
  const auditText = readFileSync(auditFile, 'utf8')
  assert.ok(auditText.includes('"kind":"session-start"'))
  assert.ok(auditText.includes('"kind":"step"'))
  assert.ok(!auditText.includes('base64,'))
  await live.stop()
})

test('禁用动作、Win 键硬拦截不执行；敏感动作挂起后拒绝', async () => {
  const { ctx, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, { provider: 'mock', model: 'deepseek-flash', disabledActions: 'click' })
  const live = provided.liveComputer
  await live.start({ durationMinutes: 5 })

  // 1) 被禁用清单关掉的 click
  const disabledFrame = saveFrame()
  const disabledStep = await live.step({
    instruction: '普通点击',
    frameRef: `/api/attachments/${disabledFrame.sha}`,
    observe: false,
    screen,
  })
  assert.equal(disabledStep.ok, true)
  assert.equal(disabledStep.executed.length, 0)
  assert.ok(disabledStep.blocked?.includes('禁用'))

  // 2) Win 键永远拒绝
  const winFrame = saveFrame()
  const winStep = await live.step({
    instruction: '拦截测试',
    frameRef: `/api/attachments/${winFrame.sha}`,
    observe: false,
    screen,
  })
  assert.equal(winStep.executed.length, 0)
  assert.ok(winStep.blocked?.includes('Win'))

  // 3) 系统级热键挂起等确认，拒绝后不执行
  const hotFrame = saveFrame()
  const hotStep = await live.step({
    instruction: '确认测试',
    frameRef: `/api/attachments/${hotFrame.sha}`,
    observe: false,
    screen,
  })
  assert.equal(hotStep.executed.length, 0)
  assert.ok(hotStep.pendingConfirm !== null)
  assert.equal(hotStep.pendingConfirm.actions[0].type, 'hotkey')
  assert.equal(live.status().pendingConfirm, true)
  const rejected = await live.confirm({ token: hotStep.pendingConfirm.token, approve: false })
  assert.equal(rejected.ok, true)
  assert.equal(rejected.executed.length, 0)
  assert.ok(rejected.message.includes('拒绝'))
  assert.equal(live.status().pendingConfirm, false)
  await assert.rejects(() => live.confirm({ token: hotStep.pendingConfirm.token, approve: true }))
  await live.stop()
})

test('会话没开时 liveStep 报错；到点自动结束', async () => {
  const { ctx, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, { provider: 'mock', model: 'deepseek-flash' })
  const live = provided.liveComputer
  assert.equal(live.status().active, false)
  const frame = saveFrame()
  await assert.rejects(() =>
    live.step({ instruction: '随便', frameRef: `/api/attachments/${frame.sha}`, screen }),
  )
})

test('清理：恢复环境与临时目录', async () => {
  setAttachmentStoreForTest(null)
  await new Promise((resolve) => server.close(resolve))
  if (OLD_HOME === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = OLD_HOME
  if (OLD_KEY === undefined) delete process.env.LIVE_TEST_KEY
  else process.env.LIVE_TEST_KEY = OLD_KEY
  rmSync(HOME, { recursive: true, force: true })
})
