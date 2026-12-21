/**
 * main-permissions.ts 的单测（Node 内置 test runner；不依赖 Electron）。
 *
 * 运行：node --test desktop/electron/main/main-permissions.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mainWindowPermissionAllowed } from './main-permissions.ts'

test('media 只放麦克风（audio），摄像头（video）与未知类型明确拒绝', () => {
  assert.equal(mainWindowPermissionAllowed('media', ['audio']), true)
  assert.equal(mainWindowPermissionAllowed('media', 'audio'), true)
  assert.equal(mainWindowPermissionAllowed('media', ['audio', 'video']), false)
  assert.equal(mainWindowPermissionAllowed('media', ['video']), false)
  assert.equal(mainWindowPermissionAllowed('media', 'video'), false)
  assert.equal(mainWindowPermissionAllowed('media', 'unknown'), false)
  assert.equal(mainWindowPermissionAllowed('media', []), false)
  assert.equal(mainWindowPermissionAllowed('media', undefined), false)
})

test('display-capture / clipboard-sanitized-write 保留，其它权限拒绝', () => {
  assert.equal(mainWindowPermissionAllowed('display-capture'), true)
  assert.equal(mainWindowPermissionAllowed('clipboard-sanitized-write'), true)
  assert.equal(mainWindowPermissionAllowed('geolocation'), false)
  assert.equal(mainWindowPermissionAllowed('notifications'), false)
  assert.equal(mainWindowPermissionAllowed('clipboard-read'), false)
  assert.equal(mainWindowPermissionAllowed('unknown'), false)
})
