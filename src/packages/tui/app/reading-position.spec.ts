/**
 * 书签与阅读位置测试：按会话隔离的 add/remove/toggle/list、位置保存/恢复、heldReading
 * 不被 live 更新覆盖、回底清理、换会话重置与持久化序列化。
 *
 * @module dsc/packages/tui/app/reading-position.spec
 */
import { describe, expect, test } from 'vitest'
import {
  createReadingStore,
  deserializeReadingStore,
  serializeReadingStore,
  type ReadingStoreSnapshot,
} from './reading-position.js'

const position = (entryId: number, line: number, scrollOffset = 0, ratio = 0) => ({
  anchor: { entryId, line },
  scrollOffset,
  ratio,
})

describe('① 书签 add / remove / toggle / list 按会话 key', () => {
  test('新增自动分配 id、默认锚点与时间；列表返回拷贝且按会话隔离', () => {
    let now = 1000
    const store = createReadingStore({ now: () => now })
    const first = store.addBookmark('s1', {
      entryId: 7,
      line: 3,
      label: '重点',
    })
    expect(first.id).toBe('bm-1')
    expect(first.entryAnchor).toBe('7')
    expect(first.createdAt).toBe(1000)
    expect(first).toEqual({
      id: 'bm-1',
      entryId: 7,
      entryAnchor: '7',
      line: 3,
      label: '重点',
      createdAt: 1000,
    })

    now = 2000
    const second = store.addBookmark('s1', {
      entryId: 9,
      entryAnchor: 'live-tail',
      line: 0,
      label: '回看',
    })
    expect(second.id).toBe('bm-2')
    expect(second.createdAt).toBe(2000)

    const other = store.add('s2', { entryId: 1, line: 0, label: '另一会话' })
    expect(other.id).not.toBe(first.id)

    expect(store.listBookmarks('s1').map((item) => item.id)).toEqual(['bm-1', 'bm-2'])
    expect(store.list('s2').map((item) => item.label)).toEqual(['另一会话'])
    expect(store.listBookmarks('missing')).toEqual([])

    // 返回的是拷贝：改它不影响仓库存档。
    const listed = store.listBookmarks('s1')
    listed[0]!.label = '被改坏'
    listed.push(first)
    expect(store.listBookmarks('s1')).toHaveLength(2)
    expect(store.listBookmarks('s1')[0]!.label).toBe('重点')
  })

  test('remove 按 id 且只删对应会话；remove 别名可用', () => {
    const store = createReadingStore({ now: () => 1 })
    const bookmark = store.addBookmark('s1', { entryId: 1, line: 0 })
    expect(store.removeBookmark('s2', bookmark.id)).toBe(false)
    expect(store.removeBookmark('s1', 'nope')).toBe(false)
    expect(store.remove('s1', bookmark.id)).toBe(true)
    expect(store.listBookmarks('s1')).toEqual([])
    expect(store.removeBookmark('s1', bookmark.id)).toBe(false)
  })

  test('toggle 同位置：已有则删除返回 null，没有则新增返回书签；也可按 id 匹配', () => {
    const store = createReadingStore({ now: () => 500 })
    const added = store.toggle('s1', {
      entryId: 3,
      entryAnchor: 'entry-3',
      line: 2,
      label: '标记',
    })
    expect(added).not.toBeNull()
    expect(store.list('s1')).toHaveLength(1)

    const removed = store.toggle('s1', {
      entryId: 3,
      entryAnchor: 'entry-3',
      line: 2,
    })
    expect(removed).toBeNull()
    expect(store.list('s1')).toEqual([])

    // 不同锚点 / 不同行不算同位置。
    const one = store.addBookmark('s1', { entryId: 3, entryAnchor: 'a', line: 1 })
    expect(store.toggle('s1', { entryId: 3, entryAnchor: 'b', line: 1 })).not.toBeNull()
    expect(store.list('s1')).toHaveLength(2)
    expect(store.toggle('s1', { entryId: 3, entryAnchor: 'a', line: 1, id: one.id })).toBeNull()
    expect(store.hasBookmark('s1', { entryId: 3, entryAnchor: 'a', line: 1 })).toBe(false)
    expect(store.hasBookmark('s1', { entryId: 3, entryAnchor: 'b', line: 1 })).toBe(true)
  })

  test('clearBookmarks 返回清掉的条数', () => {
    const store = createReadingStore({ now: () => 1 })
    store.addBookmark('s1', { entryId: 1, line: 0 })
    store.addBookmark('s1', { entryId: 2, line: 0 })
    expect(store.clearBookmarks('s1')).toBe(2)
    expect(store.clearBookmarks('s1')).toBe(0)
  })
})

describe('② 阅读位置保存 / 恢复与 heldReading 语义', () => {
  test('savePosition 规整数字字段与比例，返回拷贝', () => {
    let now = 100
    const store = createReadingStore({ now: () => now })
    const saved = store.savePosition('s1', {
      anchor: { entryId: 4, line: 2 },
      scrollOffset: 5,
      ratio: 1.7,
    })
    expect(saved).toEqual({
      anchor: { entryId: 4, line: 2 },
      scrollOffset: 5,
      ratio: 1,
      savedAt: 100,
    })
    saved.anchor.line = 99
    expect(store.getPosition('s1')?.anchor.line).toBe(2)

    now = 200
    const clampedLine = store.savePosition('s1', {
      anchor: { entryId: 4, line: -3 },
      ratio: -2,
    })
    expect(clampedLine.anchor.line).toBe(0)
    expect(clampedLine.ratio).toBe(0)
    expect(clampedLine.savedAt).toBe(200)
  })

  test('holdPosition 按住后 live 更新不覆盖；用户显式保存仍可更新', () => {
    let now = 300
    const store = createReadingStore({ now: () => now })
    const held = store.holdPosition('s1', {
      ...position(10, 4, 12, 0.25),
      savedAt: 301,
    })
    expect(store.isReadingHeld('s1')).toBe(true)
    expect(store.isReadingHeld('s2')).toBe(false)
    expect(store.getHeldReading('s1')).toEqual(held)
    expect(store.getHeldReading('s2')).toBeNull()
    expect(store.restorePosition('s1')).toEqual(held)

    // live 跟尾更新：不许覆盖按住的位置。
    const live = store.updateLivePosition('s1', {
      ...position(99, 0, 0, 0.9),
      savedAt: 400,
    })
    expect(live).toEqual(held)
    expect(store.getPosition('s1')).toEqual(held)
    expect(store.getHeldReading('s1')).toEqual(held)

    // 用户继续往下翻并显式保存：按住的位置跟着人走。
    const moved = store.savePosition('s1', {
      ...position(12, 1, 2, 0.3),
      savedAt: 500,
    })
    expect(moved.anchor).toEqual({ entryId: 12, line: 1 })
    expect(store.getHeldReading('s1')).toEqual(moved)
    expect(store.updateLivePosition('s1', { ...position(100, 0), savedAt: 600 })).toEqual(moved)

    // 换一个会话的 live 更新不受 s1 按住影响。
    const otherLive = store.updateLivePosition('s2', { ...position(2, 0), savedAt: 700 })
    expect(otherLive.anchor).toEqual({ entryId: 2, line: 0 })
    expect(store.getPosition('s2')).toEqual(otherLive)
  })

  test('returnToBottom 清理 heldReading，可顺带保存贴底位置；之后 live 恢复写入', () => {
    const store = createReadingStore({ now: () => 1000 })
    store.holdPosition('s1', { ...position(5, 3, 8, 0.5), savedAt: 1100 })
    expect(store.returnToBottom('s2')).toBe(false)
    expect(store.isReadingHeld('s1')).toBe(true)

    const cleared = store.returnToBottom('s1', {
      ...position(20, 0, 0, 1),
      savedAt: 1200,
    })
    expect(cleared).toBe(true)
    expect(store.isReadingHeld('s1')).toBe(false)
    expect(store.getHeldReading()).toBeNull()
    expect(store.getPosition('s1')).toEqual({
      anchor: { entryId: 20, line: 0 },
      scrollOffset: 0,
      ratio: 1,
      savedAt: 1200,
    })
    expect(store.restorePosition('s1')).toEqual(store.getPosition('s1'))

    // 回底后不再是回看态：live 更新照常写入。
    const live = store.updateLivePosition('s1', { ...position(21, 0, 0, 1), savedAt: 1300 })
    expect(live.anchor.entryId).toBe(21)
    expect(store.getPosition('s1')?.anchor.entryId).toBe(21)

    // returnToBottom 不传 position 也能只清按住状态（保留之前保存的位置）。
    store.holdPosition('s2', { ...position(2, 2), savedAt: 1400 })
    expect(store.returnToBottom('s2')).toBe(true)
    expect(store.getPosition('s2')?.anchor).toEqual({ entryId: 2, line: 2 })
  })

  test('clearHeldReading 只清按住状态，不写位置', () => {
    const store = createReadingStore({ now: () => 1 })
    store.holdPosition('s1', { ...position(3, 3), savedAt: 2 })
    expect(store.clearHeldReading('s2')).toBe(false)
    expect(store.clearHeldReading('s1')).toBe(true)
    expect(store.isReadingHeld()).toBe(false)
    expect(store.getPosition('s1')?.anchor).toEqual({ entryId: 3, line: 3 })
  })

  test('resetOnConversationChange 清 heldReading 但保留各会话存档；同会话重复调用不重置', () => {
    let now = 10
    const store = createReadingStore({ now: () => now, activeConversationKey: 's1' })
    store.addBookmark('s1', { entryId: 1, line: 0 })
    store.holdPosition('s1', { ...position(1, 2), savedAt: 11 })
    store.savePosition('s2', { ...position(2, 4), savedAt: 12 })

    expect(store.resetOnConversationChange('s2')).toBe(true)
    expect(store.isReadingHeld('s1')).toBe(false)
    expect(store.getActiveConversationKey()).toBe('s2')
    // 存档与书签都还在。
    expect(store.getPosition('s1')?.anchor).toEqual({ entryId: 1, line: 2 })
    expect(store.getPosition('s2')?.anchor).toEqual({ entryId: 2, line: 4 })
    expect(store.listBookmarks('s1')).toHaveLength(1)

    // 同一会话重复声明不打断新的按住状态。
    store.holdPosition('s2', { ...position(2, 5), savedAt: 13 })
    expect(store.resetOnConversationChange('s2')).toBe(false)
    expect(store.isReadingHeld('s2')).toBe(true)

    now = 20
    expect(store.resetOnConversationChange('s3')).toBe(true)
    expect(store.isReadingHeld()).toBe(false)
    expect(store.getActiveConversationKey()).toBe('s3')
  })
})

describe('③ 持久化序列化与容错加载', () => {
  test('persist 收到可 JSON 序列化快照；新仓库从 JSON 字符串恢复书签 / 位置 / 按住态', () => {
    let persistedText = ''
    const store = createReadingStore({
      now: () => 1000,
      persist: (snapshot) => {
        persistedText = serializeReadingStore(snapshot)
      },
    })
    const bookmark = store.addBookmark('s1', {
      entryId: 8,
      entryAnchor: 'stable-8',
      line: 5,
      label: '稍后看',
      createdAt: 1001,
    })
    store.savePosition('s1', { anchor: { entryId: 8, line: 5 }, scrollOffset: 2, ratio: 0.5, savedAt: 1002 })
    store.holdPosition('s1', { anchor: { entryId: 8, line: 6 }, scrollOffset: 3, ratio: 0.6, savedAt: 1003 })
    store.resetOnConversationChange('s2')

    const parsed = JSON.parse(persistedText) as ReadingStoreSnapshot
    expect(parsed.version).toBe(1)
    expect(parsed.bookmarks['s1']).toEqual([bookmark])
    expect(parsed.positions['s1']?.anchor).toEqual({ entryId: 8, line: 6 })
    expect(parsed.heldReading).toBeNull()
    expect(parsed.activeConversationKey).toBe('s2')

    const restored = createReadingStore({
      now: () => 9999,
      load: () => persistedText,
    })
    expect(restored.listBookmarks('s1')).toEqual([bookmark])
    expect(restored.getPosition('s1')).toEqual({
      anchor: { entryId: 8, line: 6 },
      scrollOffset: 3,
      ratio: 0.6,
      savedAt: 1003,
    })
    expect(restored.getActiveConversationKey()).toBe('s2')
    expect(restored.snapshot()).toEqual(store.snapshot())
  })

  test('按住态也随快照持久化，恢复后 live 更新仍不覆盖', () => {
    let persisted = ''
    const first = createReadingStore({
      now: () => 10,
      persist: (snapshot) => {
        persisted = JSON.stringify(snapshot)
      },
    })
    first.holdPosition('s1', { ...position(4, 2, 1, 0.2), savedAt: 11 })
    const second = createReadingStore({ load: () => persisted, now: () => 20 })
    expect(second.isReadingHeld('s1')).toBe(true)
    expect(second.getHeldReading('s1')?.anchor).toEqual({ entryId: 4, line: 2 })
    const afterLive = second.updateLivePosition('s1', { ...position(9, 9), savedAt: 30 })
    expect(afterLive.anchor).toEqual({ entryId: 4, line: 2 })
  })

  test('serialize / deserialize 往返一致；坏 JSON、坏字段被跳过但不抛错', () => {
    const snapshot: ReadingStoreSnapshot = {
      version: 1,
      bookmarks: {
        s1: [{ id: 'b1', entryId: 1, entryAnchor: 'a', line: 2, label: 'x', createdAt: 10 }],
      },
      positions: {
        s1: { anchor: { entryId: 1, line: 2 }, scrollOffset: 0, ratio: 0.5, savedAt: 20 },
      },
      heldReading: {
        sessionKey: 's1',
        position: { anchor: { entryId: 1, line: 2 }, scrollOffset: 0, ratio: 0.5, savedAt: 20 },
      },
      activeConversationKey: 's1',
    }
    const text = serializeReadingStore(snapshot)
    expect(deserializeReadingStore(text)).toEqual(snapshot)

    expect(deserializeReadingStore('{not json')).toEqual({
      version: 1,
      bookmarks: {},
      positions: {},
      heldReading: null,
    })
    expect(deserializeReadingStore(null)).toEqual({
      version: 1,
      bookmarks: {},
      positions: {},
      heldReading: null,
    })

    const messy = deserializeReadingStore({
      version: 1,
      bookmarks: {
        s1: [
          { id: '', entryId: 1, entryAnchor: 'bad', line: 0, label: '', createdAt: 1 },
          { id: 'ok', entryId: 2, entryAnchor: 'good', line: 1, label: 'ok', createdAt: 5 },
        ],
        s2: 'not-an-array',
      },
      positions: {
        s1: { anchor: { entryId: 1, line: 2 }, savedAt: 50, ratio: 3 },
        s2: { anchor: { entryId: 'x', line: 0 }, savedAt: 1 },
      },
      heldReading: { sessionKey: 's1', position: { anchor: { nope: true } } },
      activeConversationKey: 123,
    } as unknown as ReadingStoreSnapshot)
    expect(messy.bookmarks['s1']?.map((item) => item.id)).toEqual(['ok'])
    expect(messy.bookmarks['s2']).toBeUndefined()
    expect(messy.positions['s1']).toMatchObject({ ratio: 1, savedAt: 50 })
    expect(messy.positions['s2']).toBeUndefined()
    expect(messy.heldReading).toBeNull()
    expect(messy.activeConversationKey).toBeUndefined()

    // load 抛错时退回空仓库，不拦启动。
    const broken = createReadingStore({
      load: () => {
        throw new Error('disk gone')
      },
    })
    expect(broken.listBookmarks('s1')).toEqual([])
    expect(broken.getPosition('s1')).toBeNull()
  })

  test('persist 收到的是深拷贝：回调里改快照不影响仓库内部状态', () => {
    const store = createReadingStore({
      now: () => 1,
      persist: (snapshot) => {
        const bookmark = snapshot.bookmarks['s1']?.[0]
        if (bookmark !== undefined) bookmark.label = 'hacked'
        if (snapshot.positions['s1'] !== undefined) snapshot.positions['s1'].anchor.line = 999
      },
    })
    store.addBookmark('s1', { entryId: 1, line: 0, label: 'clean' })
    store.savePosition('s1', { anchor: { entryId: 1, line: 0 }, savedAt: 2 })
    expect(store.listBookmarks('s1')[0]!.label).toBe('clean')
    expect(store.getPosition('s1')?.anchor.line).toBe(0)
  })
})
