/**
 * 表格布局测试：解析（对齐标记 / 转义管道 / 缺列补空）、显示宽度与列宽分配、框线渲染
 * （对齐 / 换行 / 主题）、超宽 key-value 降级与 TSV / 剪贴板复制。
 *
 * @module dsc/packages/tui/app/table-layout.spec
 */
import { describe, expect, test } from 'vitest'
import { displayWidth, setAmbiguousWidthMode } from './display-width.js'
import { themeByName } from './theme-presets.js'
import {
  allocateColumnWidths,
  parseTableBlock,
  renderTableSpans,
  splitTableRow,
  tableCopyText,
  tableFrameWidth,
  tableToTsv,
  type ParsedTable,
} from './table-layout.js'

const border = (left: string, mid: string, right: string, widths: number[]): string =>
  left + widths.map((width) => '─'.repeat(width + 2)).join(mid) + right

describe('① parseTableBlock 解析', () => {
  test('管道表格、首尾竖线可省、对齐分隔行 :-- / --: / :--:、转义管道', () => {
    const parsed = parseTableBlock([
      '| 名称 | 数量 | 备注 |',
      '| :-- | --: | :--: |',
      '| 苹果 \\| 红 | 12 | 好 |',
      '| x | 3 |',
    ])
    expect(parsed).toEqual({
      header: ['名称', '数量', '备注'],
      aligns: ['left', 'right', 'center'],
      rows: [
        ['苹果 | 红', '12', '好'],
        ['x', '3', ''],
      ],
    })

    const noOuterPipes = parseTableBlock('a | b\n--- | :---:\n1 | 2')
    expect(noOuterPipes).toEqual({
      header: ['a', 'b'],
      aligns: ['left', 'center'],
      rows: [['1', '2']],
    })
  })

  test('列数取表头 / 分隔行 / 所有数据的最大值，缺格补空、多列保留', () => {
    const parsed = parseTableBlock('| a | b |\n| --- | --- |\n| 1 |\n| 2 | 3 | 4 |')
    expect(parsed?.header).toEqual(['a', 'b', ''])
    expect(parsed?.aligns).toEqual(['left', 'left', 'left'])
    expect(parsed?.rows).toEqual([
      ['1', '', ''],
      ['2', '3', '4'],
    ])
  })

  test('字符串输入支持 CRLF、跳过开头空行、遇空行或无管道行停止', () => {
    const parsed = parseTableBlock('\r\n\r\n| a | b |\r\n|---|---|\r\n|1|2|\r\n\r\n后面的段落')
    expect(parsed?.header).toEqual(['a', 'b'])
    expect(parsed?.rows).toEqual([['1', '2']])
  })

  test('非表格返回 null；splitTableRow 处理转义与空白', () => {
    expect(parseTableBlock('')).toBeNull()
    expect(parseTableBlock('hello\nworld')).toBeNull()
    expect(parseTableBlock('a | b\n--- | nope')).toBeNull()
    expect(parseTableBlock('|---|')).toBeNull()
    expect(splitTableRow('| a \\| b | c |')).toEqual(['a | b', 'c'])
    expect(splitTableRow('  ')).toEqual([])
  })
})

describe('② allocateColumnWidths 列宽分配（CJK 显示宽度 / 最小宽 / 迭代收缩）', () => {
  test('自然宽度不足最小宽时抬到 3；CJK 按 2 列计', () => {
    const cells = [
      ['a', 'bb'],
      ['ccc', 'd'],
    ]
    expect(allocateColumnWidths(cells, ['left', 'left'], 40)).toEqual([3, 3])

    const cjk = [
      ['名称', '描述'],
      ['苹果', '你好'],
    ]
    expect(allocateColumnWidths(cjk, ['left', 'left'], 20)).toEqual([4, 4])
    // 可用宽 14 → 内容预算 14 - 7 = 7，自然宽 4+4=8 超 1：最宽批各 4，从左扣 1。
    expect(allocateColumnWidths(cjk, ['left', 'left'], 14)).toEqual([3, 4])
  })

  test('超宽时对最宽列迭代收缩，总和恰好落到预算内', () => {
    const cells = [
      ['aaaaaaaaaa', 'bbbbbbbbbb'],
      ['x', 'y'],
    ]
    const widths = allocateColumnWidths(cells, ['left', 'left'], 22)
    expect(widths).toEqual([7, 8])
    expect(widths.reduce((sum, width) => sum + width, 0)).toBe(15)
    expect(tableFrameWidth(2)).toBe(7)
    expect(tableFrameWidth(3)).toBe(10)

    // 可用 17 → 内容预算 10，两列均分到 5。
    expect(allocateColumnWidths(cells, ['left', 'left'], 17)).toEqual([5, 5])
  })

  test('最小宽也被压到 3；连最小宽 + 框线都放不下返回 []（降级信号）', () => {
    const cells = [['longlonglong', 'longlonglong']]
    expect(allocateColumnWidths(cells, ['left', 'left'], 13)).toEqual([3, 3])
    expect(allocateColumnWidths(cells, ['left', 'left'], 12)).toEqual([])
    expect(allocateColumnWidths([], [], 40)).toEqual([])
  })

  test('显式 ambiguous 宽度模式下：制表符按 8 列制表位、框线字符固定按 1 列算', () => {
    setAmbiguousWidthMode(true)
    try {
      // 「─│」占 2 列后制表符推进到下一个 8 列制表位（+6）。
      expect(displayWidth('─│\t')).toBe(8)
      expect(displayWidth('…')).toBe(2)
      const cells = [
        ['─\t│…', 'x'],
        ['a', 'b'],
      ]
      // 制表符展开：─(1)+tab(7)+│(1)+…(2)=11；框线仍固定 1 列；第二列最小宽 3。
      expect(allocateColumnWidths(cells, ['left', 'left'], 40)).toEqual([11, 3])
      const lines = renderTableSpans(
        { header: ['─\t│…', 'x'], aligns: ['left', 'left'], rows: [['a', 'b']] },
        30,
      )
      const widths = new Set(lines.map((line) => displayWidth(line.text)))
      expect(widths.size).toBe(1)
    } finally {
      setAmbiguousWidthMode(false)
    }
  })
})

describe('③ renderTableSpans 对齐 / 换行 / 主题 / 降级', () => {
  test('左 / 右 / 居中对齐精确渲染，表头加粗，每行宽度等于表宽', () => {
    const table: ParsedTable = {
      header: ['L', 'R', 'C'],
      aligns: ['left', 'right', 'center'],
      rows: [['x', 'y', 'z']],
    }
    const lines = renderTableSpans(table, 40)
    const widths = [3, 3, 3]
    expect(lines.map((line) => line.text)).toEqual([
      border('┌', '┬', '┐', widths),
      '│ L   │   R │  C  │',
      border('├', '┼', '┤', widths),
      '│ x   │   y │  z  │',
      border('└', '┴', '┘', widths),
    ])
    for (const line of lines) {
      expect(displayWidth(line.text)).toBe(19)
      expect(line.spans.map((span) => span.text).join('')).toBe(line.text)
    }
    // 表头内容加粗，边框 / 数据不加粗。
    const headerSpans = lines[1]!.spans
    expect(headerSpans.find((span) => span.text === 'L')?.bold).toBe(true)
    expect(headerSpans.find((span) => span.text === 'R')?.bold).toBe(true)
    expect(lines[0]!.spans.every((span) => span.bold !== true)).toBe(true)
    expect(lines[3]!.spans.find((span) => span.text === 'x')?.bold).not.toBe(true)
  })

  test('CJK 长单元格按列宽折行；行高取最高单元格；所有行不超过目标宽度', () => {
    const parsed = parseTableBlock(
      '| 名称 | 描述 |\n| :--- | :--- |\n| 苹果 | 这是一段很长的中文描述 |',
    )!
    const lines = renderTableSpans(parsed, 20)
    expect(lines).toHaveLength(7)
    for (const line of lines) expect(displayWidth(line.text)).toBe(20)
    const text = lines.map((line) => line.text).join('\n')
    expect(text).toContain('这是一段')
    expect(text).toContain('很长的中')
    expect(text).toContain('文描述')
    expect(text).toContain('苹果')
    // 第二行描述行左侧是空单元格占位，不能丢列。
    expect(lines[4]!.text.startsWith('│')).toBe(true)
  })

  test('theme 给边框 / 表头 / 正文着色（主题名走 themeByName）', () => {
    const theme = themeByName('gentle-mist')
    const parsed: ParsedTable = {
      header: ['A'],
      aligns: ['left'],
      rows: [['v']],
    }
    const lines = renderTableSpans(parsed, 20, 'gentle-mist')
    expect(lines[0]!.spans[0]?.color).toBe(theme.palette.border)
    const headerSpan = lines[1]!.spans.find((span) => span.text === 'A')
    expect(headerSpan?.color).toBe(theme.palette.accent)
    expect(headerSpan?.bold).toBe(true)
    const valueSpan = lines[3]!.spans.find((span) => span.text === 'v')
    expect(valueSpan?.color).toBe(theme.palette.text)
  })

  test('超宽降级为 key-value：无框线、每行不超宽、内容完整、spans 与文本一致', () => {
    const parsed = parseTableBlock(
      '| 名称 | 数量 | 备注 |\n| --- | --- | --- |\n| 苹果 | 12 | 很长的备注内容 |',
    )!
    const lines = renderTableSpans(parsed, 12)
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(displayWidth(line.text)).toBeLessThanOrEqual(12)
      expect(line.text).not.toContain('│')
      expect(line.text).not.toContain('┌')
      expect(line.spans.map((span) => span.text).join('')).toBe(line.text)
    }
    const text = lines.map((line) => line.text).join('\n')
    expect(text).toContain('名称: 苹果')
    expect(text).toContain('数量: 12')
    expect(text).toContain('备注: 很长的')
    expect(text).toContain('备注内')
    // 连接散开的折行后能还原完整单元格内容。
    expect(lines.map((line) => line.text).join('').replace(/\s+/g, '')).toContain('很长的备注内容')
  })

  test('降级时没有数据行也把表头列出来；空表返回空数组', () => {
    const parsed: ParsedTable = { header: ['甲', '乙'], aligns: ['left', 'left'], rows: [] }
    const lines = renderTableSpans(parsed, 8)
    expect(lines.map((line) => line.text).join('')).toContain('甲')
    expect(lines.map((line) => line.text).join('')).toContain('乙')

    expect(renderTableSpans({ header: [], aligns: [], rows: [] }, 20)).toEqual([])
  })
})

describe('④ tableToTsv / tableCopyText 矩形复制', () => {
  test('解析表复制带表头，可去表头 / 补尾换行；字符串输入先解析', () => {
    const parsed = parseTableBlock('| 名称 | 数量 |\n| :-- | --: |\n| 苹果 | 12 |\n| 香蕉 | 3 |')!
    expect(tableToTsv(parsed)).toBe('名称\t数量\n苹果\t12\n香蕉\t3')
    expect(tableCopyText(parsed)).toBe('名称\t数量\n苹果\t12\n香蕉\t3')
    expect(tableToTsv(parsed, { includeHeader: false })).toBe('苹果\t12\n香蕉\t3')
    expect(tableToTsv(parsed, { trailingNewline: true })).toBe('名称\t数量\n苹果\t12\n香蕉\t3\n')
    expect(
      tableCopyText('| a | b |\n| --- | --- |\n| 1 |\n| 2 | 3 | 4 |'),
    ).toBe('a\tb\t\n1\t\t\n2\t3\t4')
    expect(tableCopyText('不是表格')).toBe('')
  })

  test('行矩阵补成矩形；单元格内换行 / 制表符替换成空格不破行列', () => {
    expect(tableToTsv([['a', 'b'], ['1']])).toBe('a\tb\n1\t')
    expect(
      tableToTsv([
        ['a\tb', 'c\nd'],
        ['1', '2'],
      ]),
    ).toBe('a b\tc d\n1\t2')
    expect(tableToTsv([])).toBe('')
    expect(tableToTsv([[], []])).toBe('')
  })
})
