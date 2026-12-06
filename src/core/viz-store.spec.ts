/**
 * 可视化文档库的单元测试：存取、过期、淘汰、上限。
 *
 * 时间用注入的 `now` 走，不靠真 sleep——过期语义是「写进去的时刻 + TTL」，
 * 让它跟着真实时钟跑只会让用例变慢且偶发。
 */
import { describe, expect, it } from 'vitest'
import { createVizStore, VIZ_MAX_BYTES, VIZ_MAX_DOCS, VIZ_TTL_MS } from './viz-store.js'

describe('viz-store', () => {
  it('存进去再取出来是同一份内容', () => {
    const store = createVizStore()
    const token = store.put('<p>hi</p>')
    expect(store.get(token)).toBe('<p>hi</p>')
    expect(store.size()).toBe(1)
  })

  it('每次存都换一个新编号', () => {
    const store = createVizStore()
    const first = store.put('<p>a</p>')
    const second = store.put('<p>a</p>')
    expect(first).not.toBe(second)
    expect(store.size()).toBe(2)
  })

  it('不存在的编号返回 null', () => {
    expect(createVizStore().get('nope')).toBeNull()
  })

  it('超过 TTL 就取不到，并且从表里删掉', () => {
    let clock = 1_000
    const store = createVizStore({ now: () => clock })
    const token = store.put('<p>x</p>')
    clock += VIZ_TTL_MS + 1
    expect(store.get(token)).toBeNull()
    expect(store.size()).toBe(0)
  })

  it('满额后挤掉最旧的一份', () => {
    let clock = 1_000
    const store = createVizStore({ maxDocs: 2, now: () => clock })
    const first = store.put('<p>1</p>')
    clock += 10
    const second = store.put('<p>2</p>')
    clock += 10
    const third = store.put('<p>3</p>')
    expect(store.get(first)).toBeNull()
    expect(store.get(second)).toBe('<p>2</p>')
    expect(store.get(third)).toBe('<p>3</p>')
    expect(store.size()).toBe(2)
  })

  it('过期的那几份不占名额', () => {
    let clock = 1_000
    const store = createVizStore({ maxDocs: 2, now: () => clock })
    store.put('<p>1</p>')
    clock += VIZ_TTL_MS + 1
    const fresh = store.put('<p>2</p>')
    const newer = store.put('<p>3</p>')
    expect(store.get(fresh)).toBe('<p>2</p>')
    expect(store.get(newer)).toBe('<p>3</p>')
  })

  it('超过单份上限拒绝写入', () => {
    const store = createVizStore()
    expect(() => store.put('x'.repeat(VIZ_MAX_BYTES + 1))).toThrow(/上限/)
    expect(store.size()).toBe(0)
  })

  it('空白内容拒绝写入', () => {
    expect(() => createVizStore().put('   ')).toThrow(/空的/)
  })

  it('上限常量与文档一致（32 份 / 256KB / 30 分钟）', () => {
    expect(VIZ_MAX_DOCS).toBe(32)
    expect(VIZ_MAX_BYTES).toBe(256 * 1024)
    expect(VIZ_TTL_MS).toBe(30 * 60 * 1000)
  })
})
