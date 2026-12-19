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
  foregroundAllowed,
  isActionDisabled,
  parsePlanArgs,
  parseScreenRect,
  physicalPoint,
  splitRules,
} from '../../../../lib/packages/live-computer/safety.js'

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

test('classifyAction：Win 键与凭据/灾难命令硬拒；敏感标记与系统热键要确认', () => {
  assert.equal(classifyAction({ type: 'key', key: 'win+d' }, { confirmSensitive: true }).verdict, 'block')
  assert.equal(
    classifyAction({ type: 'type', text: 'sk-abcdefghijklmnop123456' }, { confirmSensitive: true }).verdict,
    'block',
  )
  assert.equal(classifyAction({ type: 'type', text: 'rm -rf /' }, { confirmSensitive: true }).verdict, 'block')
  assert.equal(classifyAction({ type: 'hotkey', key: 'alt+f4' }, { confirmSensitive: true }).verdict, 'confirm')
  assert.equal(
    classifyAction({ type: 'click', x: 10, y: 10, sensitive: true }, { confirmSensitive: true }).verdict,
    'confirm',
  )
  assert.equal(
    classifyAction({ type: 'click', x: 10, y: 10, sensitive: true }, { confirmSensitive: false }).verdict,
    'allow',
  )
  assert.equal(classifyAction({ type: 'hotkey', key: 'ctrl+c' }, { confirmSensitive: true }).verdict, 'allow')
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

test('describeAction 输出可读摘要', () => {
  assert.equal(describeAction({ type: 'click', x: 1, y: 2 }), 'click(1,2)')
  assert.equal(describeAction({ type: 'type', text: 'hello' }), 'type "hello"')
  assert.equal(describeAction({ type: 'hotkey', key: 'ctrl+c' }), 'hotkey ctrl+c')
})
