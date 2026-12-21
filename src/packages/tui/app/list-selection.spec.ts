/**
 * list-selection 测试：过滤、分页/窗口、焦点跟随、多选跨过滤保持。
 *
 * @module dsc/packages/tui/app/list-selection.spec
 */
import { describe, expect, test } from 'vitest'
import {
  createListState,
  filterItems,
  listMoveIndex,
  moveSelection,
  pageMove,
  selectItem,
  setFilter,
  toggleItem,
  visibleWindow,
} from './list-selection.js'

const NUMBERS = Array.from({ length: 10 }, (_, index) => index)

const ROWS = [
  { name: 'alpha', group: 'a', score: 1 },
  { name: 'beta', group: 'b', score: 2 },
  { name: 'alphabet', group: 'b', score: 3 },
  { name: 'gamma', group: 'g', score: 4 },
]

describe('filterItems', () => {
  test('字符串列表：不区分大小写子串，空查询返回浅拷贝', () => {
    const items = ['Alpha', 'beta', 'Gamma']
    expect(filterItems(items, 'BETA')).toEqual(['beta'])
    expect(filterItems(items, 'am')).toEqual(['Gamma'])
    expect(filterItems(items, 'zzz')).toEqual([])
    const all = filterItems(items, '  ')
    expect(all).toEqual(items)
    expect(all).not.toBe(items)
  })

  test('对象列表：字段白名单与取值函数', () => {
    const rows = [
      { id: 1, name: 'Model Alpha', desc: 'fast', tags: ['x'] },
      { id: 2, name: 'Model Beta', desc: 'slow', tags: ['y'] },
    ]
    expect(filterItems(rows, 'alpha', ['name'])).toEqual([rows[0]])
    expect(filterItems(rows, 'slow', ['desc'])).toEqual([rows[1]])
    expect(filterItems(rows, '2', [(item) => item.id])).toEqual([rows[1]])
    expect(filterItems(rows, 'alpha', ['name'])).not.toBe(rows)
  })

  test('对象列表：不给 fields 时搜所有字段（含数组）', () => {
    const rows = [
      { id: 1, name: 'Model Alpha', desc: 'fast', tags: ['x'] },
      { id: 2, name: 'Model Beta', desc: 'slow', tags: ['y'] },
    ]
    expect(filterItems(rows, 'model')).toEqual(rows)
    expect(filterItems(rows, 'fast')).toEqual([rows[0]])
    expect(filterItems(rows, 'y')).toEqual([rows[1]])
  })
})

describe('createListState / visibleWindow 分页与焦点跟随', () => {
  test('初始状态与可见窗口', () => {
    const state = createListState({ items: NUMBERS, total: 10, pageSize: 3 })
    expect(state.items).toHaveLength(10)
    expect(state.filtered).toEqual(NUMBERS)
    expect(state.filteredIndices).toEqual(NUMBERS)
    expect(state.total).toBe(10)
    expect(state.selectedIndex).toBe(0)
    expect(state.windowStart).toBe(0)
    expect(state.selected.size).toBe(0)
    expect(visibleWindow(state, 10)).toEqual({
      start: 0,
      end: 3,
      count: 3,
      total: 10,
      windowStart: 0,
      selectedIndex: 0,
      items: [0, 1, 2],
    })
  })

  test('焦点移动后窗口最小滚动跟随', () => {
    let state = createListState({ items: NUMBERS, total: 10, pageSize: 3 })
    state = moveSelection(state, 1, 10)
    expect(state.selectedIndex).toBe(1)
    expect(state.windowStart).toBe(0)
    state = moveSelection(state, 1, 10)
    expect(state.selectedIndex).toBe(2)
    expect(state.windowStart).toBe(0)
    state = moveSelection(state, 1, 10)
    expect(state.selectedIndex).toBe(3)
    expect(state.windowStart).toBe(1)
    expect(visibleWindow(state, 10)).toMatchObject({
      start: 1,
      end: 4,
      windowStart: 1,
      selectedIndex: 3,
      items: [1, 2, 3],
    })

    state = moveSelection(state, 4, 10)
    expect(state.selectedIndex).toBe(7)
    expect(state.windowStart).toBe(5)
    expect(visibleWindow(state, 10)).toMatchObject({ start: 5, end: 8, items: [5, 6, 7] })

    state = moveSelection(state, -7, 10)
    expect(state.selectedIndex).toBe(0)
    expect(state.windowStart).toBe(0)
    expect(visibleWindow(state, 10)).toMatchObject({ start: 0, end: 3, items: [0, 1, 2] })
  })

  test('loop 与不 loop 的边界行为', () => {
    const state = createListState({ items: [0, 1, 2, 3, 4], total: 5, pageSize: 2 })
    expect(moveSelection(state, -1, 5).selectedIndex).toBe(0)
    const wrappedUp = moveSelection(state, -1, 5, true)
    expect(wrappedUp.selectedIndex).toBe(4)
    expect(visibleWindow(wrappedUp, 5)).toMatchObject({
      start: 3,
      end: 5,
      selectedIndex: 4,
      items: [3, 4],
    })

    const atEnd = selectItem(state, 4, 5)
    expect(moveSelection(atEnd, 1, 5).selectedIndex).toBe(4)
    const wrappedDown = moveSelection(atEnd, 1, 5, true)
    expect(wrappedDown.selectedIndex).toBe(0)
    expect(visibleWindow(wrappedDown, 5)).toMatchObject({ start: 0, end: 2, selectedIndex: 0 })
  })

  test('visibleWindow 显式 total 会夹住焦点与窗口', () => {
    const state = selectItem(createListState({ items: NUMBERS, total: 10, pageSize: 3 }), 8, 10)
    expect(state.windowStart).toBe(6)
    expect(visibleWindow(state, 5)).toMatchObject({
      start: 2,
      end: 5,
      count: 3,
      total: 5,
      windowStart: 2,
      selectedIndex: 4,
      items: [2, 3, 4],
    })
    expect(visibleWindow(state, 0)).toEqual({
      start: 0,
      end: 0,
      count: 0,
      total: 0,
      windowStart: 0,
      selectedIndex: -1,
      items: [],
    })
  })

  test('空列表与空输入', () => {
    const state = createListState({ items: [], pageSize: 3 })
    expect(state.selectedIndex).toBe(-1)
    expect(state.total).toBe(0)
    expect(visibleWindow(state)).toMatchObject({ start: 0, end: 0, count: 0, items: [] })
    expect(moveSelection(state, 1).selectedIndex).toBe(-1)
    expect(pageMove(state, 1).selectedIndex).toBe(-1)
    expect(selectItem(state, 3).selectedIndex).toBe(-1)
    expect(toggleItem(state).selected).toEqual(new Set())
  })

  test('selectItem 夹到合法范围并更新窗口', () => {
    const state = createListState({ items: NUMBERS, total: 10, pageSize: 3 })
    expect(selectItem(state, 99, 10)).toMatchObject({ selectedIndex: 9, windowStart: 7 })
    expect(selectItem(state, -5, 10)).toMatchObject({ selectedIndex: 0, windowStart: 0 })
    expect(selectItem(state, 4, 10)).toMatchObject({ selectedIndex: 4, windowStart: 2 })
  })
})

describe('pageMove', () => {
  test('向下/向上翻页，窗口同步翻页并保证焦点可见', () => {
    const state = createListState({ items: NUMBERS, total: 10, pageSize: 3 })
    let next = pageMove(state, 1, 10)
    expect(next.selectedIndex).toBe(3)
    expect(next.windowStart).toBe(3)
    expect(visibleWindow(next, 10)).toMatchObject({ start: 3, end: 6, items: [3, 4, 5] })

    next = pageMove(next, 1, 10)
    expect(next.selectedIndex).toBe(6)
    expect(next.windowStart).toBe(6)
    expect(visibleWindow(next, 10)).toMatchObject({ start: 6, end: 9, items: [6, 7, 8] })

    next = pageMove(next, 1, 10)
    expect(next.selectedIndex).toBe(9)
    expect(next.windowStart).toBe(7)
    expect(visibleWindow(next, 10)).toMatchObject({
      start: 7,
      end: 10,
      selectedIndex: 9,
      items: [7, 8, 9],
    })

    next = pageMove(next, -1, 10)
    expect(next.selectedIndex).toBe(6)
    expect(visibleWindow(next, 10).items).toContain(6)
  })

  test('loop 翻页回绕；direction 0 不移动', () => {
    const state = createListState({ items: [0, 1, 2, 3, 4], total: 5, pageSize: 2 })
    const wrapped = pageMove(state, -1, 5, true)
    expect(wrapped.selectedIndex).toBe(3)
    expect(visibleWindow(wrapped, 5).items).toContain(3)
    expect(pageMove(state, 0, 5)).toEqual(state)
  })
})

describe('setFilter 与多选 toggleItem', () => {
  test('过滤后重置焦点/窗口，但保留原始下标多选集合', () => {
    let state = createListState({
      items: ROWS,
      pageSize: 2,
      fields: ['name'],
    })
    state = toggleItem(state, 0)
    state = toggleItem(state, 1)
    expect(state.selected).toEqual(new Set([0, 1]))

    state = selectItem(state, 3, 4)
    expect(state.windowStart).toBe(2)

    state = setFilter(state, 'alpha')
    expect(state.filter).toBe('alpha')
    expect(state.filtered).toEqual([ROWS[0], ROWS[2]])
    expect(state.filteredIndices).toEqual([0, 2])
    expect(state.selectedIndex).toBe(0)
    expect(state.windowStart).toBe(0)
    expect(state.total).toBe(2)
    expect(state.selected).toEqual(new Set([0, 1]))

    state = toggleItem(state, 1)
    expect(state.selected).toEqual(new Set([0, 1, 2]))
    state = toggleItem(state, 1)
    expect(state.selected).toEqual(new Set([0, 1]))
    state = toggleItem(state, 0)
    expect(state.selected).toEqual(new Set([1]))
  })

  test('过滤无匹配：空列表、焦点 -1、多选仍在', () => {
    let state = createListState({ items: ROWS, pageSize: 2 })
    state = toggleItem(state, 0)
    state = setFilter(state, 'zzz')
    expect(state.filtered).toEqual([])
    expect(state.filteredIndices).toEqual([])
    expect(state.selectedIndex).toBe(-1)
    expect(state.total).toBe(0)
    expect(visibleWindow(state)).toMatchObject({ count: 0, items: [] })
    expect(state.selected).toEqual(new Set([0]))
  })

  test('toggleItem 默认切当前焦点；越界无操作', () => {
    let state = createListState({ items: ROWS, pageSize: 2 })
    state = selectItem(state, 2)
    state = toggleItem(state)
    expect(state.selected).toEqual(new Set([2]))
    state = toggleItem(state, 99)
    expect(state.selected).toEqual(new Set([2]))
    state = toggleItem(state, -1)
    expect(state.selected).toEqual(new Set([2]))
  })
})

describe('E-11 真实 picker 键盘导航（listMoveIndex）', () => {
  test('↑↓ / PgUp / PgDn / Home / End 与空列表', () => {
    expect(listMoveIndex(0, 5, 'down')).toBe(1)
    expect(listMoveIndex(1, 5, 'up')).toBe(0)
    expect(listMoveIndex(0, 5, 'up')).toBe(0)
    expect(listMoveIndex(4, 5, 'down')).toBe(4)
    expect(listMoveIndex(0, 12, 'pageDown', 10)).toBe(10)
    expect(listMoveIndex(11, 12, 'pageUp', 10)).toBe(1)
    expect(listMoveIndex(5, 12, 'home')).toBe(0)
    expect(listMoveIndex(5, 12, 'end')).toBe(11)
    expect(listMoveIndex(3, 0, 'down')).toBe(0)
    expect(listMoveIndex(3, 0, 'pageDown')).toBe(0)
    expect(listMoveIndex(99, 4, 'home')).toBe(0)
  })
})
