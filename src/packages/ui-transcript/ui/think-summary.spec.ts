/**
 * 思考行折叠摘要的纯规则（`rows/think-summary.ts` + `rows/stream-reveal.ts`）。
 *
 * 钉三件事：
 *   1. 摘要来源：直播取当前正在写的那段首行（该段空才回落上一段），定稿取全文首行；
 *   2. markdown 行首清理：`##` / `>` / 列表符 / 数字序号 / `**` 等不显示进摘要；
 *   3. 逐字推进：单帧不会整块出现，积压再多也封顶限速，换段退回公共前缀重展开。
 *
 * @module dsc-ui-transcript/ui/think-summary.spec
 */
import { describe, expect, test } from 'vitest'
import { clipSummary, cleanSummaryLine, summaryForRow, summaryText } from './rows/think-summary.js'
import { REVEAL_MAX_CPS, stepReveal } from './rows/stream-reveal.js'
import { reasoningDetail } from './process-groups.js'

describe('摘要纯规则', () => {
  test('去掉 markdown 行首标记与加粗记号', () => {
    expect(cleanSummaryLine('## 4 步骤')).toBe('4 步骤')
    expect(cleanSummaryLine('### 标题')).toBe('标题')
    expect(cleanSummaryLine('- 列表项')).toBe('列表项')
    expect(cleanSummaryLine('* 星号列表')).toBe('星号列表')
    expect(cleanSummaryLine('+ 加号列表')).toBe('加号列表')
    expect(cleanSummaryLine('> 引用段')).toBe('引用段')
    expect(cleanSummaryLine('1. 第一步')).toBe('第一步')
    expect(cleanSummaryLine('2) 第二步')).toBe('第二步')
    expect(cleanSummaryLine('3、第三步')).toBe('第三步')
    expect(cleanSummaryLine('**加粗** 与 __下划线__')).toBe('加粗 与 下划线')
    expect(cleanSummaryLine('> ## - 堆叠')).toBe('堆叠')
    expect(cleanSummaryLine('   ## 前面有缩进')).toBe('前面有缩进')
    expect(cleanSummaryLine('2025 年数据')).toBe('2025 年数据')
  })

  test('不过度剥离：代码 / 非标题记号 / 双下划线标识符原样（F-48 B2-6）', () => {
    expect(cleanSummaryLine('`__init__` 初始化')).toBe('`__init__` 初始化')
    expect(cleanSummaryLine('__init__ 方法')).toBe('__init__ 方法')
    expect(cleanSummaryLine('#include <stdio.h>')).toBe('#include <stdio.h>')
    expect(cleanSummaryLine('#1 问题')).toBe('#1 问题')
    expect(cleanSummaryLine('>5 个')).toBe('>5 个')
    // 成对加粗仍然清掉（既有口径不回归）。
    expect(cleanSummaryLine('**加粗** 与 __下划线__')).toBe('加粗 与 下划线')
    expect(cleanSummaryLine('> 引用段')).toBe('引用段')
  })

  test('直播取当前正在写的那段首行；该段空时回落上一段', () => {
    expect(summaryText('第一段写完了。\n\n还在写第二段', true)).toBe('还在写第二段')
    expect(summaryText('第一段写完了。\n\n还在写第二段\n细节', true)).toBe('还在写第二段')
    expect(summaryText('第一段写完了。\n\n', true)).toBe('第一段写完了。')
    expect(summaryText('正在写第一行', true)).toBe('正在写第一行')
    expect(summaryText('', true)).toBe('')
  })

  test('定稿取全文首行并清理；无换行取整段', () => {
    expect(summaryText('## 4 步骤\n\n细节内容', false)).toBe('4 步骤')
    expect(summaryText('- 只有一行 **结论**', false)).toBe('只有一行 结论')
    expect(summaryForRow('## 4 步骤', false)).toBe('4 步骤')
  })

  test('组头实时详情也清掉行首 markdown（不再显示「正在分析请求 · ## 先读数」）', () => {
    expect(reasoningDetail('## 先读数')).toBe('先读数')
    expect(reasoningDetail('第一段\n\n- 列表里的一条')).toBe('列表里的一条')
    expect(reasoningDetail('**加粗结论**')).toBe('加粗结论')
  })

  test('摘要按字素收在 80 以内并补省略号', () => {
    const long = '字'.repeat(90)
    const clipped = clipSummary(long)
    expect(clipped).toBe(`${'字'.repeat(80)}…`)
    expect(clipSummary('短')).toBe('短')
  })
})

describe('逐字推进纯规则', () => {
  test('第一帧只出前面几个字，不整块出现；逐帧收敛到全文', () => {
    const target = '一二三四五六七八九十'
    const first = stepReveal('', target, 0, 16)
    expect(first.done).toBe(false)
    expect(first.shown.length).toBeGreaterThan(0)
    expect(first.shown.length).toBeLessThan(target.length)
    expect(target.startsWith(first.shown)).toBe(true)
    let state = { shown: first.shown, carry: first.carry }
    for (let index = 0; index < 200 && state.shown !== target; index += 1) {
      const next = stepReveal(state.shown, target, state.carry, 16)
      expect(next.shown.length).toBeGreaterThanOrEqual(state.shown.length)
      state = { shown: next.shown, carry: next.carry }
    }
    expect(state.shown).toBe(target)
  })

  test('一次甩来很长的文本也按帧限速追赶（单帧不超过封顶速度）', () => {
    const target = '字'.repeat(80)
    const step = stepReveal('', target, 0, 16)
    expect(step.shown.length).toBeGreaterThan(0)
    expect(step.shown.length).toBeLessThanOrEqual(Math.ceil((REVEAL_MAX_CPS * 16) / 1000) + 1)
    expect(step.shown.length).toBeLessThan(target.length)
  })

  test('换段（目标被完全改写）退回公共前缀，不保留旧段残影', () => {
    const old = '第一段摘要'
    const target = '新段落内容继续往后'
    const step = stepReveal(old, target, 0.8, 16)
    expect(target.startsWith(step.shown)).toBe(true)
    expect(step.shown.includes('第一段')).toBe(false)
    expect(step.shown.length).toBeLessThan(target.length)
    // 公共前缀保留：目标开头相同那几字不重打。
    const keep = stepReveal('共享前缀旧尾巴', '共享前缀新尾巴', 0, 16)
    expect(keep.shown.startsWith('共享前缀')).toBe(true)
    expect(keep.shown.includes('旧尾巴')).toBe(false)
  })

  test('已经相等时直接 done', () => {
    const done = stepReveal('同样', '同样', 0.5, 16)
    expect(done).toEqual({ shown: '同样', carry: 0, done: true })
  })
})
