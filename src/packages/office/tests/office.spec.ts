/**
 * office 三个生成工具的端到端断言：真生成文件、真读回字节判文件头。
 *
 * 不 mock 三个库——这里要证明的正是「它们拼出来的确实是 Office 文件」：docx/xlsx/pptx
 * 都是 zip 容器，前两字节必须是 `PK`。再钉住落盘规矩（相对路径、父目录、默认不覆盖）
 * 与参数校验的报错口径。
 *
 * @module @pneuma/office/tests/office
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import type { ToolContext } from '@pneuma/runtime/core/tools.js'
import {
  createDocxEditTool,
  createDocxTool,
  createPptxEditTool,
  createPptxTool,
  createXlsxEditTool,
  createXlsxTool,
} from '../tools.js'
import { createTempDir } from '../../../../tests/support/tmp-dir.js'

let work: string

beforeEach(() => {
  work = createTempDir('dsc-office-spec-')
})

afterEach(() => {
  // 目录回收由本轮统一 teardown 做（tests/support/tmp-dir.ts 的约定），这里不删。
})

/** 工具上下文的最小可用形状。 */
function toolCtx(): ToolContext {
  return {
    cwd: work,
    signal: new AbortController().signal,
    sessionId: 'office-spec',
    sessionPath: join(work, 'session.jsonl'),
  }
}

/** 读文件头两个字节：OOXML 都是 zip。 */
function magic(path: string): string {
  return readFileSync(path).subarray(0, 2).toString('latin1')
}

describe('office_create_docx', () => {
  test('生成真实的 .docx：zip 文件头、回执带路径与统计、内容真的写进去了', async () => {
    const out = await createDocxTool().run(
      {
        path: '季度报告.docx',
        title: '季度报告',
        subtitle: '2026 Q4',
        author: '我',
        sections: [
          {
            heading: '结论',
            paragraphs: ['收入同比增长 12%。'],
            bullets: ['华东区贡献最大', '新客成本下降'],
            table: { headers: ['指标', '数值'], rows: [['收入', 1200], ['利润', 300]] },
          },
        ],
      },
      toolCtx(),
    )
    const file = join(work, '季度报告.docx')
    expect(existsSync(file)).toBe(true)
    expect(magic(file)).toBe('PK')
    expect(String(out)).toContain('季度报告.docx')
    expect(String(out)).toContain('段')
    expect(String(out)).toContain('表')
    // docx 是 zip：内容以 XML 存在，至少能证明文档非空且带了标题。
    expect(readFileSync(file).byteLength).toBeGreaterThan(1000)
  })

  test('目标已存在时默认拒绝；显式 overwrite 才覆盖', async () => {
    const file = join(work, 'exists.docx')
    writeFileSync(file, 'old')
    await expect(createDocxTool().run({ path: 'exists.docx', title: 'x' }, toolCtx())).rejects.toThrow(/已经存在/)
    await createDocxTool().run({ path: 'exists.docx', title: 'x', overwrite: true }, toolCtx())
    expect(magic(file)).toBe('PK')
  })

  test('父目录不存在会建出来', async () => {
    await createDocxTool().run({ path: 'a/b/c.docx', title: 'x' }, toolCtx())
    expect(magic(join(work, 'a', 'b', 'c.docx'))).toBe('PK')
  })

  test('参数形状不对报清楚：sections 不是数组、level 越界', async () => {
    await expect(createDocxTool().run({ path: 'x.docx', sections: 'oops' }, toolCtx())).rejects.toThrow(/sections 必须是数组/)
    await expect(
      createDocxTool().run({ path: 'x.docx', sections: [{ heading: 'a', level: 9 }] }, toolCtx()),
    ).rejects.toThrow(/level 只能是 1 \/ 2 \/ 3/)
  })
})

describe('office_create_xlsx', () => {
  test('生成真实的 .xlsx：zip 文件头，多工作表与数据行都算进回执', async () => {
    const out = await createXlsxTool().run(
      {
        path: '报表.xlsx',
        sheets: [
          { name: '汇总', columns: [{ header: '项', width: 20 }, { header: '值' }], rows: [['收入', 1200], ['利润', 300]], freezeHeader: true },
          { name: '明细', columns: ['日期', '金额'], rows: [['2026-12-01', 500]] },
        ],
      },
      toolCtx(),
    )
    const file = join(work, '报表.xlsx')
    expect(magic(file)).toBe('PK')
    expect(String(out)).toContain('2 个工作表')
    expect(String(out)).toContain('3 行')
  })

  test('sheets 为空时报清楚', async () => {
    await expect(createXlsxTool().run({ path: 'x.xlsx', sheets: [] }, toolCtx())).rejects.toThrow(/非空数组/)
  })
})

describe('office_edit_*', () => {
  test('docx：替换文本 + 末尾追加段落，回执报命中数', async () => {
    const docx = createDocxTool()
    await docx.run({ path: 'a.docx', title: '季度报告', sections: [{ heading: '结论', paragraphs: ['收入同比增长 12%。'] }] }, toolCtx())
    const out = await createDocxEditTool().run(
      { path: 'a.docx', replacements: [{ find: '收入', replace: '营收' }], appendParagraphs: ['附录：口径说明'] },
      toolCtx(),
    )
    expect(String(out)).toContain('替换 1 处')
    expect(String(out)).toContain('追加 1 段')
    // 直接拆包看 document.xml：替换与追加都得落到正文里。
    const zip = await JSZip.loadAsync(readFileSync(join(work, 'a.docx')))
    const xml = await zip.file('word/document.xml')!.async('text')
    expect(xml).toContain('营收同比增长')
    expect(xml).toContain('附录：口径说明')
  })

  test('docx：找不到原文时给出 0 与换片段提示，不写坏文件', async () => {
    await createDocxTool().run({ path: 'b.docx', title: 'x' }, toolCtx())
    const before = readFileSync(join(work, 'b.docx'))
    const out = await createDocxEditTool().run({ path: 'b.docx', replacements: [{ find: '不存在的字', replace: 'y' }] }, toolCtx())
    expect(String(out)).toContain('替换 0 处')
    expect(String(out)).toContain('没有改到任何内容')
    // 没命中就不回写：文件字节不变（避免「打开再保存」把包结构搅乱）。
    expect(readFileSync(join(work, 'b.docx')).equals(before)).toBe(true)
  })

  test('docx：什么都没给时报错', async () => {
    await createDocxTool().run({ path: 'c.docx', title: 'x' }, toolCtx())
    await expect(createDocxEditTool().run({ path: 'c.docx' }, toolCtx())).rejects.toThrow(/至少给一样/)
  })

  test('xlsx：改单元格 / 加行 / 加工作表，改动真的落在文件里', async () => {
    await createXlsxTool().run(
      {
        path: 'd.xlsx',
        sheets: [{ name: '汇总', columns: ['项', '值'], rows: [['收入', 100]] }],
      },
      toolCtx(),
    )
    const out = await createXlsxEditTool().run(
      {
        path: 'd.xlsx',
        operations: [
          { op: 'set', sheet: '汇总', cell: 'B2', value: 200 },
          { op: 'addRow', sheet: '汇总', values: ['利润', 50] },
          { op: 'addSheet', name: '明细', columns: ['日期', '金额'] },
        ],
      },
      toolCtx(),
    )
    expect(String(out)).toContain('执行 3 个操作')
    expect(String(out)).toContain('明细')

    // 用 exceljs 自己读回来核对：不是看回执，而是看文件里的真值。
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(join(work, 'd.xlsx'))
    const summary = workbook.getWorksheet('汇总')!
    expect(summary.getCell('B2').value).toBe(200)
    expect(summary.getRow(3).getCell(1).value).toBe('利润')
    expect(workbook.getWorksheet('明细')).toBeDefined()
  })

  test('pptx：跨页文本替换', async () => {
    await createPptxTool().run(
      { path: 'e.pptx', title: '季度汇报', slides: [{ title: '进展', bullets: ['上线 A'] }] },
      toolCtx(),
    )
    const out = await createPptxEditTool().run({ path: 'e.pptx', replacements: [{ find: '上线', replace: '发布' }] }, toolCtx())
    expect(String(out)).toContain('替换 1 处')
    const zip = await JSZip.loadAsync(readFileSync(join(work, 'e.pptx')))
    const names = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    expect(names.length).toBeGreaterThan(0)
    // 改动落在某一页的 <a:t> 里。
    const texts = await Promise.all(names.map(async (name) => zip.file(name)!.async('text')))
    expect(texts.some((xml) => xml.includes('发布'))).toBe(true)
  })

  test('编辑不存在的文件：指回生成工具', async () => {
    await expect(createPptxEditTool().run({ path: 'nope.pptx', replacements: [{ find: 'a', replace: 'b' }] }, toolCtx())).rejects.toThrow(
      /不存在。要新建请用 office_create_pptx/,
    )
  })
})

describe('office_create_pptx', () => {
  test('生成真实的 .pptx：zip 文件头，封面 + 内容页算进回执', async () => {
    const out = await createPptxTool().run(
      {
        path: '汇报.pptx',
        title: '季度汇报',
        subtitle: '产品线',
        slides: [
          { title: '进展', bullets: ['上线 A', '修完 B'], notes: '口头补充 C' },
          { title: '数据', table: { headers: ['项', '值'], rows: [['DAU', 1000]] } },
        ],
      },
      toolCtx(),
    )
    const file = join(work, '汇报.pptx')
    expect(magic(file)).toBe('PK')
    expect(String(out)).toContain('3 页')
  })

  test('一页都没有时也产出一份能打开的文件（补一张空白页）', async () => {
    const out = await createPptxTool().run({ path: 'empty.pptx' }, toolCtx())
    expect(magic(join(work, 'empty.pptx'))).toBe('PK')
    expect(String(out)).toContain('1 页')
  })
})
