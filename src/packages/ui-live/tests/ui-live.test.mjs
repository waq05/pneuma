/**
 * @pneuma/ui-live 的包级测试：钉装配形状、词典键对齐与 README 两段。
 *
 * 前置：`pnpm run build`（package-tests 统一要求）。
 * 单独跑：node src/packages/ui-live/tests/ui-live.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

test('装配形状：包元数据、cordis 行与界面入口声明', () => {
  const pkg = JSON.parse(read('../package.json'))
  assert.equal(pkg.name, '@pneuma/ui-live')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.pneuma.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.pneuma.order, 370)
  assert.equal(pkg.pneuma.client.platform, 'pneuma')
  // 版本跟产品号走：读根版本对账，不写死字面量（避免每次发版都漏改这条测试）。
  const rootVersion = JSON.parse(read('../../../../package.json')).version
  assert.equal(pkg.version, rootVersion)
  assert.equal(pkg.pneuma.client.api, `^${rootVersion}`)
  assert.equal(pkg.exports['./client'], './ui/ui.tsx')
  const patch = read('../cordis.patch.yml')
  assert.match(patch, /-\s*id:\s*ui-live/)
  assert.ok(patch.includes("name: '@pneuma/ui-live'"))
  assert.ok(!/disabled:\s*true/.test(patch))
  const index = read('../index.ts')
  assert.ok(index.includes("export const name = 'ui-live'"))
  assert.ok(index.includes('export function apply(): void {}'))
})

test('README 的 Model Experience 与 Known Limitations 两段都在', () => {
  const readme = read('../README.md')
  assert.ok(readme.includes('## Model Experience'))
  assert.ok(readme.includes('## Known Limitations'))
})

test('界面词典：中英键集完全一致，英文翻译没有汉字', () => {
  const zh = JSON.parse(read('../locale/ui.zh.json'))
  const en = JSON.parse(read('../locale/ui.en.json'))
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const [key, value] of Object.entries(en)) {
    assert.equal(typeof value, 'string', `${key} 必须是字符串`)
    assert.ok(!/[\u4e00-\u9fff]/.test(value), `${key} 的英文翻译里不该有汉字：${value}`)
  }
  const manifestEn = JSON.parse(read('../locale/en.json'))
  assert.ok(manifestEn.title.length > 0)
  assert.ok(manifestEn.description.length > 0)
})

test('胶囊默认位置在主屏右上角（避开浏览器顶栏），外部关闭会通知渲染层', () => {
  const capsule = read('../../../../desktop/electron/main/live-capsule.ts')
  assert.match(capsule, /area\.x \+ area\.width - CAPSULE_WIDTH - margin/)
  assert.match(capsule, /topInset = 88/)
  assert.match(capsule, /主屏工作区右上角/)
  assert.ok(capsule.includes('dsc:live-capsule-closed'))
})

test('急停快捷键注册失败写 stderr 且不谎报可用', () => {
  const overlay = read('../../../../desktop/electron/main/live-overlay.ts')
  assert.ok(overlay.includes('急停快捷键注册失败'))
  assert.ok(overlay.includes('stopShortcutRegistered: shortcutRegistered'))
  assert.ok(overlay.includes("shortcutRegistered ? STOP_SHORTCUT : ''"))
})
