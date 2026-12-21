/**
 * @pneuma/live-computer 的包级测试：钉装配形状、规划净化、安全裁决与坐标换算。
 *
 * 前置：`pnpm run build`（import 的是 lib/ 产物）。
 * 单独跑：node src/packages/live-computer/tests/live-computer.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  classifyAction,
  describeAction,
  disabledNameOf,
  FRESHNESS_GUARDED_TYPES,
  foregroundAllowed,
  isActionDisabled,
  normalizeActionType,
  parsePlanArgs,
  parseScreenRect,
  physicalPoint,
  splitRules,
} from '../../../../lib/packages/live-computer/safety.js'
import { createWinInput, INPUT_SIZE, keyNameToCode } from '../../../../lib/packages/live-computer/koffi-input.js'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

test('装配形状：包元数据、cordis 行与插件导出', async () => {
  const pkg = JSON.parse(read('../package.json'))
  assert.equal(pkg.name, '@pneuma/live-computer')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.pneuma.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.pneuma.settingsSection, 'live-computer')
  const patch = read('../cordis.patch.yml')
  assert.match(patch, /-\s*id:\s*live-computer/)
  assert.ok(patch.includes("name: '@pneuma/live-computer'"))
  assert.ok(patch.includes('disabled: true'))
  const mod = await import('../../../../lib/packages/live-computer/index.js')
  assert.equal(typeof mod.liveComputerPlugin, 'object')
  assert.equal(mod.liveComputerPlugin.name, 'live-computer')
  assert.equal(typeof mod.liveComputerPlugin.apply, 'function')
})

test('README 的 Model Experience 与 Known Limitations 两段都在', () => {
  const readme = read('../README.md')
  assert.ok(readme.includes('## Model Experience'))
  assert.ok(readme.includes('## Known Limitations'))
})

test('parsePlanArgs：净化脏 JSON、夹取归一化坐标、截断超量动作', () => {
  const plan = parsePlanArgs({
    say: '  点左上角的菜单  ',
    annotations: [
      { type: 'box', x: 100, y: 120, width: 80, height: 40, text: '菜单' },
      { type: 'arrow', x: -5, y: 1500, toX: 300, toY: 300 },
      { type: 'ink', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] },
      { type: 'nope', x: 1, y: 2 },
    ],
    actions: [
      { type: 'click', x: 200, y: 300 },
      { type: 'click', x: 200 },
      { type: 'type', text: '你好' },
      { type: 'hotkey', key: 'ctrl+c' },
      { type: 'bogus', x: 1, y: 2 },
      { type: 'wait', waitMs: 999999 },
      { type: 'scroll', x: 500, y: 500, amount: 120 },
    ],
  })
  assert.equal(plan.say, '点左上角的菜单')
  const box = plan.annotations.find((a) => a.type === 'box')
  assert.deepEqual({ x: box.x, y: box.y, width: box.width, height: box.height }, { x: 100, y: 120, width: 80, height: 40 })
  const arrow = plan.annotations.find((a) => a.type === 'arrow')
  assert.equal(arrow.x, 0)
  assert.equal(arrow.y, 1000)
  assert.equal(plan.annotations.length, 3)
  const click = plan.actions[0]
  assert.deepEqual({ type: click.type, x: click.x, y: click.y }, { type: 'click', x: 200, y: 300 })
  assert.ok(plan.notes.some((n) => n.includes('click') && n.includes('缺坐标')))
  const wait = plan.actions.find((a) => a.type === 'wait')
  assert.equal(wait.waitMs, 30000)
  const scroll = plan.actions.find((a) => a.type === 'scroll')
  assert.equal(scroll.amount, 30)
  assert.equal(plan.actions.length, 5)
})

test('parsePlanArgs：支持带 ``` 围栏的 JSON 字符串；非法返回空计划并记 notes', () => {
  const fenced = '```json\n{"say":"好","annotations":[],"actions":[]}\n```'
  const plan = parsePlanArgs(fenced)
  assert.equal(plan.say, '好')
  const broken = parsePlanArgs('not json')
  assert.equal(broken.say, '')
  assert.equal(broken.actions.length, 0)
  assert.equal(broken.notes.length, 1)
})

test('classifyAction：Win 键与凭据/灾难命令硬拒；type/key/hotkey 默认确认，点击类默认放行', () => {
  assert.equal(classifyAction({ type: 'key', key: 'win+d' }, { confirmSensitive: true }).verdict, 'block')
  assert.equal(classifyAction({ type: 'key', key: 'sk-abcdefghijklmnop123456' }, { confirmSensitive: true }).verdict, 'block')
  assert.equal(classifyAction({ type: 'hotkey', key: 'ctrl+sk-abcdefghijklmnop123456' }, { confirmSensitive: true }).verdict, 'block')
  assert.equal(
    classifyAction({ type: 'type', text: 'sk-abcdefghijklmnop123456' }, { confirmSensitive: true }).verdict,
    'block',
  )
  assert.equal(classifyAction({ type: 'type', text: 'rm -rf /' }, { confirmSensitive: true }).verdict, 'block')
  assert.equal(classifyAction({ type: 'hotkey', key: 'alt+f4' }, { confirmSensitive: true }).verdict, 'confirm')
  assert.equal(classifyAction({ type: 'type', text: '普通文本' }, { confirmSensitive: true }).verdict, 'confirm')
  assert.equal(classifyAction({ type: 'key', key: 'enter' }, { confirmSensitive: true }).verdict, 'confirm')
  assert.equal(classifyAction({ type: 'hotkey', key: 'ctrl+c' }, { confirmSensitive: true }).verdict, 'confirm')
  // sensitive:false 不能绕过输入类的默认确认；confirmSensitive 关闭也不影响默认确认
  assert.equal(
    classifyAction({ type: 'type', text: '普通文本', sensitive: false }, { confirmSensitive: true }).verdict,
    'confirm',
  )
  assert.equal(classifyAction({ type: 'type', text: '普通文本' }, { confirmSensitive: false }).verdict, 'confirm')
  assert.equal(
    classifyAction({ type: 'click', x: 10, y: 10, sensitive: true }, { confirmSensitive: true }).verdict,
    'confirm',
  )
  assert.equal(
    classifyAction({ type: 'click', x: 10, y: 10, sensitive: true }, { confirmSensitive: false }).verdict,
    'allow',
  )
  assert.equal(classifyAction({ type: 'click', x: 10, y: 10 }, { confirmSensitive: true }).verdict, 'allow')
})

test('禁用动作与白名单：click 归并双击/右键，hotkey 归并键，空白名单不限', () => {
  assert.equal(disabledNameOf('double_click'), 'click')
  assert.equal(disabledNameOf('right_click'), 'click')
  assert.equal(disabledNameOf('hotkey'), 'key')
  const disabled = new Set(splitRules('click,key'))
  assert.equal(isActionDisabled('double_click', disabled), true)
  assert.equal(isActionDisabled('hotkey', disabled), true)
  assert.equal(isActionDisabled('type', disabled), false)
  assert.equal(foregroundAllowed([], 'anything.exe', 'anything'), true)
  assert.equal(foregroundAllowed(['chrome', '记事本'], 'chrome.exe', '新标签页'), true)
  assert.equal(foregroundAllowed(['记事本'], 'notepad.exe', '无标题 - 记事本'), true)
  assert.equal(foregroundAllowed(['chrome'], 'notepad.exe', '无标题 - 记事本'), false)
})

test('坐标换算与屏幕矩形校验：归一化 0–1000 → 物理屏幕像素', () => {
  const screen = parseScreenRect({ x: 0, y: 0, width: 1920, height: 1080 })
  assert.deepEqual(screen, { x: 0, y: 0, width: 1920, height: 1080 })
  assert.equal(parseScreenRect({ x: 0, y: 0, width: 0, height: 1080 }), null)
  assert.equal(parseScreenRect(null), null)
  assert.deepEqual(physicalPoint(0, 0, screen), { x: 0, y: 0 })
  assert.deepEqual(physicalPoint(1000, 1000, screen), { x: 1919, y: 1079 })
  assert.deepEqual(physicalPoint(500, 500, { x: 100, y: 200, width: 1001, height: 501 }), { x: 600, y: 450 })
})

test('parsePlanArgs：显式确认、顶部标签与清层字段', () => {
  const plan = parsePlanArgs({
    say: '准备执行',
    label: ' 步骤一 ',
    clearAnnotations: true,
    confirm: { title: '确认关闭', detail: '将关闭当前窗口' },
    annotations: [],
    actions: [{ type: 'click', x: 1, y: 2 }],
  })
  assert.equal(plan.label, '步骤一')
  assert.equal(plan.clearAnnotations, true)
  assert.deepEqual(plan.confirm, { title: '确认关闭', detail: '将关闭当前窗口' })
  assert.equal(plan.actions.length, 1)

  const actionConfirm = parsePlanArgs({
    say: '需要确认',
    annotations: [],
    actions: [
      { type: 'computer.confirm', title: '删除文件', detail: '不可恢复' },
      { type: 'click', x: 2, y: 3 },
    ],
  })
  assert.deepEqual(actionConfirm.confirm, { title: '删除文件', detail: '不可恢复' })
  assert.equal(actionConfirm.actions.length, 1)
  assert.equal(actionConfirm.actions[0].type, 'click')

  const boolConfirm = parsePlanArgs({ say: '确认一下', confirm: true, annotations: [], actions: [] })
  assert.equal(boolConfirm.confirm?.title, '需要你确认')
})

test('parsePlanArgs：ingress / clearAnnotations 对象 / hold / directive 与新鲜度保护集合', () => {
  const plan = parsePlanArgs({
    say: '准备操作',
    ingress: '2:5',
    directive: '  先别乱点  ',
    hold: true,
    clearAnnotations: { ingress: '2:4' },
    annotations: [],
    actions: [{ type: 'click', x: 1, y: 2 }],
  })
  assert.equal(plan.ingress, '2:5')
  assert.equal(plan.clearIngress, '2:4')
  assert.equal(plan.clearAnnotations, true)
  assert.equal(plan.hold, true)
  assert.equal(plan.directive, '先别乱点')

  const resumed = parsePlanArgs({
    say: '继续',
    planner_setting: { change: { hold: false, directive: '恢复' } },
    annotations: [],
    actions: [],
  })
  assert.equal(resumed.hold, false)
  assert.equal(resumed.directive, '恢复')
  const stringHold = parsePlanArgs({ hold: 'hold', actions: [] })
  assert.equal(stringHold.hold, true)
  const clearIngressOnly = parsePlanArgs({ clearAnnotations: true, clearIngress: 7, actions: [] })
  assert.equal(clearIngressOnly.clearIngress, 7)
  assert.equal(clearIngressOnly.clearAnnotations, true)

  for (const type of ['click', 'move', 'drag', 'scroll', 'type', 'key', 'hotkey']) {
    assert.equal(FRESHNESS_GUARDED_TYPES.has(type), true, `${type} 应受新鲜度保护`)
  }
  for (const type of ['wait', 'release', 'inspect', 'stop', 'hangup']) {
    assert.equal(FRESHNESS_GUARDED_TYPES.has(type), false, `${type} 不应受新鲜度保护`)
  }
})

test('describeAction 输出可读摘要（含脱敏）', () => {
  assert.equal(describeAction({ type: 'click', x: 1, y: 2 }), 'click(1,2)')
  assert.equal(describeAction({ type: 'type', text: 'hello' }), 'type "hello"')
  assert.equal(describeAction({ type: 'hotkey', key: 'ctrl+c' }), 'hotkey ctrl+c')
  assert.equal(describeAction({ type: 'middle_click', x: 3, y: 4 }), 'middle_click(3,4)')
  assert.equal(describeAction({ type: 'release' }), 'release')
  assert.equal(describeAction({ type: 'inspect' }), 'inspect')
  assert.equal(describeAction({ type: 'stop' }), 'stop')
  assert.equal(describeAction({ type: 'hangup' }), 'hangup')
  const secretType = describeAction({ type: 'type', text: 'sk-abcdefghijklmnop123456' })
  assert.ok(!secretType.includes('sk-abcdefghijklmnop123456'))
  assert.match(secretType, /redacted/)
  const secretKey = describeAction({ type: 'key', key: 'sk-abcdefghijklmnop123456' })
  assert.ok(!secretKey.includes('sk-abcdefghijklmnop123456'))
  assert.match(secretKey, /redacted/)
})

test('parsePlanArgs：兼容 computer. 前缀与常见字段别名，新动作齐全', () => {
  assert.equal(normalizeActionType('computer.click'), 'click')
  assert.equal(normalizeActionType('double-click'), 'double_click')
  assert.equal(normalizeActionType('text'), 'type')
  assert.equal(normalizeActionType('sleep'), 'wait')
  const plan = parsePlanArgs({
    say: '别名',
    actions: [
      { type: 'computer.click', x: 10, y: 20, button: 'middle' },
      { type: 'click', x: 30, y: 40, count: 2 },
      { type: 'text', text: '你好' },
      { type: 'sleep', seconds: 0.5 },
      { type: 'hotkey', key: 's', modifiers: ['ctrl', 'shift'] },
      { type: 'scroll', x: 50, y: 50, amount: -2, axis: 'horizontal' },
      { type: 'drag', x: 1, y: 2, x2: 100, y2: 200, durationMs: 500 },
      { type: 'release' },
      { type: 'inspect' },
      { type: 'stop' },
      { type: 'computer.hangup' },
    ],
  })
  assert.equal(plan.actions.length, 11)
  assert.deepEqual(plan.actions.map((a) => a.type), [
    'middle_click',
    'double_click',
    'type',
    'wait',
    'hotkey',
    'scroll',
    'drag',
    'release',
    'inspect',
    'stop',
    'hangup',
  ])
  assert.equal(plan.actions[0].button, 'middle')
  assert.equal(plan.actions[2].text, '你好')
  assert.equal(plan.actions[3].waitMs, 500)
  assert.equal(plan.actions[4].key, 'ctrl+shift+s')
  assert.equal(plan.actions[5].axis, 'horizontal')
  assert.equal(plan.actions[5].amount, -2)
  assert.equal(plan.actions[6].toX, 100)
  assert.equal(plan.actions[6].toY, 200)
  assert.equal(plan.actions[6].durationMs, 500)
})

test('classifyAction / 禁用清单：中键归 click，控制动作始终放行且不可禁用', () => {
  assert.equal(disabledNameOf('middle_click'), 'click')
  const disabled = new Set(['click', 'release'])
  assert.equal(isActionDisabled('middle_click', disabled), true)
  assert.equal(isActionDisabled('release', disabled), false)
  assert.equal(isActionDisabled('inspect', disabled), false)
  assert.equal(isActionDisabled('stop', disabled), false)
  for (const type of ['release', 'inspect', 'stop', 'hangup']) {
    assert.equal(classifyAction({ type, sensitive: true }, { confirmSensitive: true }).verdict, 'allow')
  }
})

test('koffi 输入：中键、横向滚轮、按键组合、释放与 inspect / 可中断等待', async () => {
  const batches = []
  const bindings = {
    sendInput(inputs, buffer, size) {
      const events = []
      for (let index = 0; index < inputs; index += 1) {
        events.push(Buffer.from(buffer.subarray(index * size, (index + 1) * size)))
      }
      batches.push(events)
      return inputs
    },
    vkKeyScanW: () => -1,
    foregroundWindow: () => 0,
    windowText: () => 0,
    windowThreadProcessId: () => 0,
    openProcess: () => 0,
    queryFullProcessImageNameW: () => 0,
    closeHandle: () => 1,
    getSystemMetrics: (index) => (index === 76 || index === 77 ? 0 : index === 78 ? 1920 : 1080),
    asyncKeyState: () => 0,
  }
  const api = createWinInput(bindings)
  const screen = { x: 0, y: 0, width: 1920, height: 1080 }
  const flagOf = (item) => item.readUInt32LE(INPUT_SIZE === 40 ? 20 : 16)
  const vkOf = (item) => item.readUInt16LE(INPUT_SIZE === 40 ? 8 : 4)

  batches.length = 0
  await api.execute({ type: 'middle_click', x: 500, y: 500 }, screen, { actionDelayMs: 0 })
  const middleFlags = batches.flat().map(flagOf)
  assert.ok(middleFlags.includes(0x0020), '应有中键按下')
  assert.ok(middleFlags.includes(0x0040), '应有中键抬起')

  batches.length = 0
  await api.execute({ type: 'scroll', x: 500, y: 500, amount: 2, axis: 'horizontal' }, screen, { actionDelayMs: 0 })
  assert.ok(batches.flat().map(flagOf).includes(0x01000), '应有横向滚轮 HWHEEL')

  batches.length = 0
  api.pressKeys('ctrl+shift+s')
  const keys = batches.flat()
  assert.equal(keys.length, 6)
  assert.deepEqual(keys.map(vkOf), [0x11, 0x10, 0x53, 0x53, 0x10, 0x11])

  batches.length = 0
  await api.execute({ type: 'release' }, screen, { actionDelayMs: 0 })
  const releaseEvents = batches.flat()
  assert.equal(releaseEvents.length, 6, '释放 3 个常见修饰键 + 3 个鼠标键')
  assert.equal(keyNameToCode('apps'), 0x5d)
  assert.equal(keyNameToCode('numpad5'), 0x65)

  const info = api.inspect(screen)
  assert.deepEqual(info.screen, screen)
  assert.deepEqual(info.virtualScreen, { x: 0, y: 0, width: 1920, height: 1080 })

  const controller = new AbortController()
  const waiting = api.execute({ type: 'wait', waitMs: 10_000 }, screen, { actionDelayMs: 0, signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(() => waiting, /取消/)

  // 单字符键（? / +）与 plus 别名走 Unicode 输入，不丢 Shift、也不按 + 切分出空组合
  const keyFlagOf = (item) => item.readUInt32LE(INPUT_SIZE === 40 ? 12 : 8)
  const scanOf = (item) => item.readUInt16LE(INPUT_SIZE === 40 ? 10 : 6)
  for (const [key, expected] of [['?', '?'], ['+', '+'], ['plus', '+']]) {
    batches.length = 0
    await api.execute({ type: 'key', key }, screen, { actionDelayMs: 0 })
    const events = batches.flat()
    assert.equal(events.length, 2, `${key} 应产生按下/抬起两个事件`)
    assert.equal(events[0].readUInt16LE(INPUT_SIZE === 40 ? 8 : 4), 0, 'Unicode 输入 vk=0')
    assert.equal(scanOf(events[0]), expected.charCodeAt(0))
    assert.equal(keyFlagOf(events[0]) & 0x0004, 0x0004, '应带 KEYEVENTF_UNICODE')
    assert.equal(keyFlagOf(events[1]) & 0x0006, 0x0006, '抬起应带 UNICODE|KEYUP')
  }
})

test('koffi 物理键鼠监测：基线已按住的键忽略，释放后再按才算用户接管', () => {
  const down = new Set()
  const bindings = {
    sendInput: () => 0,
    vkKeyScanW: () => -1,
    foregroundWindow: () => 0,
    windowText: () => 0,
    windowThreadProcessId: () => 0,
    openProcess: () => 0,
    queryFullProcessImageNameW: () => 0,
    closeHandle: () => 1,
    getSystemMetrics: (index) => (index === 76 || index === 77 ? 0 : index === 78 ? 1920 : 1080),
    asyncKeyState: (vk) => (down.has(vk) ? -32768 : 0),
  }
  const api = createWinInput(bindings)
  assert.equal(api.probePhysicalInput(), false, '未开始监测时恒为 false')
  down.add(0x41)
  api.beginPhysicalMonitor()
  assert.equal(api.probePhysicalInput(), false, '基线里已经按住的键不算新输入')
  down.clear()
  assert.equal(api.probePhysicalInput(), false, '基线键释放后从基线移除')
  assert.equal(api.probePhysicalInput(), false)
  down.add(0x42)
  assert.equal(api.probePhysicalInput(), true, '释放后再按的新键算用户接管')
  api.endPhysicalMonitor()
  assert.equal(api.probePhysicalInput(), false, '结束监测后不再报告')

  // 鼠标键同样被监测：按下右键也算用户接管
  down.clear()
  api.beginPhysicalMonitor()
  down.add(0x02)
  assert.equal(api.probePhysicalInput(), true)
  api.endPhysicalMonitor()
})
