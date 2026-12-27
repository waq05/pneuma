/**
 * 实时链路 wiring 测试：假宿主 + 本地假 Qwen WebSocket 服务，验证
 * 实时开会话 → session.update → 音频/图片上行 → 工具调用 → 标注事件 → 工具栏回填 → 停止。
 *
 * 前置：`pnpm run build`（import 的是 lib/ 产物）。
 * 单独跑：node src/packages/live-computer/tests/realtime-wiring.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-live-realtime-'))
const OLD_HOME = process.env.DSC_HOME
const OLD_KEY = process.env.DASHSCOPE_API_KEY
process.env.DSC_HOME = HOME
process.env.DASHSCOPE_API_KEY = 'sk-test-not-secret'

const received = []
let socketRef = null
const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await new Promise((resolve) => wss.on('listening', resolve))
const port = wss.address().port
wss.on('connection', (socket, request) => {
  socketRef = socket
  received.push({ kind: 'connection', auth: request.headers.authorization, url: request.url })
  socket.on('message', (data) => {
    let message = null
    try {
      message = JSON.parse(String(data))
    } catch {
      return
    }
    received.push({ kind: 'message', message })
    if (message.type === 'session.update') {
      socket.send(JSON.stringify({ type: 'session.updated' }))
    }
  })
})

const { liveComputerPlugin } = await import('../../../../lib/packages/live-computer/index.js')

function fakeCtx(locals = {}) {
  const events = []
  const notes = []
  const provided = {}
  const sections = []
  const handlers = new Map()
  const ctx = {
    settings: {
      about: () => ({ version: '0', apiVersion: 0, home: HOME, skillsDir: '', pluginsDir: '' }),
      registerSection: (section) => {
        sections.push(section)
        return () => {}
      },
    },
    surfaces: { register: () => () => {} },
    session: {
      current: () => ({
        appendNote: (id, text) => notes.push({ id, text }),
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
    emit: (name, payload) => events.push({ name, payload }),
    provide: (name, value) => {
      provided[name] = value
    },
    effect: (fn) => {
      const off = fn()
      return off
    },
    get: (name) => locals[name],
    logger: { info() {}, warn() {} },
  }
  return { ctx, events, notes, provided, sections, locals, handlers }
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

test('Qwen 实时链路：连接、音频/图片上行、工具调用、标注广播与停止', async () => {
  const { ctx, events, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, {
    realtimeProvider: 'qwen',
    realtimeModel: 'qwen3.8-omni-flash-realtime',
    qwenWsTemplate: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime?model={model}`,
    disabledActions: 'click',
  })
  const live = provided.liveComputer
  const status = live.status()
  assert.equal(status.planner, 'realtime')
  assert.equal(status.provider, 'qwen')
  assert.equal(status.model, 'qwen3.8-omni-flash-realtime')
  assert.ok(Array.isArray(status.providers))
  assert.equal(status.providers[0].id, 'qwen')

  await live.start()
  const started = await live.realtimeStart({ provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' })
  assert.equal(started.realtime?.state, 'connecting')
  assert.equal(await waitFor(() => received.some((item) => item.kind === 'connection')), true)
  const conn = received.find((item) => item.kind === 'connection')
  assert.equal(conn.auth, 'Bearer sk-test-not-secret')
  assert.ok(conn.url.includes('qwen3.8-omni-flash-realtime'))

  // 会话配置：收到 session.update 并回 session.updated → ready 事件
  assert.equal(await waitFor(() => received.some((item) => item.kind === 'message' && item.message.type === 'session.update')), true)
  assert.equal(await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'ready')), true)

  // 音频与图片上行
  await live.realtimeAudio({ audio: 'QUJD' })
  await live.realtimeImage({ image: 'QUJD', screen: { x: 0, y: 0, width: 1920, height: 1080 } })
  assert.equal(
    await waitFor(() => received.some((item) => item.kind === 'message' && item.message.type === 'input_audio_buffer.append')),
    true,
  )
  assert.equal(
    await waitFor(() => received.some((item) => item.kind === 'message' && item.message.type === 'input_image_buffer.append')),
    true,
  )

  // 文字输入
  await live.realtimeText({ text: '帮我看一下屏幕' })
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          item.message.item?.type === 'message',
      ),
    ),
    true,
  )

  // 服务端下发工具调用 → 宿主执行（动作被禁用列表拦下，不会动真实键鼠）→ 回填 function_call_output
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_1',
        type: 'function_call',
        call_id: 'call_1',
        name: 'live_computer',
        arguments: JSON.stringify({
          say: '点左上角菜单',
          annotations: [{ type: 'box', x: 100, y: 120, width: 200, height: 60, text: '菜单' }],
          actions: [{ type: 'click', x: 200, y: 150 }],
        }),
      },
    }),
  )
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) => item.kind === 'message' && item.message.type === 'conversation.item.create' && item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const output = received.find(
    (item) => item.kind === 'message' && item.message.type === 'conversation.item.create' && item.message.item?.type === 'function_call_output',
  )
  assert.equal(output.message.item.call_id, 'call_1')
  const parsedOutput = JSON.parse(output.message.item.output)
  assert.match(parsedOutput.blocked.join('；'), /禁用/)
  const annotationsEvent = events.find((item) => item.name === 'dsc/live-event' && item.payload.type === 'annotations')
  assert.ok(annotationsEvent)
  assert.equal(annotationsEvent.payload.annotations[0].type, 'box')
  assert.equal(annotationsEvent.payload.text, '点左上角菜单')

  // 敏感热键走确认：挂起 → 拒绝 → 回填拒绝结果
  received.length = 0
  await live.realtimeImage({
    image: 'QUJD',
    screen: { x: 0, y: 0, width: 1920, height: 1080 },
    frame: { epoch: 1, revision: 2, capturedAt: Date.now() },
  })
  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_2',
        type: 'function_call',
        call_id: 'call_2',
        name: 'live_computer',
        arguments: JSON.stringify({
          say: '关闭窗口',
          ingress: '1:2',
          annotations: [],
          actions: [{ type: 'hotkey', key: 'alt+f4' }],
        }),
      },
    }),
  )
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'pending-confirm')),
    true,
  )
  const pendingEvent = events.find((item) => item.name === 'dsc/live-event' && item.payload.type === 'pending-confirm')
  const token = pendingEvent.payload.pendingConfirm.token
  assert.equal(live.status().pendingConfirm, true)
  const rejected = await live.confirm({ token, approve: false })
  assert.equal(rejected.ok, true)
  assert.match(rejected.message, /拒绝/)
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) => item.kind === 'message' && item.message.type === 'conversation.item.create' && item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const rejectedOutput = received.find(
    (item) => item.kind === 'message' && item.message.type === 'conversation.item.create' && item.message.item?.type === 'function_call_output',
  )
  assert.match(rejectedOutput.message.item.output, /"ok":false/)

  // 停止：连接关闭并广播 closed
  await live.realtimeStop()
  await live.stop()
  assert.equal(await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'closed')), true)
})

test('实时会话未开 / 无凭据时报可读错误', async () => {
  const { ctx, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, { realtimeProvider: 'qwen' })
  const live = provided.liveComputer
  await assert.rejects(() => live.realtimeStart(), /会话没有开始/)
  await assert.rejects(() => live.realtimeAudio({ audio: 'QUJD' }), /实时会话没有开始/)
  await live.start()
  delete process.env.DASHSCOPE_API_KEY
  await assert.rejects(() => live.realtimeStart(), /DASHSCOPE_API_KEY/)
  process.env.DASHSCOPE_API_KEY = 'sk-test-not-secret'
  await live.stop()
})

test('上下文更新（liveSetContext）与模型 stop 控制动作', async () => {
  const { ctx, events, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, {
    realtimeProvider: 'qwen',
    qwenWsTemplate: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime?model={model}`,
    idleTimeoutSeconds: 0,
  })
  const live = provided.liveComputer
  await live.start({ allowlist: 'chrome' })
  await live.realtimeStart({ provider: 'qwen' })
  assert.equal(await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'ready')), true)

  received.length = 0
  const status = await live.setContext({ text: '我在写周报' })
  assert.equal(status.preferences?.context, '我在写周报')
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          String(item.message.item?.content?.[0]?.text ?? '').includes('我在写周报'),
      ),
    ),
    true,
  )
  const contextMessage = received.find(
    (item) => item.kind === 'message' && item.message.type === 'conversation.item.create',
  )
  assert.match(contextMessage.message.item.content[0].text, /^\[Updated session context/)
  assert.equal(
    received.some((item) => item.kind === 'message' && item.message.type === 'response.create'),
    false,
    '上下文更新不应主动触发一次回复',
  )

  // 模型下发 stop 控制动作：不受白名单限制，结束会话并广播 closed
  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_stop',
        type: 'function_call',
        call_id: 'call_stop',
        name: 'live_computer',
        arguments: JSON.stringify({ say: '结束会话', annotations: [], actions: [{ type: 'stop' }] }),
      },
    }),
  )
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'closed')),
    true,
  )
  assert.equal(live.status().active, false)
  const stopOutput = received.find(
    (item) =>
      item.kind === 'message' &&
      item.message.type === 'conversation.item.create' &&
      item.message.item?.type === 'function_call_output',
  )
  assert.ok(stopOutput)
  assert.equal(JSON.parse(stopOutput.message.item.output).stopping, true)
})

test('空闲超时：实时会话无活动自动结束并广播 closed', async () => {
  const { ctx, events, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, {
    realtimeProvider: 'qwen',
    qwenWsTemplate: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime?model={model}`,
    idleTimeoutSeconds: 1,
  })
  const live = provided.liveComputer
  await live.start()
  await live.realtimeStart({ provider: 'qwen' })
  assert.equal(await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'ready')), true)
  const started = Date.now()
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'closed'), 5000),
    true,
  )
  assert.ok(Date.now() - started >= 800)
  assert.equal(live.status().active, false)
})

test('显式确认、标签/清层事件与 Planner Hold 暂停动作', async () => {
  const { ctx, events, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, {
    realtimeProvider: 'qwen',
    qwenWsTemplate: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime?model={model}`,
    idleTimeoutSeconds: 0,
  })
  const live = provided.liveComputer
  await live.start()
  await live.realtimeStart({ provider: 'qwen' })
  assert.equal(await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'ready')), true)
  received.length = 0

  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_confirm',
        type: 'function_call',
        call_id: 'call_confirm',
        name: 'live_computer',
        arguments: JSON.stringify({
          say: '准备执行',
          label: '步骤一',
          clearAnnotations: true,
          annotations: [{ type: 'box', x: 100, y: 120, width: 80, height: 40, text: '按钮' }],
          confirm: { title: '关闭窗口', detail: '确认要关闭吗' },
          actions: [{ type: 'wait', waitMs: 1 }],
        }),
      },
    }),
  )
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'pending-confirm')),
    true,
  )
  const pendingEvent = events.find((item) => item.name === 'dsc/live-event' && item.payload.type === 'pending-confirm')
  assert.match(pendingEvent.payload.pendingConfirm.reason, /关闭窗口.*确认要关闭吗/)
  assert.equal(pendingEvent.payload.pendingConfirm.actions.length, 1)

  const approved = await live.confirm({ token: pendingEvent.payload.pendingConfirm.token, approve: true })
  assert.equal(approved.ok, true)
  assert.ok(approved.executed.some((action) => action.type === 'wait'))
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'annotations-clear')),
    true,
  )
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'label-updated')),
    true,
  )
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const approvalOutput = received.find(
    (item) =>
      item.kind === 'message' &&
      item.message.type === 'conversation.item.create' &&
      item.message.item?.type === 'function_call_output',
  )
  assert.ok(approvalOutput)
  assert.match(approvalOutput.message.item.output, /"ok":true/)

  const holdStatus = await live.setPlannerHold({ hold: true })
  assert.equal(holdStatus.plannerHold, true)
  assert.equal(
    await waitFor(
      () =>
        events.some(
          (item) =>
            item.name === 'dsc/live-event' && item.payload.type === 'planner-setting' && item.payload.hold === true,
        ),
    ),
    true,
  )
  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_hold',
        type: 'function_call',
        call_id: 'call_hold',
        name: 'live_computer',
        arguments: JSON.stringify({ say: '动作暂停', annotations: [], actions: [{ type: 'wait', waitMs: 1 }] }),
      },
    }),
  )
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const holdOutput = received.find(
    (item) =>
      item.kind === 'message' &&
      item.message.type === 'conversation.item.create' &&
      item.message.item?.type === 'function_call_output',
  )
  const holdPayload = JSON.parse(holdOutput.message.item.output)
  assert.equal(holdPayload.ok, false)
  assert.match(holdPayload.error, /Planner Hold/)
  const released = await live.setPlannerHold({ hold: false })
  assert.equal(released.plannerHold, false)
  const pref = await live.setPreference({ key: 'readback', value: true })
  assert.equal(pref.preferences?.readback, true)
  await assert.rejects(() => live.setPreference({ key: 'bogus', value: true }))
  await live.realtimeStop()
  await live.stop()
})

test('帧新鲜度与 ingress：过期画面的指针动作被拒，过期 annotations.clear 被忽略', async () => {
  const { ctx, events, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, {
    realtimeProvider: 'qwen',
    qwenWsTemplate: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime?model={model}`,
    idleTimeoutSeconds: 0,
    frameFreshnessMs: 1000,
  })
  const live = provided.liveComputer
  await live.start()
  await live.realtimeStart({ provider: 'qwen' })
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'ready')),
    true,
  )

  // 过期帧：5 秒前抓的画面，模型据此点击应被新鲜度窗口拦下
  await live.realtimeImage({
    image: 'QUJD',
    screen: { x: 0, y: 0, width: 1920, height: 1080 },
    frame: { epoch: 1, revision: 1, capturedAt: Date.now() - 5000 },
  })
  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_stale_click',
        type: 'function_call',
        call_id: 'call_stale_click',
        name: 'live_computer',
        arguments: JSON.stringify({
          say: '点一下',
          ingress: '1:1',
          annotations: [],
          actions: [{ type: 'click', x: 10, y: 10 }],
        }),
      },
    }),
  )
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const staleOutput = received.find(
    (item) =>
      item.kind === 'message' &&
      item.message.type === 'conversation.item.create' &&
      item.message.item?.type === 'function_call_output',
  )
  const stalePayload = JSON.parse(staleOutput.message.item.output)
  assert.equal(stalePayload.ok, false)
  assert.match(stalePayload.blocked.join('；'), /画面帧已过期/)
  assert.equal(stalePayload.executed.length, 0)

  // 绑定旧帧的 annotations.clear 应被忽略且不回 safety 之外的清层事件
  const clearsBefore = events.filter(
    (item) => item.name === 'dsc/live-event' && item.payload.type === 'annotations-clear',
  ).length
  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_stale_clear',
        type: 'function_call',
        call_id: 'call_stale_clear',
        name: 'live_computer',
        arguments: JSON.stringify({
          say: '清理',
          clearAnnotations: true,
          ingress: '1:1',
          annotations: [],
          actions: [],
        }),
      },
    }),
  )
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const staleClearOutput = received.find(
    (item) =>
      item.kind === 'message' &&
      item.message.type === 'conversation.item.create' &&
      item.message.item?.type === 'function_call_output',
  )
  assert.match(JSON.parse(staleClearOutput.message.item.output).blocked.join('；'), /清空标注.*已过期/)
  await new Promise((resolve) => setTimeout(resolve, 80))
  const clearsAfterStale = events.filter(
    (item) => item.name === 'dsc/live-event' && item.payload.type === 'annotations-clear',
  ).length
  assert.equal(clearsAfterStale, clearsBefore, '过期 ingress 不应触发 annotations-clear')

  // 新帧（epoch:revision = 1:2）在新鲜窗口内：清层生效
  await live.realtimeImage({
    image: 'QUJD',
    screen: { x: 0, y: 0, width: 1920, height: 1080 },
    frame: { epoch: 1, revision: 2, capturedAt: Date.now() },
  })
  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_fresh_clear',
        type: 'function_call',
        call_id: 'call_fresh_clear',
        name: 'live_computer',
        arguments: JSON.stringify({
          say: '清理',
          clearAnnotations: { ingress: '1:2' },
          annotations: [],
          actions: [],
        }),
      },
    }),
  )
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' &&
          item.payload.type === 'annotations-clear' &&
          clearsBefore + 1 <=
            events.filter((x) => x.name === 'dsc/live-event' && x.payload.type === 'annotations-clear').length,
      ),
    ),
    true,
  )
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const freshClearOutput = received.find(
    (item) =>
      item.kind === 'message' &&
      item.message.type === 'conversation.item.create' &&
      item.message.item?.type === 'function_call_output',
  )
  assert.equal(JSON.parse(freshClearOutput.message.item.output).ok, true)
  await live.realtimeStop()
  await live.stop()
})

test('voice-activity 与模型 Planner Hold / Directive 事件源', async () => {
  const { ctx, events, provided } = fakeCtx()
  liveComputerPlugin.apply(ctx, {
    realtimeProvider: 'qwen',
    qwenWsTemplate: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime?model={model}`,
    idleTimeoutSeconds: 0,
  })
  const live = provided.liveComputer
  await live.start()
  await live.realtimeStart({ provider: 'qwen' })
  assert.equal(
    await waitFor(() => events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'ready')),
    true,
  )

  socketRef.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }))
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' &&
          item.payload.type === 'voice-activity' &&
          item.payload.active === true &&
          item.payload.source === 'user',
      ),
    ),
    true,
  )
  socketRef.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }))
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' &&
          item.payload.type === 'voice-activity' &&
          item.payload.active === false &&
          item.payload.source === 'user',
      ),
    ),
    true,
  )

  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_hold_model',
        type: 'function_call',
        call_id: 'call_hold_model',
        name: 'live_computer',
        arguments: JSON.stringify({
          say: '先暂停',
          hold: true,
          directive: '先别动，等我确认',
          annotations: [],
          actions: [{ type: 'wait', waitMs: 1 }],
        }),
      },
    }),
  )
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'conversation.item.create' &&
          item.message.item?.type === 'function_call_output',
      ),
    ),
    true,
  )
  const holdOutput = received.find(
    (item) =>
      item.kind === 'message' &&
      item.message.type === 'conversation.item.create' &&
      item.message.item?.type === 'function_call_output',
  )
  const holdPayload = JSON.parse(holdOutput.message.item.output)
  assert.equal(holdPayload.plannerHold, true)
  assert.match(holdPayload.blocked.join('；'), /Planner Hold/)
  assert.equal(live.status().plannerHold, true)
  assert.ok(
    events.some(
      (item) =>
        item.name === 'dsc/live-event' &&
        item.payload.type === 'planner-setting' &&
        item.payload.hold === true &&
        item.payload.text === '先别动，等我确认',
    ),
  )

  received.length = 0
  socketRef.send(
    JSON.stringify({
      type: 'response.output_item.done',
      item: {
        id: 'item_resume_model',
        type: 'function_call',
        call_id: 'call_resume_model',
        name: 'live_computer',
        arguments: JSON.stringify({ say: '恢复', hold: false, directive: '继续', annotations: [], actions: [] }),
      },
    }),
  )
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' &&
          item.payload.type === 'planner-setting' &&
          item.payload.hold === false &&
          item.payload.text === '继续',
      ),
    ),
    true,
  )
  assert.equal(live.status().plannerHold, false)
  await live.realtimeStop()
  await live.stop()
})

test('唤醒词监听：设置开关、手动 commit 转写、口令命中与偏好广播', async () => {
  const { ctx, events, provided, sections } = fakeCtx()
  liveComputerPlugin.apply(ctx, {
    realtimeProvider: 'qwen',
    qwenWsTemplate: `ws://127.0.0.1:${String(port)}/api-ws/v1/realtime?model={model}`,
    wakeWordEnabled: false,
  })
  const live = provided.liveComputer
  assert.equal(live.status().wake?.enabled, false)
  assert.equal(live.status().preferences?.wakeWordEnabled, false)
  assert.equal(live.status().preferences?.wakeWordPhrase, 'hey skydive')
  await assert.rejects(() => live.wakeStart(), /唤醒词/)
  await assert.rejects(() => live.wakeStart(), /wakeWordEnabled/)

  // 设置页保存开关 → 广播 preferences 事件，状态立即生效
  const section = sections.at(-1)
  assert.ok(section)
  assert.equal(section.save('wakeWordEnabled', true), undefined)
  assert.ok(events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'preferences'))
  const enabled = live.status()
  assert.equal(enabled.preferences?.wakeWordEnabled, true)
  assert.equal(enabled.wake?.enabled, true)

  received.length = 0
  await live.wakeStart()
  assert.equal(await waitFor(() => received.some((item) => item.kind === 'connection')), true)
  assert.equal(
    await waitFor(() => received.some((item) => item.kind === 'message' && item.message.type === 'session.update')),
    true,
  )
  const wakeUpdate = received.find((item) => item.kind === 'message' && item.message.type === 'session.update').message
  assert.deepEqual(wakeUpdate.session.modalities, ['text'])
  assert.equal(wakeUpdate.session.turn_detection, null)
  assert.equal(wakeUpdate.session.tools, undefined)
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' && item.payload.type === 'wake-state' && item.payload.active === true,
      ),
    ),
    true,
  )
  assert.equal(live.status().wake?.engine, 'qwen')

  // 音频块 + commit 上行
  received.length = 0
  await live.wakeAudio({ audio: 'QUJD' })
  await live.wakeCommit()
  assert.equal(
    await waitFor(() =>
      received.some(
        (item) =>
          item.kind === 'message' &&
          item.message.type === 'input_audio_buffer.append' &&
          item.message.audio === 'QUJD',
      ),
    ),
    true,
  )
  assert.equal(
    await waitFor(() =>
      received.some((item) => item.kind === 'message' && item.message.type === 'input_audio_buffer.commit'),
    ),
    true,
  )

  // 口令命中：广播 wake-held 状态变化 + wake-detected，并关闭唤醒连接
  const beforeDetects = events.filter(
    (item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-detected',
  ).length
  socketRef.send(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Hey, Sky Dive!',
    }),
  )
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' &&
          item.payload.type === 'wake-detected' &&
          item.payload.text === 'hey skydive',
      ),
    ),
    true,
  )
  assert.equal(
    events.filter((item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-detected').length,
    beforeDetects + 1,
  )
  assert.ok(
    events.some(
      (item) =>
        item.name === 'dsc/live-event' && item.payload.type === 'wake-state' && item.payload.active === false,
    ),
  )
  assert.equal(live.status().wake?.listening, false)

  // 未命中口令的转写不触发唤醒；再次开启后仍可监听
  await live.wakeStart()
  assert.equal(
    await waitFor(
      () =>
        events.filter(
          (item) =>
            item.name === 'dsc/live-event' && item.payload.type === 'wake-state' && item.payload.active === true,
        ).length >= 2,
    ),
    true,
  )
  socketRef.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }))
  socketRef.send(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '打开浏览器',
    }),
  )
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(
    events.filter((item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-detected').length,
    beforeDetects + 1,
  )

  // 用户改唤醒词：保存后立即按新口令匹配（无需重启宿主）
  assert.ok(section.save('wakeWordPhrase', '  !!!  '))
  assert.equal(section.save('wakeWordPhrase', ' 小屏小屏 '), undefined)
  assert.equal(live.status().preferences?.wakeWordPhrase, '小屏小屏')
  socketRef.send(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '小屏小屏，打开浏览器',
    }),
  )
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' &&
          item.payload.type === 'wake-detected' &&
          item.payload.text === '小屏小屏',
      ),
    ),
    true,
  )
  assert.equal(
    events.filter((item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-detected').length,
    beforeDetects + 2,
  )
  assert.equal(live.status().wake?.listening, false)

  // 会话开始/停止与唤醒互斥：wakeStart 在会话中报错，stop 后 wakeStop 幂等
  await live.wakeStop()
  await live.start()
  await assert.rejects(() => live.wakeStart(), /会话进行中/)
  await live.stop()
  await live.wakeStop()

  // 关掉开关恢复默认状态
  assert.equal(section.save('wakeWordEnabled', false), undefined)
  assert.equal(live.status().preferences?.wakeWordEnabled, false)
})

test('清理假服务与临时目录', async () => {
  for (const client of wss.clients) client.terminate()
  await new Promise((resolve) => wss.close(resolve))
  if (OLD_HOME === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = OLD_HOME
  if (OLD_KEY === undefined) delete process.env.DASHSCOPE_API_KEY
  else process.env.DASHSCOPE_API_KEY = OLD_KEY
  rmSync(HOME, { recursive: true, force: true })
})

test('本地唤醒：wakeWordAsr=local 用 localAsr 识别片段并命中口令', async () => {
  const calls = []
  let nextText = '今天天气不错'
  let ready = true
  const localAsr = {
    ready: () => ready,
    status: () => ({
      ready,
      phase: ready ? 'standby' : 'unprepared',
      ...(ready ? {} : { problem: '还没有下载本地语音识别模型' }),
    }),
    transcribe: async (input) => {
      calls.push(input)
      return { text: nextText, audioSeconds: 0.2, inferenceSeconds: 0.01 }
    },
  }
  const { ctx, events, provided, sections } = fakeCtx({ localAsr })
  liveComputerPlugin.apply(ctx, { wakeWordEnabled: true, wakeWordAsr: 'local', realtimeProvider: 'fallback' })
  const live = provided.liveComputer
  assert.equal(live.status().preferences?.wakeWordAsr, 'local')
  await live.wakeStart()
  const started = live.status()
  assert.equal(started.wake?.listening, true)
  assert.equal(started.wake?.state, 'ready')
  assert.equal(started.wake?.engine, 'local')
  assert.equal(
    events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-state' && item.payload.active === true),
    true,
  )

  const chunk = Buffer.alloc(3200, 5).toString('base64')
  await live.wakeAudio({ audio: chunk })
  await live.wakeCommit()
  assert.equal(await waitFor(() => calls.length === 1), true)
  assert.equal(calls[0].language, 'auto')
  const wav = Buffer.from(calls[0].audio)
  assert.equal(wav.subarray(0, 4).toString('latin1'), 'RIFF')
  assert.equal(wav.length, 44 + 3200)
  // 未命中口令：继续监听，不广播 wake-detected
  assert.equal(
    events.filter((item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-detected').length,
    0,
  )
  assert.equal(live.status().wake?.listening, true)

  nextText = 'hey skydive 帮我看一下'
  await live.wakeAudio({ audio: chunk })
  await live.wakeCommit()
  assert.equal(await waitFor(() => calls.length === 2), true)
  assert.equal(
    await waitFor(() =>
      events.some((item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-detected'),
    ),
    true,
  )
  const detected = events.find(
    (item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-detected',
  )
  assert.equal(detected.payload.text, 'hey skydive')
  assert.equal(live.status().wake?.listening, false)
  const states = events.filter((item) => item.name === 'dsc/live-event' && item.payload.type === 'wake-state')
  assert.equal(states.at(-1).payload.active, false)

  // 自定义口令：设置保存后本地唤醒按新口令匹配
  const section = sections.at(-1)
  assert.ok(section.save('wakeWordPhrase', '!!'))
  assert.equal(section.save('wakeWordPhrase', '小屏小屏'), undefined)
  nextText = '小屏小屏 帮我看一下'
  await live.wakeStart()
  await live.wakeAudio({ audio: chunk })
  await live.wakeCommit()
  assert.equal(await waitFor(() => calls.length === 3), true)
  assert.equal(
    await waitFor(() =>
      events.some(
        (item) =>
          item.name === 'dsc/live-event' &&
          item.payload.type === 'wake-detected' &&
          item.payload.text === '小屏小屏',
      ),
    ),
    true,
  )
  assert.equal(live.status().wake?.listening, false)

  // 本地模型未就绪时给出可读错误
  ready = false
  await assert.rejects(() => live.wakeStart(), /本地离线|没准备好/)
  await live.wakeStop()
})

test('唤醒引擎 auto：本地模型就绪时优先本地，不需要 Qwen 凭据', async () => {
  const oldKey = process.env.DASHSCOPE_API_KEY
  delete process.env.DASHSCOPE_API_KEY
  try {
    const localAsr = {
      ready: () => true,
      status: () => ({ ready: true, phase: 'standby' }),
      transcribe: async () => ({ text: 'hello', audioSeconds: 0.1, inferenceSeconds: 0.01 }),
    }
    const { ctx, provided } = fakeCtx({ localAsr })
    liveComputerPlugin.apply(ctx, { wakeWordEnabled: true, wakeWordAsr: 'auto', realtimeProvider: 'qwen' })
    const live = provided.liveComputer
    const status = await live.wakeStart()
    assert.equal(status.wake?.engine, 'local')
    assert.equal(status.wake?.listening, true)
    await live.wakeStop()
  } finally {
    if (oldKey === undefined) delete process.env.DASHSCOPE_API_KEY
    else process.env.DASHSCOPE_API_KEY = oldKey
  }
})
