/**
 * markdown 子集解析 + 渲染的确定性测试（迁自 `scripts/markdown-render-test.mjs`）。
 *
 * ## 两截，两种测法
 *
 * - **解析器**（`markdown.ts`）是纯函数：逐块断言 kind / level / 行列数 / 语言。
 * - **渲染**（`MarkdownView.tsx`）走真 ink：PassThrough 管道渲一帧，剥 ANSI 后读文本。
 *   要验的正是「星号井号必须消失、表格出框线、链接带补注」——这些只有帧上看得见。
 *
 * 表格竖线对齐是单独一条：CJK 在终端占两列，宽度算错时表头与内容会错位，而这是
 * 用户一眼就能看出的翻车点（断言方式是量每条框线所在显示列，要求全帧一致）。
 *
 * ## 归 tui project
 *
 * ink 渲染在 node 里跑、靠假 stdout 拿帧，不是 jsdom。帧取法同 `pickers.spec.ts`：
 * 等输出长度连续几拍不变再收（这版 ink 没有 `lastFrame`，固定 sleep 在慢机器上会读半帧）。
 *
 * @module dsc/packages/tui/app/markdown-render.spec
 */
import { PassThrough } from 'node:stream'
import { createElement, type ReactElement } from 'react'
import { render } from 'ink'
import { describe, expect, test } from 'vitest'
import { parseInline, parseMarkdown } from './markdown.js'
import { displayWidth } from './display-width.js'
import { MarkdownView } from './MarkdownView.js'
import { layoutMarkdown } from './markdown-layout.js'

/** 一份画全七种块的样例文档（解析与渲染共用）。 */
const DOC = [
  '## 结论',
  '**晴到多云**，全天无雨。',
  '',
  '- **工作目录**：`D:\\dsc`，先确认位置',
  '- 第二条',
  '',
  '1. 第一点',
  '2. 第二点',
  '',
  '| 项目 | 国内源 | 国际源 |',
  '| --- | --- | --- |',
  '| 气温 | 14 ℃ ~ 25 ℃ | 11 ℃ ~ 24 ℃ |',
  '| 降水 | 未提供 | 0% |',
  '',
  '> 引用一句',
  '',
  '```ts',
  'const x = 1',
  '```',
].join('\n')

/** 剥掉 ANSI 与光标控制序列。 */
function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')
}

/** 渲一个元素一帧再收回（等输出长度连续几拍不变，最多 3 秒）。 */
async function renderElementFrame(element: ReactElement): Promise<string> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number }
  stdout.columns = 100
  stdout.rows = 40
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += String(chunk)
  })
  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  const startedAt = Date.now()
  const deadline = startedAt + 3_000
  let previous = -1
  let stable = 0
  while (Date.now() < deadline) {
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
    if (output.length === previous) stable += 1
    else {
      stable = 0
      previous = output.length
    }
    if (Date.now() - startedAt >= 120 && stable >= 3) break
  }
  instance.unmount()
  return stripAnsi(output)
}

async function renderFrame(source: string): Promise<string> {
  return renderElementFrame(createElement(MarkdownView, { source }))
}

describe('① 行内解析', () => {
  test('粗体解析', () => {
    const bold = parseInline('**晴到多云**，全天无雨')
    expect(bold.some((span) => span.bold === true && span.text === '晴到多云')).toBe(true)
    expect(bold.some((span) => span.text === '，全天无雨')).toBe(true)
  })

  test('行内代码解析', () => {
    const code = parseInline('西北风 `3-4 级` 转微风')
    expect(code.some((span) => span.code === true && span.text === '3-4 级')).toBe(true)
  })

  test('链接解析', () => {
    const link = parseInline('[数据来源](https://weather.example.com) 已核对')
    expect(link.some((span) => span.link === 'https://weather.example.com' && span.text === '数据来源')).toBe(true)
  })

  test('snake_case 不当斜体', () => {
    const snake = parseInline('变量 foo_bar_baz 与 my_var 不受斜体影响')
    expect(snake.some((span) => span.italic === true)).toBe(false)
  })

  test('嵌套解析（粗体套代码）', () => {
    const nested = parseInline('**粗体里 `code` 套**')
    expect(nested.some((span) => span.bold === true && span.code === true && span.text === 'code')).toBe(true)
  })
})

describe('② 块解析', () => {
  /** 七块按顺序：标题 / 段 / 无序 / 有序 / 表 / 引 / 码。 */
  const blocks = parseMarkdown(DOC)

  test('块数（标题/段/无序/有序/表/引/码）', () => {
    expect(blocks).toHaveLength(7)
  })

  test('H2 标题', () => {
    const heading = blocks[0]
    expect(heading?.kind).toBe('heading')
    expect(heading?.kind === 'heading' ? heading.level : undefined).toBe(2)
  })

  test('段落含粗体 span', () => {
    const paragraph = blocks[1]
    expect(paragraph?.kind).toBe('paragraph')
    expect(paragraph?.kind === 'paragraph' ? paragraph.rows[0]?.some((span) => span.bold === true) : false).toBe(true)
  })

  test('无序列表两项', () => {
    const list = blocks[2]
    expect(list?.kind).toBe('list')
    expect(list?.kind === 'list' ? list.ordered : undefined).toBe(false)
    expect(list?.kind === 'list' ? list.items.length : -1).toBe(2)
  })

  test('有序列表两项', () => {
    const list = blocks[3]
    expect(list?.kind).toBe('list')
    expect(list?.kind === 'list' ? list.ordered : undefined).toBe(true)
    expect(list?.kind === 'list' ? list.items.length : -1).toBe(2)
  })

  test('表格 3 列 2 行', () => {
    const table = blocks[4]
    expect(table?.kind).toBe('table')
    expect(table?.kind === 'table' ? table.header.length : -1).toBe(3)
    expect(table?.kind === 'table' ? table.rows.length : -1).toBe(2)
  })

  test('表格表头首格', () => {
    const table = blocks[4]
    expect(table?.kind === 'table' ? table.header[0]?.[0]?.text : undefined).toBe('项目')
  })

  test('引用块', () => {
    expect(blocks[5]?.kind).toBe('quote')
  })

  test('代码块带语言', () => {
    const code = blocks[6]
    expect(code?.kind).toBe('code')
    expect(code?.kind === 'code' ? code.lang : undefined).toBe('ts')
    expect(code?.kind === 'code' ? code.lines[0] : undefined).toBe('const x = 1')
  })

  test('显示宽度 CJK=2、ASCII=1', () => {
    expect(displayWidth('气温')).toBe(4)
    expect(displayWidth('ab')).toBe(2)
  })

  test('未闭合围栏照收（不崩）', () => {
    const unclosed = parseMarkdown('```ts\nconst x = 1')
    expect(unclosed).toHaveLength(1)
    expect(unclosed[0]?.kind).toBe('code')
  })
})

describe('③ 渲染（真 ink 管道）', () => {
  test('标题不带井号', async () => {
    const frame = await renderFrame(DOC)
    expect(frame.split('\n').some((line) => line.trim() === '结论')).toBe(true)
    expect(frame.includes('## ')).toBe(false)
  })

  test('粗体不带星号', async () => {
    const frame = await renderFrame(DOC)
    expect(frame.includes('**')).toBe(false)
    expect(frame.includes('晴到多云，全天无雨。')).toBe(true)
  })

  test('行内代码不带反引号（围栏行的反引号合法）', async () => {
    const frame = await renderFrame(DOC)
    const lines = frame.split('\n')
    expect(frame.includes('D:\\dsc')).toBe(true)
    expect(lines.some((line) => line.includes('D:\\dsc') && line.includes('`'))).toBe(false)
  })

  test('列表符号渲染', async () => {
    const frame = await renderFrame(DOC)
    expect(frame.includes('- 工作目录')).toBe(true)
    expect(frame.includes('1. 第一点')).toBe(true)
  })

  test('表格框线', async () => {
    const frame = await renderFrame(DOC)
    expect(frame.includes('┌')).toBe(true)
    expect(frame.includes('┼')).toBe(true)
    expect(frame.includes('└')).toBe(true)
  })

  test('表格竖线全对齐（CJK 宽度算错的经典翻车点）', async () => {
    const frame = await renderFrame(DOC)
    const markCols = frame
      .split('\n')
      .filter((line) => /[│┌┬┐├┼┤└┴┘]/.test(line))
      .map((line) => {
        const cols: number[] = []
        let width = 0
        for (const ch of line) {
          if ('│┌┬┐├┼┤└┴┘'.includes(ch)) cols.push(width)
          width += displayWidth(ch)
        }
        return cols.join(',')
      })
    expect(markCols.length).toBeGreaterThan(0)
    expect(new Set(markCols).size).toBe(1)
  })

  test('表格表头居中行', async () => {
    const frame = await renderFrame(DOC)
    expect(frame.split('\n').some((line) => line.includes('│') && line.includes('项目'))).toBe(true)
  })

  test('引用符号渲染', async () => {
    const frame = await renderFrame(DOC)
    expect(frame.includes('▎')).toBe(true)
    expect(frame.includes('引用一句')).toBe(true)
    expect(frame.includes('> 引用')).toBe(false)
  })

  test('围栏行保留语言、正文缩进', async () => {
    const frame = await renderFrame(DOC)
    expect(frame.includes('```ts')).toBe(true)
    expect(frame.split('\n').some((line) => line === '  const x = 1')).toBe(true)
  })

  test('mermaid 围栏画成字符图，不留语言标记', async () => {
    const frame = await renderFrame(
      ['```mermaid', 'flowchart TD', 'A[Start] --> B[Work]', 'B --> C{Done?}', '```'].join('\n'),
    )
    expect(frame.includes('```mermaid')).toBe(false)
    expect(frame.includes('Start')).toBe(true)
    // 决策节点带 ◇ 前缀，边框是方角。
    expect(frame.includes('◇ Done?')).toBe(true)
    expect(frame.includes('┌')).toBe(true)
    expect(frame.includes('│')).toBe(true)
  })

  test('画不出来的 mermaid 退回源码并写原因', async () => {
    const frame = await renderFrame(['```mermaid', 'gitGraph', 'commit', '```'].join('\n'))
    expect(frame.includes('网页版可看图')).toBe(true)
    expect(frame.includes('gitGraph')).toBe(true)
  })
})

describe('④ 链接：OSC 8 元数据 + 不再重复补注 url', () => {
  test('链接文本在帧上，目标是 link 元数据（终端原生超链接）', async () => {
    const frame = await renderFrame('看[数据来源](https://a.b/c)即知')
    expect(frame.includes('数据来源')).toBe(true)
    expect(frame.includes('(https://a.b/c)')).toBe(false)
    const lines = layoutMarkdown('看[数据来源](https://a.b/c)即知', { width: 40 })
    expect(lines[0]?.spans.some((span) => span.link === 'https://a.b/c')).toBe(true)
    expect(lines[0]?.spans.some((span) => span.text === '数据来源')).toBe(true)
  })

  test('链接关闭时退回文本 + (url) 补注', async () => {
    const lines = layoutMarkdown('看[数据来源](https://a.b/c)即知', { width: 40, links: false })
    expect(lines[0]?.text).toContain('数据来源 (https://a.b/c)')
  })

  test('裸 URL 自动成链接；危险 scheme 不生成', () => {
    const lines = layoutMarkdown('见 https://example.com/a。', { width: 60 })
    expect(lines[0]?.spans.some((span) => span.link === 'https://example.com/a')).toBe(true)
    const bad = parseInline('[点我](javascript:alert(1))')
    expect(bad.some((span) => span.link !== undefined)).toBe(true)
    const safe = layoutMarkdown('[点我](javascript:alert(1))', { width: 60 })
    expect(safe[0]?.spans.some((span) => span.link !== undefined)).toBe(false)
  })
})

describe('⑤ 0.7.x 扩展：任务列表/删除线/标题层级/嵌套/代码高亮/行数同源', () => {
  test('任务列表解析出勾选态与嵌套层级', () => {
    const blocks = parseMarkdown('- [ ] 未完成\n- [x] 已完成\n  - 子项')
    const list = blocks[0]
    expect(list?.kind).toBe('list')
    if (list?.kind !== 'list') return
    expect(list.tasks).toEqual([false, true, undefined])
    expect(list.levels).toEqual([0, 0, 1])
    const frame = parseInline('~~删掉~~ 保留')
    expect(frame.some((span) => span.strike === true && span.text === '删掉')).toBe(true)
  })

  test('4–6 级标题与分割线', () => {
    const blocks = parseMarkdown('#### 四级\n##### 五级\n###### 六级\n\n---')
    expect(blocks.filter((block) => block.kind === 'heading').map((block) => (block.kind === 'heading' ? block.level : 0))).toEqual([4, 5, 6])
    expect(blocks.some((block) => block.kind === 'hr')).toBe(true)
  })

  test('代码块语法高亮：同一行多个 token 颜色；未知语言退纯文本', () => {
    const lines = layoutMarkdown('```ts\nconst x = 1\n```', { width: 80 })
    expect(lines.some((line) => line.text === '```ts')).toBe(true)
    const code = lines.find((line) => line.text.includes('const x = 1'))
    const colors = new Set(code?.spans.map((span) => span.color).filter((color) => color !== undefined))
    expect(colors.size).toBeGreaterThan(1)
    const unknown = layoutMarkdown('```unknownlang\nconst x = 1\n```', { width: 80 })
    const plain = unknown.find((line) => line.text.includes('const x = 1'))
    expect(plain?.spans.filter((span) => span.color !== undefined && span.color !== undefined).length).toBeLessThanOrEqual(2)
  })

  test('列表项/任务项不丢文本、折行后行数与布局一致', () => {
    const source = ['- [x] 做完一件事', '- [ ] 还没做', '  1. 子步骤'].join('\n')
    const lines = layoutMarkdown(source, { width: 24 })
    const text = lines.map((line) => line.text).join('\n')
    expect(text).toContain('[x] 做完一件事')
    expect(text).toContain('[ ] 还没做')
    expect(text).toContain('子步骤')
    expect(lines.every((line) => displayWidth(line.text) <= 24 || line.text.includes('sub'))).toBe(true)
  })
})

describe('⑥ 流式未闭合围栏预览与节流补刷', () => {
  test('未闭合 ``` 围栏不再整块空白：流式期间能看到代码内容', async () => {
    const frame = await renderElementFrame(
      createElement(MarkdownView, {
        source: ['前文', '```js', 'const streaming = 1', 'const more = 2', ''].join('\n'),
        streaming: true,
        width: 60,
      }),
    )
    expect(frame).toContain('前文')
    expect(frame).toContain('const streaming = 1')
    expect(frame).toContain('const more = 2')
  })

  test('闭合后内容连续；普通代码块不受影响', async () => {
    const frame = await renderElementFrame(
      createElement(MarkdownView, {
        source: ['前文', '```js', 'const a = 1', '```', '后文'].join('\n'),
        streaming: true,
        width: 60,
      }),
    )
    expect(frame).toContain('前文')
    expect(frame).toContain('const a = 1')
    expect(frame).toContain('后文')
  })
})
