/**
 * 会话列表行缓存的容量边界：超过 512 条会话时不该整表清空再重读。
 *
 * 旧实现 `if (sessionRowCache.size > 512) sessionRowCache.clear()` 让 800 条活动会话的
 * 热刷新退化回冷刷新（S1 实测 199.6ms vs 193.7ms）；现在改为按插入顺序逐条淘汰最旧项，
 * 上限 4096。判据用「热刷返回同一对象引用」——命中缓存时 `readSessionFile` 复用上次投影，
 * 重读会新建对象。
 *
 * @module dsc/core/session-row-cache.spec
 */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createTempDir } from '../../tests/support/tmp-dir.js'

const home = createTempDir('dsc-session-row-cache-')
const previous = {
  DSC_HOME: process.env['DSC_HOME'],
  HOME: process.env['HOME'],
  USERPROFILE: process.env['USERPROFILE'],
}
process.env['DSC_HOME'] = home
process.env['HOME'] = home
process.env['USERPROFILE'] = home

const COUNT = 520
const workspace = 'workspace-a'

type SessionModule = typeof import('./session.js')
let session: SessionModule

function sessionFile(index: number): string {
  const id = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  return join(session.sessionsRoot(), workspace, `${id}.jsonl`)
}

function writeSession(index: number, text: string): void {
  const createdAt = 1_760_000_000_000 + index * 1000
  const lines = [
    JSON.stringify({ type: 'meta', id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, cwd: `C:\\work\\${workspace}`, createdAt }),
    JSON.stringify({ type: 'user', text: `会话 ${index}`, ts: createdAt + 1 }),
    JSON.stringify({ type: 'assistant', text, ts: createdAt + 2 }),
  ]
  writeFileSync(sessionFile(index), `${lines.join('\n')}\n`, 'utf8')
}

beforeAll(async () => {
  session = await import('./session.js')
  mkdirSync(join(session.sessionsRoot(), workspace), { recursive: true })
  for (let index = 0; index < COUNT; index += 1) writeSession(index, '完成')
})

afterAll(() => {
  for (const key of ['DSC_HOME', 'HOME', 'USERPROFILE'] as const) {
    const value = previous[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true })
})

describe('会话列表行缓存', () => {
  test('520 条会话热刷新仍命中缓存（同一行对象引用不变）', () => {
    const first = session.listSessions()
    expect(first).toHaveLength(COUNT)
    const second = session.listSessions()
    expect(second).toHaveLength(COUNT)

    const byPath = new Map(first.map((item) => [item.path, item]))
    let reused = 0
    for (const item of second) {
      if (item === byPath.get(item.path)) reused += 1
    }
    expect(reused).toBe(COUNT)
  })

  test('文件追加后只重读那一条，其余行仍复用缓存', () => {
    const before = session.listSessions()
    const target = before.find((item) => item.path === sessionFile(0))
    if (target === undefined) throw new Error('找不到目标会话')
    const nextTs = 1_760_000_900_000
    appendFileSync(sessionFile(0), `${JSON.stringify({ type: 'assistant', text: '新一步', ts: nextTs })}\n`, 'utf8')

    const after = session.listSessions()
    const updated = after.find((item) => item.path === sessionFile(0))
    expect(updated?.updatedAt).toBe(nextTs)
    expect(updated).not.toBe(target)
    const otherBefore = before.find((item) => item.path === sessionFile(1))
    const otherAfter = after.find((item) => item.path === sessionFile(1))
    expect(otherAfter).toBe(otherBefore)
  })
})
