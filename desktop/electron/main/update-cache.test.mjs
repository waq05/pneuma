/**
 * update-cache 纯逻辑单测（Node 内置 test runner，不依赖 Electron）。
 *
 * 运行：node --test desktop/electron/main/update-cache.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { hasUpdateCacheMeta, restoreCachedUpdate, updateCachePatch } from './update-cache.ts'

const versionParts = (value) =>
  value
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number(part))

const newer = (cached, current) => {
  const left = versionParts(cached)
  const right = versionParts(current)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0
    const b = right[index] ?? 0
    if (a !== b) return a > b
  }
  return false
}

test('updateCachePatch：带安装器时把版本、页面地址、资产名与大小全量写齐', () => {
  assert.deepEqual(
    updateCachePatch(
      {
        version: 'v0.10.0',
        pageUrl: 'https://github.com/waq05/pneuma/releases/tag/v0.10.0',
        assetName: 'pneuma-setup-0.10.0.exe',
        size: 147028340,
      },
      123,
    ),
    {
      lastUpdateCheckAt: 123,
      lastUpdateVersion: 'v0.10.0',
      lastUpdatePageUrl: 'https://github.com/waq05/pneuma/releases/tag/v0.10.0',
      lastUpdateAsset: 'pneuma-setup-0.10.0.exe',
      lastUpdateAssetSize: 147028340,
    },
  )
})

test('updateCachePatch：没有安装器时保留发布页并清掉旧资产字段', () => {
  const patch = updateCachePatch(
    { version: 'v0.10.0', pageUrl: 'https://example.test/release' },
    456,
  )
  assert.equal(patch.lastUpdatePageUrl, 'https://example.test/release')
  assert.equal(patch.lastUpdateAsset, '')
  assert.equal(patch.lastUpdateAssetSize, 0)
  assert.equal(hasUpdateCacheMeta(patch), true)
})

test('restoreCachedUpdate：新格式缓存还原出版本、发布页、资产名与大小', () => {
  const saved = updateCachePatch(
    {
      version: 'v0.10.0',
      pageUrl: 'https://github.com/waq05/pneuma/releases/tag/v0.10.0',
      assetName: 'pneuma-setup-0.10.0.exe',
      size: 147028340,
    },
    123,
  )
  assert.deepEqual(restoreCachedUpdate(saved, '0.9.4', newer, () => false), {
    status: 'available',
    current: '0.9.4',
    version: 'v0.10.0',
    pageUrl: 'https://github.com/waq05/pneuma/releases/tag/v0.10.0',
    assetName: 'pneuma-setup-0.10.0.exe',
    size: 147028340,
  })
})

test('restoreCachedUpdate：盘上安装包还在时标 downloaded', () => {
  const saved = updateCachePatch(
    {
      version: 'v0.10.0',
      pageUrl: 'https://example.test/release',
      assetName: 'pneuma-setup-0.10.0.exe',
      size: 100,
    },
    123,
  )
  const restored = restoreCachedUpdate(saved, '0.9.4', newer, (name) => name === 'pneuma-setup-0.10.0.exe')
  assert.equal(restored?.downloaded, true)
})

test('restoreCachedUpdate：旧格式缓存（只有版本号）不还原，交给启动检查重新拉', () => {
  const legacy = { lastUpdateCheckAt: 1, lastUpdateVersion: 'v0.10.0' }
  assert.equal(hasUpdateCacheMeta(legacy), false)
  assert.equal(restoreCachedUpdate(legacy, '0.9.4', newer, () => false), null)
})

test('restoreCachedUpdate：版本不新 / 空版本 / 无发布页无资产都不误还原', () => {
  assert.equal(
    restoreCachedUpdate(updateCachePatch({ version: 'v0.9.4' }, 1), '0.9.4', newer, () => false),
    null,
  )
  assert.equal(restoreCachedUpdate(updateCachePatch({}, 1), '0.9.4', newer, () => false), null)
  const onlyPage = restoreCachedUpdate(
    updateCachePatch({ version: 'v9.9.9', pageUrl: 'https://example.test/r' }, 1),
    '0.9.4',
    newer,
    () => false,
  )
  assert.deepEqual(onlyPage, {
    status: 'available',
    current: '0.9.4',
    version: 'v9.9.9',
    pageUrl: 'https://example.test/r',
  })
})

test('restoreCachedUpdate：大小非法时不带 size，不抛错', () => {
  const saved = {
    ...updateCachePatch({ version: 'v9.9.9', assetName: 'pneuma-setup-9.9.9.exe' }, 1),
    lastUpdateAssetSize: Number.NaN,
  }
  const restored = restoreCachedUpdate(saved, '0.9.4', newer, () => false)
  assert.deepEqual(restored, {
    status: 'available',
    current: '0.9.4',
    version: 'v9.9.9',
    assetName: 'pneuma-setup-9.9.9.exe',
  })
})
