/**
 * 工作树的两个判断：谁在用这棵树、凭什么拒绝删除。
 *
 * 这两条错了的后果都是「删掉别人正在写的目录」，而它在界面上表现为「会话莫名其妙报错」，
 * 离真因隔得很远。所以规则是纯函数、逐条钉住：
 *   [1] `sessionsUnder`：两种归属（worktree.root 相等 / cwd 落在树里）都要认，兄弟目录不算；
 *   [2] `removalRefusal`：在跑的不删、有改动要确认、目录已没了就只清登记；
 *   [3] 反向对照：只按 cwd 前缀判会把兄弟目录算成「在用」，于是永远删不掉。
 *
 * @module dsc/plugins/worktree/tests/worktree
 */
import { describe, expect, test } from 'vitest'
import { removalRefusal, sessionsUnder } from '../sessions.js'

const ROOT = 'C:\\data\\worktrees\\3f2a\\numa'

describe('sessionsUnder：谁在用这棵树', () => {
  test('worktree.root 相等的会话算在用', () => {
    const rows = [{ id: 'a', cwd: ROOT, worktree: { root: ROOT } }]
    expect(sessionsUnder(rows, ROOT)).toEqual(['a'])
  })

  test('cwd 落在树里（同目录 fork 的子会话、没写 worktree 字段的会话）也算', () => {
    const rows = [
      { id: 'child', cwd: `${ROOT}\\packages\\ui` },
      { id: 'teammate', cwd: ROOT },
    ]
    expect(sessionsUnder(rows, ROOT).sort()).toEqual(['child', 'teammate'])
  })

  test('主检出的会话不算', () => {
    const rows = [{ id: 'main', cwd: 'C:\\code\\numa' }]
    expect(sessionsUnder(rows, ROOT)).toEqual([])
  })

  test('兄弟目录不算（前缀相同但是另一棵树）', () => {
    const rows = [{ id: 'sibling', cwd: `${ROOT}-backup` }]
    expect(sessionsUnder(rows, ROOT)).toEqual([])
  })

  test('cwd 为空串的会话不算（头行损坏的会话，别让它挡住删除）', () => {
    const rows = [{ id: 'broken', cwd: '' }]
    expect(sessionsUnder(rows, ROOT)).toEqual([])
  })

  test('两条归属同时命中只算一次', () => {
    const rows = [{ id: 'a', cwd: ROOT, worktree: { root: ROOT } }]
    expect(sessionsUnder(rows, ROOT)).toEqual(['a'])
  })
})

describe('removalRefusal：凭什么拒绝删除', () => {
  test('有会话在跑：拒，理由是在运行', () => {
    const refusal = removalRefusal({ dirty: false, force: false, running: 1, users: 1 })
    expect(refusal?.code).toBe('worktree-in-use')
    expect(refusal?.message).toContain('正在运行')
  })

  test('有改动且没要求丢弃：拒，理由是有改动', () => {
    const refusal = removalRefusal({ dirty: true, force: false, running: 0, users: 0 })
    expect(refusal?.code).toBe('worktree-dirty')
  })

  test('有改动但用户确认丢弃：允许', () => {
    expect(removalRefusal({ dirty: true, force: true, running: 0, users: 0 })).toBeNull()
  })

  test('干净且空闲：允许（会话之后按目录不存在降级）', () => {
    expect(removalRefusal({ dirty: false, force: false, running: 0, users: 2 })).toBeNull()
  })

  test('目录已不存在（dirty 读不到）：不拒，交给调用方清失效登记', () => {
    expect(removalRefusal({ dirty: null, force: false, running: 0, users: 0 })).toBeNull()
  })

  test('有一条在跑时，即使没有改动也拒（在跑优先于改动）', () => {
    expect(removalRefusal({ dirty: false, force: true, running: 2, users: 3 })?.code).toBe('worktree-in-use')
  })
})

describe('反向对照：只按字符串前缀判归属会永远删不掉', () => {
  test('朴素 startsWith 把兄弟目录算成在用（本测试不是空转）', () => {
    const naive = (root: string, cwd: string): boolean => cwd.startsWith(root)
    expect(naive(ROOT, `${ROOT}-backup`)).toBe(true)
    expect(sessionsUnder([{ id: 'sibling', cwd: `${ROOT}-backup` }], ROOT)).toEqual([])
  })
})
