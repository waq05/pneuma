/**
 * TUI 语法高亮（`syntax.ts`）的确定性测试。
 *
 * 覆盖：语言白名单/别名归一、内置支持语言的冒烟、TS/JSON/bash 至少两种颜色 token、
 * 样式位（bold/italic/underline/strike）映射、内置与自定义主题、空输入/未知语言/超限
 * 的 null 回落，以及输出与源文本逐行对齐。
 *
 * @module dsc/packages/tui/app/syntax.spec
 */
import { describe, expect, test } from 'vitest'
import { plainTextOfLine, type StyledSpan } from './line-model.js'
import {
  DEFAULT_SYNTAX_THEME,
  highlightCode,
  isHighlightable,
  normalizeLang,
  registerSyntaxTheme,
  syntaxThemeColors,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINES,
  MAX_HIGHLIGHT_LINE_CHARS,
} from './syntax.js'

/** 把高亮结果拍成纯文本行，方便与 `code.split('\n')` 比对。 */
const plainLines = (lines: StyledSpan[][]): string[] =>
  lines.map((line) => line.map((span) => span.text).join(''))

/** 一行里不同前景色的数量。 */
const colorCount = (lines: StyledSpan[][]): number =>
  new Set(lines.flat().map((span) => span.color).filter((color) => color !== undefined)).size

describe('① 语言名归一与白名单', () => {
  test('短名与别名归一', () => {
    expect(normalizeLang('ts')).toBe('typescript')
    expect(normalizeLang('TS')).toBe('typescript')
    expect(normalizeLang(' ts ')).toBe('typescript')
    expect(normalizeLang('mts')).toBe('typescript')
    expect(normalizeLang('tsx')).toBe('tsx')
    expect(normalizeLang('js')).toBe('javascript')
    expect(normalizeLang('jsx')).toBe('jsx')
    expect(normalizeLang('json')).toBe('json')
    expect(normalizeLang('sh')).toBe('bash')
    expect(normalizeLang('bash')).toBe('bash')
    expect(normalizeLang('shell')).toBe('bash')
    expect(normalizeLang('zsh')).toBe('bash')
    expect(normalizeLang('shellscript')).toBe('bash')
    expect(normalizeLang('py')).toBe('python')
    expect(normalizeLang('rs')).toBe('rust')
    expect(normalizeLang('golang')).toBe('go')
    expect(normalizeLang('yml')).toBe('yaml')
    expect(normalizeLang('patch')).toBe('diff')
    expect(normalizeLang('md')).toBe('markdown')
  })

  test('围栏属性、花括号与 language- 前缀可归一', () => {
    expect(normalizeLang('ts title="demo.ts"')).toBe('typescript')
    expect(normalizeLang('language-ts')).toBe('typescript')
    expect(normalizeLang('{.json}')).toBe('json')
    expect(normalizeLang('.py')).toBe('python')
  })

  test('未知语言、纯文本语言与空值返回 null', () => {
    expect(normalizeLang('brainfuck')).toBeNull()
    expect(normalizeLang('text')).toBeNull()
    expect(normalizeLang('plaintext')).toBeNull()
    expect(normalizeLang('')).toBeNull()
    expect(normalizeLang('   ')).toBeNull()
    expect(normalizeLang(null)).toBeNull()
    expect(normalizeLang(undefined)).toBeNull()
  })

  test('isHighlightable 与 normalizeLang 同口径', () => {
    expect(isHighlightable('tsx')).toBe(true)
    expect(isHighlightable('bash')).toBe(true)
    expect(isHighlightable('cobol')).toBe(false)
    expect(isHighlightable(null)).toBe(false)
    expect(isHighlightable('text')).toBe(false)
  })
})

describe('② 常用语言高亮', () => {
  test('TypeScript 至少两种颜色，纯文本逐行一致', () => {
    const code = ['const answer: number = 42', '// 注释', 'console.log("hi")'].join('\n')
    const lines = highlightCode(code, 'ts')
    expect(lines).not.toBeNull()
    expect(lines).toHaveLength(3)
    expect(colorCount(lines!)).toBeGreaterThanOrEqual(2)
    expect(plainLines(lines!)).toEqual(code.split('\n'))
    // token 都应带 text 且非空。
    for (const span of lines!.flat()) {
      expect(typeof span.text).toBe('string')
      expect(span.text.length).toBeGreaterThan(0)
    }
  })

  test('JSON 至少两种颜色', () => {
    const code = '{"name":"pneuma","ok":true,"count":3}'
    const lines = highlightCode(code, 'json')
    expect(lines).not.toBeNull()
    expect(colorCount(lines!)).toBeGreaterThanOrEqual(2)
    expect(plainLines(lines!)).toEqual([code])
  })

  test('bash（sh 别名）至少两种颜色', () => {
    const code = ['echo "hello" # 注释', 'ls -la | grep ts'].join('\n')
    const lines = highlightCode(code, 'sh')
    expect(lines).not.toBeNull()
    expect(lines).toHaveLength(2)
    expect(colorCount(lines!)).toBeGreaterThanOrEqual(2)
    expect(plainLines(lines!)).toEqual(code.split('\n'))
  })

  test('Python 冒烟', () => {
    const code = ['def f(x):', '    return x + 1'].join('\n')
    const lines = highlightCode(code, 'py')
    expect(lines).not.toBeNull()
    expect(colorCount(lines!)).toBeGreaterThanOrEqual(2)
    expect(plainLines(lines!)).toEqual(code.split('\n'))
  })

  test('打包的 15 种语言都能高亮且行数不变', () => {
    const samples: Array<[string, string]> = [
      ['typescript', 'const x = 1'],
      ['tsx', 'const el = <div>{1}</div>'],
      ['javascript', 'const x = 1'],
      ['jsx', 'const el = <div />'],
      ['json', '{"a":1}'],
      ['bash', 'echo hi'],
      ['python', 'def f():\n  return 1'],
      ['rust', 'fn main() {}'],
      ['go', 'package main'],
      ['css', '.a { color: red; }'],
      ['html', '<div class="x">hi</div>'],
      ['yaml', 'a: 1'],
      ['sql', 'SELECT * FROM t;'],
      ['diff', '@@ -1 +1 @@\n-a\n+b'],
      ['markdown', '# hi\n\n**bold**'],
    ]
    for (const [lang, code] of samples) {
      const lines = highlightCode(code, lang)
      expect(lines, `${lang} 应可高亮`).not.toBeNull()
      expect(plainLines(lines!), `${lang} 行数应一致`).toEqual(code.split('\n'))
    }
  })
})

describe('③ 空行、空输入与未知语言', () => {
  test('空代码返回 null', () => {
    expect(highlightCode('', 'ts')).toBeNull()
    expect(highlightCode('', 'json')).toBeNull()
  })

  test('未知语言 / 空语言返回 null', () => {
    expect(highlightCode('const x = 1', 'brainfuck')).toBeNull()
    expect(highlightCode('const x = 1', 'text')).toBeNull()
    expect(highlightCode('const x = 1', null)).toBeNull()
    expect(highlightCode('const x = 1', undefined)).toBeNull()
    expect(highlightCode('const x = 1', '')).toBeNull()
  })

  test('中间空行与末尾换行保留，空行是 []', () => {
    const code = 'const a = 1\n\nconst b = 2\n'
    const lines = highlightCode(code, 'ts')
    expect(lines).not.toBeNull()
    expect(lines).toHaveLength(4)
    expect(lines![1]).toEqual([])
    expect(lines![3]).toEqual([])
    expect(plainLines(lines!).join('\n')).toBe(code)
  })

  test('畸形输入不抛异常（返回结果或 null 都接受，但不崩）', () => {
    expect(() => highlightCode('const x = "unterminated', 'ts')).not.toThrow()
    const lines = highlightCode('const x = "unterminated', 'ts')
    expect(lines === null || Array.isArray(lines)).toBe(true)
  })
})

describe('④ 安全与性能阈值', () => {
  test('单行超过 4096 字符跳过高亮', () => {
    expect(MAX_HIGHLIGHT_LINE_CHARS).toBe(4096)
    expect(highlightCode('a'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 1), 'ts')).toBeNull()
  })

  test('单行恰好 4096 字符仍可高亮（阈值是“超过”）', () => {
    const lines = highlightCode('a'.repeat(MAX_HIGHLIGHT_LINE_CHARS), 'ts')
    expect(lines).not.toBeNull()
  })

  test('行数超过 10000 跳过高亮', () => {
    expect(MAX_HIGHLIGHT_LINES).toBe(10_000)
    const tooManyLines = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, () => 'x').join('\n')
    expect(highlightCode(tooManyLines, 'ts')).toBeNull()
  })

  test('总长度超过 512KiB 跳过高亮（每行都不超单行上限）', () => {
    expect(MAX_HIGHLIGHT_CHARS).toBe(512 * 1024)
    const line = 'a'.repeat(4000)
    const lines = Math.floor(MAX_HIGHLIGHT_CHARS / (line.length + 1)) + 2
    const tooLong = Array.from({ length: lines }, () => line).join('\n')
    expect(tooLong.length).toBeGreaterThan(MAX_HIGHLIGHT_CHARS)
    expect(tooLong.split('\n').every((row) => row.length <= MAX_HIGHLIGHT_LINE_CHARS)).toBe(true)
    expect(tooLong.split('\n').length).toBeLessThanOrEqual(MAX_HIGHLIGHT_LINES)
    expect(highlightCode(tooLong, 'ts')).toBeNull()
  })
})

describe('⑤ 样式位与主题', () => {
  test('默认主题是 github-dark，并返回背景 / 前景色', () => {
    expect(DEFAULT_SYNTAX_THEME).toBe('github-dark')
    const colors = syntaxThemeColors()
    expect(colors.name).toBe('github-dark')
    expect(colors.background).toMatch(/^#/)
    expect(colors.foreground).toMatch(/^#/)
  })

  test('内置主题别名与未知主题回落', () => {
    expect(syntaxThemeColors('dark').name).toBe('github-dark')
    expect(syntaxThemeColors('light').name).toBe('github-light')
    expect(syntaxThemeColors('no-such-theme').name).toBe('github-dark')
    const defaultLines = highlightCode('const x = 1', 'ts')
    expect(highlightCode('const x = 1', 'ts', 'no-such-theme')).toEqual(defaultLines)
  })

  test('注册自定义主题：名称生效、颜色与粗斜体/下划线/删除线映射正确', () => {
    const customTheme = {
      name: 'ignored-by-registration',
      type: 'dark' as const,
      colors: {
        'editor.background': '#010203',
        'editor.foreground': '#fafafa',
      },
      settings: [
        { settings: { foreground: '#fafafa', background: '#010203' } },
        { scope: ['storage.type'], settings: { foreground: '#ff00aa', fontStyle: 'bold italic underline' } },
        { scope: ['comment'], settings: { foreground: '#888888', fontStyle: 'italic strikethrough' } },
      ],
    }
    expect(registerSyntaxTheme('Test-Custom', customTheme as never)).toBe(true)

    const lines = highlightCode('const x = 1 // c', 'typescript', 'test-custom')
    expect(lines).not.toBeNull()
    const tokens = lines![0]!
    const keyword = tokens.find((span) => span.text === 'const')
    expect(keyword).toMatchObject({
      text: 'const',
      color: '#FF00AA',
      bold: true,
      italic: true,
      underline: true,
    })
    const comment = tokens.find((span) => span.text === '// c')
    expect(comment).toMatchObject({
      text: '// c',
      color: '#888888',
      italic: true,
      strike: true,
    })

    const colors = syntaxThemeColors('test-custom')
    expect(colors).toEqual({ name: 'test-custom', background: '#010203', foreground: '#fafafa' })
  })

  test('自定义主题注册失败条件', () => {
    const theme = { name: 'x', type: 'dark' as const, colors: {}, settings: [] }
    expect(registerSyntaxTheme('', theme as never)).toBe(false)
    expect(registerSyntaxTheme('   ', theme as never)).toBe(false)
    expect(registerSyntaxTheme('github-dark', theme as never)).toBe(false)
    expect(registerSyntaxTheme('broken', null as never)).toBe(false)
  })

  test('高亮结果可直接喂给 line-model 的 plainTextOfLine', () => {
    const lines = highlightCode('const x = 1', 'ts')
    expect(lines).not.toBeNull()
    expect(plainTextOfLine(lines![0]!)).toBe('const x = 1')
  })
})
