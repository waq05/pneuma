/**
 * footer-hints 测试：优先级排序、禁用过滤、各模式提示、CJK 宽度与两行回退丢弃。
 *
 * @module dsc-tui/app/footer-hints.spec
 */
import { describe, expect, test } from 'vitest'
import { buildKeymap } from './keybinding-model.js'
import { displayWidth } from './display-width.js'
import {
  FOOTER_HINT_PRIORITY,
  FOOTER_HINT_SEPARATOR,
  buildFooterHints,
  footerHintItems,
  footerHintText,
} from './footer-hints.js'

describe('footerHintItems 优先级与过滤', () => {
  test('空上下文没有任何提示', () => {
    expect(footerHintItems({})).toEqual([])
    expect(buildFooterHints({}).lines).toEqual([])
    expect(footerHintText({})).toBe('')
  })

  test('按重要度排序：告警 > 队列/换行/打断 > Vim/外部 > 后台 > 常规', () => {
    const items = footerHintItems({
      mode: 'composer',
      error: '出错了',
      warning: '注意',
      notification: '已复制',
      queueCount: 2,
      newlineHint: true,
      isRunning: true,
      vimMode: 'INSERT',
      externalEditorAvailable: true,
      backgroundWorks: 1,
      contextPercent: 62.4,
    })
    expect(items.map((item) => item.id)).toEqual([
      'error',
      'warning',
      'notification',
      'queue',
      'newline',
      'interrupt',
      'vim',
      'external',
      'background',
      'context',
    ])
    const priorities = items.map((item) => item.priority)
    expect([...priorities].sort((a, b) => b - a)).toEqual(priorities)
    expect(items[0]?.priority).toBe(FOOTER_HINT_PRIORITY.error)
    expect(items.at(-1)?.text).toBe('ctx 62%')
    expect(items.at(-1)?.priority).toBe(FOOTER_HINT_PRIORITY.context)
    expect(items.find((item) => item.id === 'queue')?.text).toBe('排队 2 条')
    expect(items.find((item) => item.id === 'vim')?.text).toBe('VIM INSERT')
    expect(items.find((item) => item.id === 'interrupt')?.text).toBe('Ctrl+C 打断')
    expect(items.find((item) => item.id === 'background')?.text).toBe('⚙ 后台 1')
  })

  test('禁用 id 过滤，动态文本清洗控制符/换行', () => {
    const items = footerHintItems({
      mode: 'normal',
      error: '\x1b[31mboom\nline\x07',
      warning: '   ',
      queueCount: 1,
      contextPercent: 10,
      disabled: ['queue', 'context', 42 as unknown as string],
    })
    expect(items.map((item) => item.id)).toEqual(['error'])
    expect(items[0]?.text).toBe('boom line')
  })

  test('newlineHint 字符串与 backgroundWorks 列表形式', () => {
    const items = footerHintItems({
      mode: 'normal',
      newlineHint: 'Alt+Enter 换行',
      backgroundWorks: ['a', 'b'],
      queueCount: 0,
    })
    expect(items.map((item) => [item.id, item.text])).toEqual([
      ['newline', 'Alt+Enter 换行'],
      ['background', '⚙ 后台 2'],
    ])
  })
})

describe('各模式提示', () => {
  test('approval 模式只出审批键位（告警仍优先）', () => {
    const items = footerHintItems({
      mode: 'approval',
      notification: '轮到你了',
      queueCount: 3,
      vimMode: 'NORMAL',
      externalEditorAvailable: true,
    })
    expect(items.map((item) => item.id)).toEqual(['notification', 'approval'])
    expect(items[1]?.text).toBe('y 允许 · a 会话允许 · n 拒绝 · v 差异')
    expect(items[1]?.group).toBe('attention')
  })

  test('plan 模式出计划/目标，缺省计划文案回落「计划模式」', () => {
    expect(
      footerHintItems({ mode: 'plan' }).map((item) => [item.id, item.text]),
    ).toEqual([
      ['plan', '计划模式'],
    ])
    const withGoal = footerHintItems({ mode: 'plan', plan: '重构输入层', goal: '测试全绿' })
    expect(withGoal.map((item) => [item.id, item.text])).toEqual([
      ['plan', '计划：重构输入层'],
      ['goal', '目标：测试全绿'],
    ])
    // normal 模式下显式给 plan/goal 也会露出
    expect(
      footerHintItems({ mode: 'normal', plan: true, goal: '发布' }).map((item) => item.text),
    ).toEqual(['计划模式', '目标：发布'])
  })

  test('search 模式用键位标签拼提示', () => {
    const items = footerHintItems({
      mode: 'search',
      keymap: { 'composer.submit': 'Ctrl+Enter', 'composer.cancel': 'Q' },
    })
    expect(items.map((item) => item.id)).toEqual(['search'])
    expect(items[0]?.text).toBe('Ctrl+Enter 跳转 · Q 退出搜索')
    expect(footerHintItems({ mode: 'search' })[0]?.text).toBe('Enter 跳转 · Esc 退出搜索')
  })

  test('overlay 模式只出关闭/滚动提示', () => {
    const items = footerHintItems({
      mode: 'overlay',
      queueCount: 4,
      newlineHint: true,
      contextPercent: 80,
      error: '崩了',
    })
    expect(items.map((item) => item.id)).toEqual(['error', 'overlay'])
    expect(items[1]?.text).toBe('q/Esc 关闭 · ↑↓ 滚动')
  })

  test('keymap 接受 buildKeymap 结果与简单标签映射', () => {
    const keymap = buildKeymap({
      'global.interrupt': 'Ctrl+X',
      'composer.newline': 'Alt+Enter',
      'composer.externalEditor': ['Ctrl+E', 'F2'],
    })
    const fromKeymap = footerHintItems({
      mode: 'composer',
      isRunning: true,
      newlineHint: true,
      externalEditorAvailable: true,
      keymap,
    })
    expect(fromKeymap.map((item) => [item.id, item.text])).toEqual([
      ['newline', 'Alt+Enter 换行'],
      ['interrupt', 'Ctrl+X 打断'],
      ['external', 'Ctrl+E / F2 外部编辑器'],
    ])

    const fromMap = footerHintItems({
      mode: 'composer',
      isRunning: true,
      newlineHint: true,
      externalEditorAvailable: true,
      keymap: {
        interrupt: 'Ctrl+Q',
        'composer.newline': ['Shift+Enter', 'Ctrl+J'],
        externalEditor: 'F4',
      },
    })
    expect(fromMap.map((item) => [item.id, item.text])).toEqual([
      ['newline', 'Shift+Enter / Ctrl+J 换行'],
      ['interrupt', 'Ctrl+Q 打断'],
      ['external', 'F4 外部编辑器'],
    ])
  })

  test('interruptHint 自定义 / false 关闭；未知 mode 当 normal', () => {
    expect(
      footerHintItems({ mode: 'composer', interruptHint: '按 Esc 停' })[0]?.text,
    ).toBe('按 Esc 停')
    expect(footerHintItems({ mode: 'composer', isRunning: true, interruptHint: false })).toEqual(
      [],
    )
    const unknown = footerHintItems({
      mode: 'weird' as never,
      queueCount: 1,
      contextPercent: 0,
    })
    expect(unknown.map((item) => item.id)).toEqual(['queue', 'context'])
  })
})

describe('宽度裁剪与两行回退', () => {
  test('width 用显示宽度（CJK 记 2 列）', () => {
    const items = footerHintItems({ mode: 'normal', error: '错误' })
    expect(items[0]?.text).toBe('错误')
    expect(items[0]?.width).toBe(displayWidth('错误'))
    expect(items[0]?.width).toBe(4)
    expect(items[0]?.width).toBeGreaterThan('错误'.length)
  })

  test('超宽项整项丢弃，不放半句', () => {
    const wide = footerHintItems({ mode: 'normal', error: 'x'.repeat(50), contextPercent: 1 })[0]!
    const result = buildFooterHints({ mode: 'normal', error: wide.text, contextPercent: 1 }, 20)
    expect(result.lines).toEqual(['ctx 1%'])
    expect(result.items.map((item) => item.id)).toEqual(['context'])
    expect(result.dropped).toEqual(['error'])
    expect(buildFooterHints({ mode: 'normal', error: 'x' }, 0)).toEqual({
      lines: [],
      items: [],
      dropped: ['error'],
    })
  })

  test('按优先级铺满两行，低优先级整项丢弃', () => {
    const ctx = { mode: 'composer' as const, error: 'ERR', warning: 'WARN', queueCount: 1, contextPercent: 10 }
    const result = buildFooterHints(ctx, 10)
    expect(result.lines).toEqual([`ERR${FOOTER_HINT_SEPARATOR}WARN`, '排队 1 条'])
    expect(result.lines.every((line) => displayWidth(line) <= 10)).toBe(true)
    expect(result.dropped).toEqual(['context'])
    expect(result.items.map((item) => item.id)).toEqual(['error', 'warning', 'queue'])
  })

  test('单行能装下只返回一行；宽度恰好卡在分隔处也能正确换行', () => {
    const ctx = { mode: 'normal' as const, error: 'ERR', warning: 'WARN' }
    const exact = displayWidth('ERR') + displayWidth(FOOTER_HINT_SEPARATOR) + displayWidth('WARN')
    expect(buildFooterHints(ctx, exact).lines).toEqual([`ERR${FOOTER_HINT_SEPARATOR}WARN`])
    const oneLess = buildFooterHints(ctx, exact - 1)
    expect(oneLess.lines).toEqual(['ERR', 'WARN'])
  })

  test('footerHintText 无宽度给全量单行，给宽度给最多两行', () => {
    const ctx = { mode: 'composer' as const, error: 'ERR', warning: 'WARN', contextPercent: 10 }
    expect(footerHintText(ctx)).toBe(`ERR${FOOTER_HINT_SEPARATOR}WARN${FOOTER_HINT_SEPARATOR}ctx 10%`)
    expect(footerHintText(ctx, 10)).toBe(`ERR${FOOTER_HINT_SEPARATOR}WARN\nctx 10%`)
    expect(footerHintText(ctx, 5)).toBe('ERR\nWARN')
  })
})
