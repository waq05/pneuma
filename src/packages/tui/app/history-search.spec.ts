/**
 * history-search 测试：大小写/子串、去重与最近优先、循环选择、accept/cancel 还原 draft。
 *
 * @module dsc/packages/tui/app/history-search.spec
 */
import { describe, expect, test } from 'vitest'
import {
  accept,
  cancel,
  createHistorySearch,
  cycleMatch,
  searchMatches,
  updateQuery,
} from './history-search.js'

describe('searchMatches', () => {
  test('不区分大小写、子串匹配，按历史顺序（最近优先）并去重', () => {
    const history = ['git status', 'npm test', 'GIT commit', 'git status']
    const matches = searchMatches(history, 'git')
    expect(matches).toEqual([
      { index: 0, text: 'git status', ranges: [{ start: 0, end: 3 }] },
      { index: 2, text: 'GIT commit', ranges: [{ start: 0, end: 3 }] },
    ])
  })

  test('返回全部非重叠高亮区间', () => {
    const matches = searchMatches(['foo barfoo'], 'foo')
    expect(matches).toEqual([
      {
        index: 0,
        text: 'foo barfoo',
        ranges: [
          { start: 0, end: 3 },
          { start: 7, end: 10 },
        ],
      },
    ])
  })

  test('空查询匹配全部（去重后、无高亮区间）', () => {
    const matches = searchMatches(['same', 'same', 'other'], '')
    expect(matches).toEqual([
      { index: 0, text: 'same', ranges: [] },
      { index: 2, text: 'other', ranges: [] },
    ])
  })

  test('无匹配返回空数组；正则元字符按字面匹配', () => {
    expect(searchMatches(['alpha', 'beta'], 'zzz')).toEqual([])
    expect(searchMatches(['a+b', 'aaab'], 'a+b')).toEqual([
      { index: 0, text: 'a+b', ranges: [{ start: 0, end: 3 }] },
    ])
  })

  test('CJK 子串高亮区间使用 UTF-16 offset', () => {
    expect(searchMatches(['你好世界', 'hello'], '世界')).toEqual([
      { index: 0, text: '你好世界', ranges: [{ start: 2, end: 4 }] },
    ])
  })
})

describe('createHistorySearch / updateQuery / cycleMatch', () => {
  const history = ['one', 'two', 'three']

  test('初始状态匹配全部历史、选中最近一条、preview 为选中项', () => {
    const state = createHistorySearch(history, 'draft')
    expect(state.draft).toBe('draft')
    expect(state.query).toBe('')
    expect(state.active).toBe(true)
    expect(state.matches.map((match) => match.text)).toEqual(['one', 'two', 'three'])
    expect(state.selectedIndex).toBe(0)
    expect(state.preview).toBe('one')
  })

  test('updateQuery 重置选中到第一条；无匹配时 preview 回退 draft', () => {
    let state = createHistorySearch(history, 'draft')
    state = updateQuery(state, 'o')
    expect(state.query).toBe('o')
    expect(state.matches.map((match) => match.text)).toEqual(['one', 'two'])
    expect(state.selectedIndex).toBe(0)
    expect(state.preview).toBe('one')

    state = updateQuery(state, 'hr')
    expect(state.matches).toEqual([
      { index: 2, text: 'three', ranges: [{ start: 1, end: 3 }] },
    ])
    expect(state.preview).toBe('three')

    state = updateQuery(state, 'zzz')
    expect(state.matches).toEqual([])
    expect(state.selectedIndex).toBe(-1)
    expect(state.preview).toBe('draft')
  })

  test('cycleMatch 正反双向回绕', () => {
    let state = createHistorySearch(history, '')
    expect(state.selectedIndex).toBe(0)
    state = cycleMatch(state, 1)
    expect(state.selectedIndex).toBe(1)
    expect(state.preview).toBe('two')
    state = cycleMatch(state, 1)
    expect(state.selectedIndex).toBe(2)
    expect(state.preview).toBe('three')
    state = cycleMatch(state, 1)
    expect(state.selectedIndex).toBe(0)
    expect(state.preview).toBe('one')
    state = cycleMatch(state, -1)
    expect(state.selectedIndex).toBe(2)
    expect(state.preview).toBe('three')
    expect(cycleMatch(state, 0)).toBe(state)
  })

  test('无匹配时 cycleMatch 原样返回', () => {
    let state = createHistorySearch(history, 'draft')
    state = updateQuery(state, 'zzz')
    expect(cycleMatch(state, 1)).toBe(state)
    expect(cycleMatch(state, -1)).toBe(state)
  })

  test('单条匹配时循环仍停在该条', () => {
    let state = createHistorySearch(['only'], '')
    state = cycleMatch(state, 1)
    expect(state.selectedIndex).toBe(0)
    state = cycleMatch(state, -1)
    expect(state.selectedIndex).toBe(0)
  })
})

describe('accept / cancel', () => {
  const history = ['one', 'two', 'three']

  test('accept 返回选中匹配并退出搜索', () => {
    let state = createHistorySearch(history, 'draft')
    state = updateQuery(state, 't')
    expect(state.matches.map((match) => match.text)).toEqual(['two', 'three'])
    state = cycleMatch(state, 1)
    expect(state.selectedIndex).toBe(1)
    const result = accept(state)
    expect(result.value).toBe('three')
    expect(result.state.active).toBe(false)
    expect(result.state.preview).toBe('three')
  })

  test('无匹配时 accept 回退 draft', () => {
    let state = createHistorySearch(history, 'draft')
    state = updateQuery(state, 'zzz')
    expect(accept(state).value).toBe('draft')
  })

  test('cancel 还原 draft 并清空查询/选中', () => {
    let state = createHistorySearch(history, 'draft')
    state = updateQuery(state, 't')
    state = cycleMatch(state, 1)
    const result = cancel(state)
    expect(result.value).toBe('draft')
    expect(result.state.draft).toBe('draft')
    expect(result.state.active).toBe(false)
    expect(result.state.query).toBe('')
    expect(result.state.selectedIndex).toBe(-1)
    expect(result.state.preview).toBe('draft')
    expect(result.state.matches.map((match) => match.text)).toEqual(['one', 'two', 'three'])
  })

  test('空历史：安全打开、查询、接受与取消', () => {
    let state = createHistorySearch([], 'draft')
    expect(state.matches).toEqual([])
    expect(state.selectedIndex).toBe(-1)
    expect(state.preview).toBe('draft')
    state = updateQuery(state, 'abc')
    expect(state.selectedIndex).toBe(-1)
    expect(accept(state).value).toBe('draft')
    expect(cancel(state).value).toBe('draft')
  })
})
