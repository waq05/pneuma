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
import { join, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { startPointErrorText } from '@pneuma/runtime/core/worktree.js'
import { activeSessionsUnder, removalRefusal, sessionsUnder } from '../sessions.js'

const ROOT = resolve('data', 'worktrees', '3f2a', 'numa')

describe('sessionsUnder：谁在用这棵树', () => {
  test('worktree.root 相等的会话算在用', () => {
    const rows = [{ id: 'a', cwd: ROOT, worktree: { root: ROOT } }]
    expect(sessionsUnder(rows, ROOT)).toEqual(['a'])
  })

  test('cwd 落在树里（同目录 fork 的子会话、没写 worktree 字段的会话）也算', () => {
    const rows = [
      { id: 'child', cwd: join(ROOT, 'packages', 'ui') },
      { id: 'teammate', cwd: ROOT },
    ]
    expect(sessionsUnder(rows, ROOT).sort()).toEqual(['child', 'teammate'])
  })

  test('主检出的会话不算', () => {
    const rows = [{ id: 'main', cwd: resolve('code', 'numa') }]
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

describe('归档会话与占用（F-37）', () => {
  test('sessionsUnder 展示包含归档会话（界面仍要列出来并打已归档标记）', () => {
    const rows = [
      { id: 'active', cwd: ROOT },
      { id: 'archived', cwd: ROOT, archived: true },
    ]
    expect(sessionsUnder(rows, ROOT).sort()).toEqual(['active', 'archived'])
  })

  test('activeSessionsUnder 排除归档会话（不算占用、不挡删除）', () => {
    const rows = [
      { id: 'active', cwd: ROOT, worktree: { root: ROOT } },
      { id: 'archived', cwd: ROOT, worktree: { root: ROOT }, archived: true },
      { id: 'archived-child', cwd: join(ROOT, 'packages', 'ui'), archived: true },
    ]
    expect(activeSessionsUnder(rows, ROOT)).toEqual(['active'])
    expect(activeSessionsUnder([{ id: 'old', cwd: ROOT, archived: true }], ROOT)).toEqual([])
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

  test('读不到改动（dirty=null，目录还在）且没强制：拒 git-failed，不当成目录已不存在', () => {
    const refusal = removalRefusal({ dirty: null, force: false, running: 0, users: 0 })
    expect(refusal?.code).toBe('git-failed')
    expect(refusal?.message).toContain('读不到')
    expect(refusal?.message).toContain('强制删除')
  })

  test('读不到改动但用户显式强制：允许（死路有出口，但必须有显式确认）', () => {
    expect(removalRefusal({ dirty: null, force: true, running: 0, users: 0 })).toBeNull()
  })

  test('目录已不存在且没改动（dirty=false）：不拒，交给调用方清失效登记', () => {
    expect(removalRefusal({ dirty: false, force: false, running: 0, users: 0 })).toBeNull()
  })

  test('有一条在跑时，即使没有改动也拒（在跑优先于改动）', () => {
    expect(removalRefusal({ dirty: false, force: true, running: 2, users: 3 })?.code).toBe('worktree-in-use')
  })

  test('有终端开在这棵树里：拒，理由要点出终端（与 ZCode §3.11 同口径）', () => {
    const refusal = removalRefusal({ dirty: false, force: false, running: 0, users: 0, terminals: 1 })
    expect(refusal?.code).toBe('worktree-in-use')
    expect(refusal?.message).toContain('终端')
  })

  test('终端检查优先于有改动检查', () => {
    const refusal = removalRefusal({ dirty: true, force: false, running: 0, users: 0, terminals: 2 })
    expect(refusal?.message).toContain('终端')
  })

  test('源仓库已不存在且有会话在用：拒（无法检查改动，与 ZCode §3.11 同口径）', () => {
    const refusal = removalRefusal({
      dirty: null,
      force: false,
      running: 0,
      users: 1,
      sourceMissing: true,
    })
    expect(refusal?.code).toBe('worktree-in-use')
    expect(refusal?.message).toContain('源仓库已不存在')
    expect(refusal?.message).toContain('1 条会话')
  })

  test('源仓库已不存在但没有会话在用：允许删除', () => {
    expect(
      removalRefusal({ dirty: null, force: false, running: 0, users: 0, sourceMissing: true }),
    ).toBeNull()
  })
})

describe('反向对照：只按字符串前缀判归属会永远删不掉', () => {
  test('朴素 startsWith 把兄弟目录算成在用（本测试不是空转）', () => {
    const naive = (root: string, cwd: string): boolean => cwd.startsWith(root)
    expect(naive(ROOT, `${ROOT}-backup`)).toBe(true)
    expect(sessionsUnder([{ id: 'sibling', cwd: `${ROOT}-backup` }], ROOT)).toEqual([])
  })
})

/**
 * 起点解析不到时那句话。
 *
 * 2026-12-14 现场：用户的会话目录是个 clone 半途失败的仓库（HEAD 停在
 * `refs/heads/.invalid`），界面只显示「解析不到起点：HEAD」——不知道是该提交、还是
 * 该换目录。这两条分支必须说得出人话，且**不能**把 `Needed a single revision` 当解释。
 */
describe('startPointErrorText：起点解析不到时说什么', () => {
  const BROKEN = "fatal: Needed a single revision\n"

  test('HEAD 不指向任何分支（clone / fetch 没跑完）：说清是仓库坏了，并给两条出路', () => {
    const text = startPointErrorText({ target: 'HEAD', headRef: null, reason: BROKEN })
    expect(text).toContain('一个提交都没有')
    expect(text).toContain('clone / fetch 没跑完')
    expect(text).toContain('提交一次')
    expect(text).toContain('换到真正的仓库目录')
    // 行话不许漏给人看。
    expect(text).not.toContain('Needed a single revision')
  })

  test('HEAD 指向还没出生的分支（刚 git init）：点出分支名', () => {
    const text = startPointErrorText({ target: 'HEAD', headRef: 'master', reason: BROKEN })
    expect(text).toContain('HEAD 指向 master')
    expect(text).not.toContain('clone / fetch')
  })

  test('指定起点不存在：带上 git 的第一行原文，且只带第一行', () => {
    const text = startPointErrorText({
      target: 'feat/nope',
      headRef: 'master',
      reason: "fatal: ambiguous argument 'feat/nope^{commit}': unknown revision\nUse '--' to separate paths\n",
    })
    expect(text).toContain('解析不到起点：feat/nope')
    expect(text).toContain('unknown revision')
    expect(text).not.toContain('Use \'--\'')
  })

  test('指定起点不存在、git 也没话说：自己补一句', () => {
    expect(startPointErrorText({ target: 'v0.0.0', headRef: 'master', reason: '' })).toBe(
      '解析不到起点：v0.0.0。这个仓库里没有这个名字的分支或提交。',
    )
  })
})
