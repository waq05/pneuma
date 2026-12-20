/**
 * 语义行模型（`line-model.ts`）的确定性测试。
 *
 * 只测纯函数：折行宽度口径（CJK=2、字素不劈开）、样式搬运、URL 不拆、空行约定、
 * 源偏移映射与 `clipToWidth`。这些是 `estimateLines`（滚动行数）与未来选区映射共用的
 * 地基，任何一条漂了都会直接变成「滚动跳一下」或「选中文字错位」。
 *
 * @module dsc/packages/tui/app/line-model.spec
 */
import { describe, expect, test } from 'vitest'
import {
  clipToWidth,
  plainTextOfLine,
  semanticLines,
  sourceOffset,
  wrapSpans,
  wrappedLineText,
  type SemanticLine,
  type StyledSpan,
} from './line-model.js'

/** 把物理行数组拍成纯文本行（空行是 ''），方便断言。 */
const plainLines = (lines: StyledSpan[][]): string[] => lines.map((line) => plainTextOfLine(line))

describe('① 基本折行与宽度口径', () => {
  test('CJK 按 2 列折行', () => {
    const lines = wrapSpans([{ text: '你好世界' }], 4)
    expect(plainLines(lines)).toEqual(['你好', '世界'])
  })

  test('ASCII 按词折行，折行边界空格丢弃', () => {
    const lines = wrapSpans([{ text: 'hello world' }], 5)
    expect(plainLines(lines)).toEqual(['hello', 'world'])
  })

  test('宽度够时整行不折', () => {
    const lines = wrapSpans([{ text: 'hello world' }], 11)
    expect(plainLines(lines)).toEqual(['hello world'])
  })

  test('超过整行宽度的单词按显示宽度硬拆', () => {
    const lines = wrapSpans([{ text: 'abcdefgh' }], 3)
    expect(plainLines(lines)).toEqual(['abc', 'def', 'gh'])
  })

  test('中英混排贪心填满行', () => {
    const lines = wrapSpans([{ text: 'abc中文' }], 5)
    expect(plainLines(lines)).toEqual(['abc中', '文'])
  })

  test('行首缩进保留', () => {
    const lines = wrapSpans([{ text: '    indented' }], 12)
    expect(plainLines(lines)).toEqual(['    indented'])
  })

  test('所有非溢出行的显示宽度都不超过 width', () => {
    const text = '这是一段中英混排 with https://example.com/path 和 emoji 😀。'
    for (const width of [40, 60, 100]) {
      const lines = wrapSpans([{ text }], width)
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) {
        const text = plainTextOfLine(line)
        expect(text.length).toBeGreaterThan(0)
        // 每行显示宽度不超过 width（width>=40，不会出现「单个宽字素本身比 width 还宽」的溢出例外）。
        expect(measure(text)).toBeLessThanOrEqual(width)
      }
    }
  })
})

/** 测试里独立的宽度测量（按字素使用与实现同口径的宽字符判定，避免用实现函数自证）。 */
function measure(text: string): number {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  let width = 0
  for (const { segment } of segmenter.segment(text)) {
    const chars = Array.from(segment)
    if (chars.length > 1 && (/\p{Extended_Pictographic}/u.test(segment) || segment.includes('\u20e3'))) {
      width += 2
      continue
    }
    for (const char of chars) {
      const code = char.codePointAt(0) ?? 0
      if (/^\p{M}$/u.test(char) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) continue
      width +=
        (code >= 0x1100 && code <= 0x115f) ||
        (code >= 0x2e80 && code <= 0xa4cf) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe4f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6) ||
        (code >= 0x1f300 && code <= 0x1faff) ||
        (code >= 0x20000 && code <= 0x3fffd)
          ? 2
          : 1
    }
  }
  return width
}

describe('② 字素边界：emoji / 组合字符不劈开', () => {
  test('单个 emoji 按宽字素处理', () => {
    const lines = wrapSpans([{ text: 'a😀b' }], 3)
    expect(plainLines(lines)).toEqual(['a😀', 'b'])
  })

  test('ZWJ 家庭 emoji 整体不拆', () => {
    const family = '👨‍👩‍👧'
    const lines = wrapSpans([{ text: `a${family}b` }], 2)
    expect(plainLines(lines)).toEqual(['a', family, 'b'])
  })

  test('组合音标与基字符不拆', () => {
    const combined = 'e\u0301x'
    const lines = wrapSpans([{ text: combined }], 1)
    expect(plainLines(lines)).toEqual(['e\u0301', 'x'])
  })

  test('字素本身比 width 还宽时独占一行，不劈开', () => {
    const lines = wrapSpans([{ text: '😀' }], 1)
    expect(plainLines(lines)).toEqual(['😀'])
  })

  test('旗帜（两个区域指示符）按一个字素宽 2 处理', () => {
    const flag = '🇨🇳'
    const lines = wrapSpans([{ text: `a${flag}` }], 3)
    expect(plainLines(lines)).toEqual([`a${flag}`])
  })
})

describe('③ 样式保留', () => {
  test('跨行时每个片段保留原样式', () => {
    const lines = wrapSpans([{ text: 'abcdef', bold: true, color: '#ff0000' }], 4)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toEqual([{ text: 'abcd', bold: true, color: '#ff0000' }])
    expect(lines[1]).toEqual([{ text: 'ef', bold: true, color: '#ff0000' }])
  })

  test('多个 span 的样式分别落在各自片段上', () => {
    const lines = wrapSpans(
      [
        { text: 'abc', bold: true, color: '#111111' },
        { text: 'def', italic: true, color: '#222222' },
      ],
      3,
    )
    expect(plainLines(lines)).toEqual(['abc', 'def'])
    expect(lines[0]).toEqual([{ text: 'abc', bold: true, color: '#111111' }])
    expect(lines[1]).toEqual([{ text: 'def', italic: true, color: '#222222' }])
  })

  test('link / code / 扩展字段与全部样式位原样保留', () => {
    const span: StyledSpan = {
      text: '点我打开链接',
      bold: true,
      italic: true,
      underline: true,
      dim: true,
      strike: true,
      inverse: true,
      color: '#abc',
      background: '#123456',
      link: 'https://example.com',
      code: true,
      extraMeta: { id: 7 },
    }
    const lines = wrapSpans([span], 4)
    expect(plainLines(lines)).toEqual(['点我', '打开', '链接'])
    for (const line of lines) {
      expect(line).toHaveLength(1)
      expect(line[0]).toMatchObject({
        bold: true,
        italic: true,
        underline: true,
        dim: true,
        strike: true,
        inverse: true,
        color: '#abc',
        background: '#123456',
        link: 'https://example.com',
        code: true,
        extraMeta: { id: 7 },
      })
    }
  })
})

describe('④ URL 不拆行', () => {
  const url = 'https://example.com/a/b'

  test('URL 放得下时整体移到下一行，不拆开', () => {
    const lines = wrapSpans([{ text: `看 ${url}` }], 24)
    expect(plainLines(lines)).toEqual(['看', url])
  })

  test('URL 前有足够空间时与前缀同行', () => {
    const lines = wrapSpans([{ text: `看 ${url}` }], 26)
    expect(plainLines(lines)).toEqual([`看 ${url}`])
  })

  test('URL 本身超过宽度时才按宽度硬拆', () => {
    const lines = wrapSpans([{ text: `prefix ${url}` }], 10)
    expect(lines.length).toBeGreaterThanOrEqual(3)
    expect(plainLines(lines)[0]).toBe('prefix')
    // 拆开的各段拼回去仍是完整 URL（不丢字符、不乱序）。
    expect(plainLines(lines).slice(1).join('')).toBe(url)
  })

  test('URL 末尾句号不算 URL 的一部分', () => {
    // 「见 」2+1 列，URL 23 列，句号 2 列：width=25 时 URL 与句号同行（共 25 列）。
    const lines = wrapSpans([{ text: `见 ${url}。` }], 25)
    expect(plainLines(lines)).toEqual(['见', `${url}。`])
  })
})

describe('⑤ 空串、空行与换行符', () => {
  test('空输入返回 0 行', () => {
    expect(wrapSpans([], 10)).toEqual([])
    expect(wrapSpans([{ text: '' }], 10)).toEqual([])
    expect(semanticLines([], 10)).toEqual([])
    expect(semanticLines([{ text: '' }], 10)).toEqual([])
  })

  test('单独的换行符是两行空行（每行是 []）', () => {
    expect(wrapSpans([{ text: '\n' }], 10)).toEqual([[], []])
  })

  test('末尾换行保留空行', () => {
    const lines = wrapSpans([{ text: 'a\n' }], 10)
    expect(lines).toEqual([[{ text: 'a' }], []])
  })

  test('连续换行逐行保留', () => {
    const lines = wrapSpans([{ text: 'a\n\nb' }], 10)
    expect(lines).toEqual([[{ text: 'a' }], [], [{ text: 'b' }]])
    expect(plainLines(lines)).toEqual(['a', '', 'b'])
  })

  test('CRLF 逐行切且不把 \\r 画进行里', () => {
    const lines = wrapSpans([{ text: 'a\r\nb' }], 10)
    expect(plainLines(lines)).toEqual(['a', 'b'])
  })
})

describe('⑥ semanticLines 与源偏移映射', () => {
  test('逐行给 sourceStart / sourceEnd', () => {
    const source = 'ab\n中文\ncd'
    const spans = [{ text: 'ab\n中', bold: true }, { text: '文\ncd' }]
    const lines = semanticLines(spans, 10)
    expect(lines).toHaveLength(3)
    expect(lines.map((line) => [line.sourceStart, line.sourceEnd])).toEqual([
      [0, 2],
      [3, 5],
      [6, 8],
    ])
    expect(lines.map((line) => plainTextOfLine(line.spans))).toEqual(['ab', '中文', 'cd'])
    expect(lines.map((line) => source.slice(line.sourceStart, line.sourceEnd))).toEqual([
      'ab',
      '中文',
      'cd',
    ])
    // 第一行的“中”保留粗体，第二行的“文”来自第二个 span。
    expect(lines[1]!.spans).toEqual([
      { bold: true, text: '中' },
      { text: '文' },
    ])
  })

  test('超宽折行后的每段偏移仍能切回源文本', () => {
    const spans = [{ text: 'ab中文cd' }]
    const lines = semanticLines(spans, 2)
    expect(lines.map((line) => plainTextOfLine(line.spans))).toEqual(['ab', '中', '文', 'cd'])
    expect(lines.map((line) => [line.sourceStart, line.sourceEnd])).toEqual([
      [0, 2],
      [2, 3],
      [3, 4],
      [4, 6],
    ])
    for (const line of lines) {
      expect('ab中文cd'.slice(line.sourceStart, line.sourceEnd)).toBe(plainTextOfLine(line.spans))
    }
  })

  test('sourceOffset 把行内文本偏移映射回源偏移并夹到合法区间', () => {
    const lines = semanticLines([{ text: 'ab\n中文' }], 10)
    const second = lines[1]!
    expect(sourceOffset(second, 0)).toBe(3)
    expect(sourceOffset(second, 1)).toBe(4)
    expect(sourceOffset(second, 2)).toBe(5)
    expect(sourceOffset(second, -5)).toBe(3)
    expect(sourceOffset(second, 999)).toBe(5)
  })

  test('空行的 sourceStart 与 sourceEnd 相等', () => {
    const lines = semanticLines([{ text: 'a\n\nb' }], 10)
    expect(lines[1]).toEqual({ spans: [], sourceStart: 2, sourceEnd: 2 })
  })

  test('CRLF 的源偏移跨过 \\r\\n 两个字符', () => {
    const lines = semanticLines([{ text: 'a\r\nb' }], 10)
    expect(lines.map((line) => [line.sourceStart, line.sourceEnd])).toEqual([
      [0, 1],
      [3, 4],
    ])
  })

  test('文本便利入口：字符串也能折并带偏移', () => {
    const lines = semanticLines('你好世界', 4)
    expect(lines.map((line) => plainTextOfLine(line.spans))).toEqual(['你好', '世界'])
    expect(lines.map((line) => [line.sourceStart, line.sourceEnd])).toEqual([
      [0, 2],
      [2, 4],
    ])
  })
})

describe('⑦ plainTextOfLine / wrappedLineText / clipToWidth', () => {
  test('plainTextOfLine 拼接所有 span 文本', () => {
    expect(plainTextOfLine([{ text: 'ab', bold: true }, { text: 'cd' }])).toBe('abcd')
    expect(plainTextOfLine([])).toBe('')
  })

  test('wrappedLineText 把物理行拼回多行文本', () => {
    const lines = wrapSpans([{ text: '你好世界' }], 4)
    expect(wrappedLineText(lines)).toBe('你好\n世界')
  })

  test('wrappedLineText 传单行 spans 时等价于 plainTextOfLine', () => {
    expect(wrappedLineText([{ text: 'ab' }, { text: 'cd' }])).toBe('abcd')
    expect(wrappedLineText([])).toBe('')
  })

  test('clipToWidth 按显示宽度截断', () => {
    expect(clipToWidth('abcdef', 4)).toBe('abcd')
    expect(clipToWidth('abcdef', 10)).toBe('abcdef')
    expect(clipToWidth('你好世界', 5)).toBe('你好')
    expect(clipToWidth('中', 1)).toBe('')
    expect(clipToWidth('abc', 0)).toBe('')
  })

  test('clipToWidth 可选省略号并预留宽度', () => {
    expect(clipToWidth('abcdef', 4, true)).toBe('abc…')
    expect(clipToWidth('abcdef', 4, { ellipsis: true })).toBe('abc…')
    expect(clipToWidth('你好世界', 5, true)).toBe('你好…')
    expect(clipToWidth('中', 1, true)).toBe('…')
    expect(clipToWidth('abcdef', 4, { ellipsis: true, marker: '..' })).toBe('ab..')
    expect(clipToWidth('abcdef', 4, false)).toBe('abcd')
  })

  test('clipToWidth 不劈开组合字素', () => {
    expect(clipToWidth('e\u0301x', 1)).toBe('e\u0301')
    expect(clipToWidth('👨‍👩‍👧abc', 2)).toBe('👨‍👩‍👧')
  })
})

describe('⑧ 语义行类型与稳定性', () => {
  test('同一输入重复折行结果一致', () => {
    const spans: StyledSpan[] = [{ text: '重复 折行 https://a.example/x 测试', bold: true }]
    const first = semanticLines(spans, 9)
    const second = semanticLines(spans, 9)
    expect(second).toEqual(first)
    const semantic: SemanticLine[] = first
    expect(semantic.length).toBeGreaterThan(0)
  })
})
