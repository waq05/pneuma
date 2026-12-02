/**
 * 整轮改动预算（`budgetTurnChanges`）：单文件有 800 行上限，但 50 个文件能把一条
 * `turnDiff` 拼到 6.28MB（2026-12-02 实测），所以整轮还要再收一道总行数预算。
 *
 * 这里钉四件事：
 *   1. 没超预算的文件**引用原样**（帧管线按对象引用判「变了没有」，白换引用会白重渲染）；
 *   2. 超预算只砍尾巴、逐行保留，砍过的标 `truncated`；
 *   3. 预算耗尽后的文件保留路径与增删计数、丢掉差异段（界面还能列出来）；
 *   4. 预算边界（正好等于）不误标截断。
 *
 * @module dsc/core/turn-diff-budget.spec
 */
import { describe, expect, test } from 'vitest'
import { budgetTurnChanges, TURN_DIFF_LINE_LIMIT } from './tools/fs-tools.js'
import type { FileChangeSummary } from './tools.js'

/** 造一份 n 行的单段差异。 */
function fileOf(path: string, lines: number): FileChangeSummary {
  return {
    path,
    added: lines,
    removed: 0,
    hunks: [{
      oldStart: 1,
      oldCount: 0,
      newStart: 1,
      newCount: lines,
      lines: Array.from({ length: lines }, (_, index) => ({
        kind: 'add' as const,
        text: `line ${String(index)}`,
        oldLine: null,
        newLine: index + 1,
      })),
    }],
    status: 'added',
  }
}

function lineCount(file: FileChangeSummary): number {
  return file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
}

describe('budgetTurnChanges', () => {
  test('整轮没超预算：一条都不动，文件引用也不换', () => {
    const a = fileOf('a.ts', 10)
    const b = fileOf('b.ts', 20)
    const out = budgetTurnChanges([a, b], 1000)
    expect(out).toEqual([a, b])
    expect(out[0]).toBe(a)
    expect(out[1]).toBe(b)
  })

  test('正好等于预算：不标截断', () => {
    const a = fileOf('a.ts', 400)
    const out = budgetTurnChanges([a], 400)
    expect(out[0]).toBe(a)
    expect(out[0]?.truncated).toBeUndefined()
  })

  test('超预算：先来的文件按行保留、后面的丢差异段并标截断', () => {
    const a = fileOf('a.ts', 300)
    const b = fileOf('b.ts', 300)
    const out = budgetTurnChanges([a, b], 400)
    expect(lineCount(out[0]!)).toBe(300)
    expect(out[0]?.truncated).toBeUndefined()
    expect(lineCount(out[1]!)).toBe(100)
    expect(out[1]?.truncated).toBe(true)
    // 计数与路径是读数，不是差异段：砍了也要留着
    expect(out[1]?.path).toBe('b.ts')
    expect(out[1]?.added).toBe(300)
    expect(out[1]?.status).toBe('added')
  })

  test('预算耗尽后的文件：hunks 空、仍标截断、路径与计数保留', () => {
    const a = fileOf('a.ts', 500)
    const b = fileOf('b.ts', 10)
    const c = fileOf('c.ts', 7)
    const out = budgetTurnChanges([a, b, c], 400)
    expect(lineCount(out[0]!)).toBe(400)
    expect(out[1]?.hunks).toEqual([])
    expect(out[1]?.truncated).toBe(true)
    expect(out[2]?.hunks).toEqual([])
    expect(out[2]?.truncated).toBe(true)
    expect(out[1]?.added).toBe(10)
  })

  test('limit=0：全部丢差异段', () => {
    const out = budgetTurnChanges([fileOf('a.ts', 3)], 0)
    expect(out[0]?.hunks).toEqual([])
    expect(out[0]?.truncated).toBe(true)
  })

  test('缺省预算是 4000 行（产物按原样返回的引用）', () => {
    expect(TURN_DIFF_LINE_LIMIT).toBe(4000)
  })
})
