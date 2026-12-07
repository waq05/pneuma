/**
 * 会话目录（`packages/session/catalog.ts`）的不变量：这些是侧栏「行该不该在」的全部判据。
 *
 * 为什么单测这么细：2026-12-07 的报障是「发着消息的会话在侧栏消失一轮」。那类毛病
 * 只在几毫秒的窗口里出现，靠界面截图根本抓不住——只能把它拆成几条可以逐条证伪的规则，
 * 在内存里钉死。
 *
 * @module dsc/packages/session/tests/catalog.spec
 */
import { describe, expect, test } from 'vitest'
import type { SessionSummary } from '@pneuma/runtime/services/types.js'
import { SessionCatalog } from '../catalog.js'

/** 造一行；只写本文件用到的字段，其余走默认。 */
function row(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, cwd: 'D:\\work', createdAt: 1_000, updatedAt: 1_000, ...extra }
}

describe('本地行（当前会话）', () => {
  test('hold 之后一定在列表里，而且排第一（侧栏第一行就是它）', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/old.jsonl', { createdAt: 9_000 })])
    catalog.hold(row('/new.jsonl', { unsaved: true }))

    const list = catalog.list()
    expect(list[0]?.id).toBe('/new.jsonl')
    expect(list[0]?.unsaved).toBe(true)
    expect(list).toHaveLength(2)
  })

  test('扫盘扫不到本地行时不删它（写入流刚打开、文件还读不到的那一段）', () => {
    const catalog = new SessionCatalog()
    catalog.hold(row('/pending.jsonl', { unsaved: true }))

    // 换用一张空的扫盘结果：旧实现会把这一行整份覆盖掉。
    catalog.applyScan([])

    expect(catalog.list().map((item) => item.id)).toEqual(['/pending.jsonl'])
    expect(catalog.isConfirmed('/pending.jsonl')).toBe(false)
  })

  test('同一时刻只留一条本地行：新会话一来，上一条让位', () => {
    const catalog = new SessionCatalog()
    catalog.hold(row('/first.jsonl', { unsaved: true }))
    catalog.hold(row('/second.jsonl', { unsaved: true }))

    expect(catalog.list().map((item) => item.id)).toEqual(['/second.jsonl'])
  })

  test('扫到同一条之后不拿本地字段盖掉扫盘才知道的值', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/a.jsonl', { title: '真标题', updatedAt: 5_000 })])
    catalog.hold(row('/a.jsonl', { createdAt: 1, unsaved: false }))

    const only = catalog.list()[0]
    expect(only?.title).toBe('真标题')
    expect(only?.updatedAt).toBe(5_000)
  })

  test('unsaved 只降不升：扫盘确认过之后再 hold 不会把它翻回来', () => {
    const catalog = new SessionCatalog()
    catalog.hold(row('/a.jsonl', { unsaved: true }))
    catalog.applyScan([row('/a.jsonl')])
    expect(catalog.list()[0]?.unsaved).toBeUndefined()

    catalog.hold(row('/a.jsonl', { unsaved: true }))
    expect(catalog.list()[0]?.unsaved).toBeUndefined()
  })

  test('releasePlaceholders 只清本地行，扫盘真行一条不动', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/kept.jsonl')])
    catalog.hold(row('/gone.jsonl', { unsaved: true }))

    catalog.releasePlaceholders()

    expect(catalog.list().map((item) => item.id)).toEqual(['/kept.jsonl'])
  })
})

describe('扫盘是权威，但只在确认过之后', () => {
  test('已确认的行扫不到、文件也确实没了 → 删（外部删了文件，侧栏不该还留着）', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/a.jsonl'), row('/b.jsonl')])
    catalog.applyScan([row('/a.jsonl')], (id) => id === '/a.jsonl')

    expect(catalog.list().map((item) => item.id)).toEqual(['/a.jsonl'])
  })

  test('扫不到但文件还在 → 保留（单个文件打不开时扫盘只是跳过它）', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/a.jsonl', { title: '旧内容' }), row('/b.jsonl')])
    // 这一次扫盘只读到 b，但 a 的文件还在（被杀软/别的进程占着、暂时读不出来）。
    catalog.applyScan([row('/b.jsonl')], () => true)

    const kept = catalog.list().find((item) => item.id === '/a.jsonl')
    expect(kept).toBeDefined()
    expect(kept?.title).toBe('旧内容')
  })

  test('drop 之后立刻不在列表里（归档 / 永久删除走这条路，不等下一次扫盘）', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/a.jsonl')])
    catalog.drop('/a.jsonl')

    expect(catalog.list()).toEqual([])
  })
})

describe('顺序与引用', () => {
  test('本地行 → 活动区按创建时间倒序 → 归档区按归档时间倒序', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([
      row('/active-old.jsonl', { createdAt: 1_000 }),
      row('/active-new.jsonl', { createdAt: 3_000 }),
      row('/archived-a.jsonl', { createdAt: 4_000, archivedAt: 5_000 }),
      row('/archived-b.jsonl', { createdAt: 4_500, archivedAt: 7_000 }),
    ])
    catalog.hold(row('/local.jsonl', { createdAt: 9_000, unsaved: true }))

    expect(catalog.list().map((item) => item.id)).toEqual([
      '/local.jsonl',
      '/active-new.jsonl',
      '/active-old.jsonl',
      '/archived-b.jsonl',
      '/archived-a.jsonl',
    ])
  })

  test('内容没变时 list() 返回同一个数组（消费方不必每次当成新数据）', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/a.jsonl')])

    const first = catalog.list()
    expect(catalog.list()).toBe(first)

    catalog.drop('/a.jsonl')
    expect(catalog.list()).not.toBe(first)
  })
})

describe('局部改属性（改名 / 置顶）', () => {
  test('改名与取消置顶都立刻反映到列表；取消是删键，不是留一个 undefined', () => {
    const catalog = new SessionCatalog()
    catalog.applyScan([row('/a.jsonl', { pinnedAt: 1_234 })])

    catalog.patch('/a.jsonl', { title: '新名字' })
    expect(catalog.list()[0]?.title).toBe('新名字')

    catalog.patch('/a.jsonl', { pinnedAt: undefined })
    const only = catalog.list()[0]
    expect(only?.pinnedAt).toBeUndefined()
    expect(Object.hasOwn(only ?? {}, 'pinnedAt')).toBe(false)
  })

  test('目录里没有这一行时 patch 是空操作（不凭空造行）', () => {
    const catalog = new SessionCatalog()
    catalog.patch('/missing.jsonl', { title: '不该出现' })

    expect(catalog.list()).toEqual([])
  })
})
