/**
 * 会话草稿存储：超大草稿截断、总文件体积上限（丢最旧）、空串清除。
 *
 * @module dsc-tui/app/draft-store.spec
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { tempHome } from '../../../../tests/harness.js'

const home = tempHome('dsc-draft-store-')
const originalDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

type DraftMod = typeof import('./draft-store.js')
let mod: DraftMod

beforeAll(async () => {
  mod = await import('./draft-store.js')
})

afterAll(() => {
  if (originalDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = originalDscHome
  home.restore()
})

describe('draft-store 体积上限', () => {
  test('单条草稿超过上限被截断（且不切在代理对中间），空串清除', () => {
    const huge = `${'a'.repeat(mod.MAX_DRAFT_LENGTH - 1)}😀extra`
    mod.saveDraft('big', huge)
    const read = mod.readDraft('big')
    expect(read.length).toBeLessThanOrEqual(mod.MAX_DRAFT_LENGTH)
    // 保留最后一个完整字素：不能以孤立高代理结尾。
    const last = read.charCodeAt(read.length - 1)
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
    expect(read.startsWith('a'.repeat(100))).toBe(true)

    mod.saveDraft('big', '')
    expect(mod.readDraft('big')).toBe('')
  })

  test('总文件体积超限时丢最旧草稿，最新草稿仍可读', () => {
    const chunk = '中'.repeat(Math.floor(mod.MAX_DRAFT_LENGTH / 2))
    for (let index = 0; index < 12; index += 1) {
      mod.saveDraft(`k${String(index)}`, `${String(index)}:${chunk}`)
    }
    const file = join(home.home, '.dsc', 'tui-drafts.json')
    const raw = readFileSync(file, 'utf8')
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(mod.MAX_DRAFT_FILE_BYTES)
    expect(mod.readDraft('k11').startsWith('11:')).toBe(true)
    expect(mod.readDraft('k0')).toBe('')
  })
})
