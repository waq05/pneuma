/**
 * TUI 渲染正确性回归：
 *
 * 1. 渲染选项不得启用 Ink 6.8 的 `incrementalRendering`（根盒高度 `rows - 1` + 尾随换行
 *    会让增量路径的 `cursorUp(previousVisible - 1)` 少上移一行，产生重影/重复行/光标错位）；
 * 2. 用「rows - 1 行根盒 + 标准整帧渲染」的 Ink 小例跑一遍真实的改行重绘，并用最小终端
 *    屏幕模型还原最终画面：变化的行必须原地替换，不能留下旧行或覆盖下一行。
 *
 * @module dsc/packages/tui/app/render-options.spec
 */
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { Box, render, Text } from 'ink'
import { describe, expect, test } from 'vitest'
import { TUI_RENDER_OPTIONS } from './render-options.js'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 最小 ANSI 屏幕模型：只覆盖 Ink 标准渲染会发出的序列（CSI A/G/2K/J 与 \n）。 */
class Screen {
  rows: string[]
  row = 0
  col = 0
  constructor(private readonly height: number, private readonly width: number) {
    this.rows = Array.from({ length: height }, () => ' '.repeat(width))
  }

  private put(text: string): void {
    const line = this.rows[this.row] ?? ' '.repeat(this.width)
    const chars = Array.from(line)
    let col = this.col
    for (const char of Array.from(text)) {
      if (col >= this.width) break
      chars[col] = char
      col += 1
    }
    this.rows[this.row] = chars.join('')
    this.col = col
  }

  feed(raw: string): void {
    let index = 0
    while (index < raw.length) {
      const char = raw[index]!
      if (char === '\x1b') {
        const rest = raw.slice(index)
        const match = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(rest)
        if (match !== null) {
          const params = match[1] ?? ''
          const cmd = match[2]
          const n = params === '' || params.startsWith('?') ? 1 : Number.parseInt(params, 10)
          if (cmd === 'A') this.row = Math.max(0, this.row - n)
          else if (cmd === 'B') this.row = Math.min(this.height - 1, this.row + n)
          else if (cmd === 'G') this.col = Math.max(0, n - 1)
          else if (cmd === 'K') {
            const line = this.rows[this.row] ?? ''
            this.rows[this.row] = line.slice(0, this.col).padEnd(this.width, ' ')
          } else if (cmd === 'J') {
            if (params === '2') this.rows = Array.from({ length: this.height }, () => ' '.repeat(this.width))
          }
          index += match[0].length
          continue
        }
        // 其余 ESC 序列（同步输出等）直接跳过两个字符
        index += 2
        continue
      }
      if (char === '\n') {
        this.row = Math.min(this.height - 1, this.row + 1)
        this.col = 0
        index += 1
        continue
      }
      if (char === '\r') {
        this.col = 0
        index += 1
        continue
      }
      this.put(char)
      index += 1
    }
  }

  lines(): string[] {
    return this.rows.map((line) => line.trimEnd())
  }
}

function makeStdout(): {
  stdout: PassThrough & { columns: number; rows: number; isTTY: boolean }
  screen: Screen
  raw: () => string
} {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = 40
  stdout.rows = 8
  stdout.isTTY = true
  const screen = new Screen(8, 40)
  let buffer = ''
  stdout.on('data', (chunk: Buffer) => {
    const text = String(chunk)
    buffer += text
    screen.feed(text)
  })
  return { stdout, screen, raw: () => buffer }
}

describe('TUI 渲染选项', () => {
  test('不启用 Ink incrementalRendering（Ink 6.8 尾随换行下会错一行）', () => {
    expect('incrementalRendering' in TUI_RENDER_OPTIONS).toBe(false)
  })
})

describe('标准整帧渲染在 rows-1 根盒下重绘不串行', () => {
  test('改中间一行：原地替换，无旧行残留、不覆盖下一行', async () => {
    const { stdout, screen } = makeStdout()
    const stdin = new PassThrough() as PassThrough & {
      isTTY: boolean
      setRawMode: (mode: boolean) => void
      ref: () => void
      unref: () => void
    }
    stdin.isTTY = true
    stdin.setRawMode = () => {}
    stdin.ref = () => {}
    stdin.unref = () => {}
    const frameHeight = stdout.rows - 1
    const view = (lines: string[]): ReturnType<typeof createElement> =>
      createElement(
        Box,
        { height: frameHeight, width: '100%', flexDirection: 'column', overflow: 'hidden' },
        ...lines.map((line, index) => createElement(Text, { key: index }, line)),
      )
    const instance = render(view(['AAA', 'BBB', 'CCC']), {
      ...TUI_RENDER_OPTIONS,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    })
    await sleep(80)
    expect(screen.lines().slice(0, 4)).toEqual(['AAA', 'BBB', 'CCC', ''])

    instance.rerender(view(['AAA', 'XXX', 'CCC']))
    await sleep(80)
    expect(screen.lines().slice(0, 4)).toEqual(['AAA', 'XXX', 'CCC', ''])

    instance.rerender(view(['AAA', 'XXX', 'YYY']))
    await sleep(80)
    expect(screen.lines().slice(0, 4)).toEqual(['AAA', 'XXX', 'YYY', ''])
    instance.unmount()
  })
})
