/**
 * 用 `docx` 库（docx-js）拼一份 Word 文档：标题页、标题层级、段落、项目符号、表格。
 *
 * 为什么在宿主进程里直接拼而不是让模型写脚本：模型只需要给结构化内容，不用懂 OOXML
 * 与 docx-js 的 API；拼装代码只有这一份，行为可测、可复现。需要排版自由度更大的场合，
 * 后续再加「脚本口」，这一层仍是默认路径。
 *
 * 库是懒加载的：插件挂载时不加载 docx（它连带 fflate），第一次真正生成才 import。
 *
 * @module @pneuma/office/build-docx
 */

/** 一张表：表头 + 数据行，单元格只放纯文本。 */
export interface DocxTableSpec {
  headers: string[]
  rows: string[][]
}

/** 一节：可选标题 + 段落 + 项目符号 + 表格，按这个顺序排。 */
export interface DocxSectionSpec {
  heading?: string
  /** 标题级别 1-3，缺省 1。 */
  level?: 1 | 2 | 3
  paragraphs?: string[]
  bullets?: string[]
  table?: DocxTableSpec
  /** 这一节从新的一页开始（封面 / 附录常用）。 */
  pageBreakBefore?: boolean
}

/** 整份文档的结构化输入。 */
export interface DocxSpec {
  title?: string
  subtitle?: string
  author?: string
  sections?: DocxSectionSpec[]
}

/** 生成结果：字节数与内容统计（回执里给人看）。 */
export interface DocxBuildResult {
  bytes: number
  paragraphs: number
  tables: number
}

/** docx 模块的形状：只在真正调用时 import，所以类型也从 import 里取。 */
type DocxModule = typeof import('docx')

let cached: DocxModule | null = null

/** 拿一次 docx 模块并缓存：同一进程里多次生成不重复加载。 */
async function docxModule(): Promise<DocxModule> {
  if (cached === null) cached = await import('docx')
  return cached
}

/** 把一份结构化文档写成 .docx 字节。 */
export async function buildDocx(spec: DocxSpec): Promise<{ buffer: Buffer; stats: DocxBuildResult }> {
  const { AlignmentType, Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } =
    await docxModule()
  const headings = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3] as const

  const children: (InstanceType<typeof Paragraph> | InstanceType<typeof Table>)[] = []
  let paragraphCount = 0
  let tableCount = 0

  if (spec.title !== undefined && spec.title !== '') {
    children.push(new Paragraph({ text: spec.title, heading: HeadingLevel.TITLE, alignment: AlignmentType.CENTER }))
    paragraphCount += 1
  }
  if (spec.subtitle !== undefined && spec.subtitle !== '') {
    children.push(new Paragraph({ text: spec.subtitle, alignment: AlignmentType.CENTER }))
    paragraphCount += 1
  }
  if (spec.author !== undefined && spec.author !== '') {
    children.push(new Paragraph({ text: spec.author, alignment: AlignmentType.CENTER }))
    paragraphCount += 1
  }

  for (const section of spec.sections ?? []) {
    if (section.heading !== undefined && section.heading !== '') {
      children.push(
        new Paragraph({
          text: section.heading,
          heading: headings[Math.min(Math.max(section.level ?? 1, 1), 3) - 1],
          pageBreakBefore: section.pageBreakBefore === true,
        }),
      )
      paragraphCount += 1
    }
    for (const text of section.paragraphs ?? []) {
      children.push(new Paragraph({ text }))
      paragraphCount += 1
    }
    for (const text of section.bullets ?? []) {
      children.push(new Paragraph({ text, bullet: { level: 0 } }))
      paragraphCount += 1
    }
    if (section.table !== undefined) {
      const header = new TableRow({
        tableHeader: true,
        children: section.table.headers.map(
          (text) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text, bold: true })] })] }),
        ),
      })
      const rows = section.table.rows.map(
        (row) => new TableRow({ children: row.map((text) => new TableCell({ children: [new Paragraph({ text })] })) }),
      )
      children.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [header, ...rows] }))
      tableCount += 1
    }
  }

  const document = new Document({
    creator: spec.author !== undefined && spec.author !== '' ? spec.author : 'Pneuma',
    title: spec.title ?? '',
    sections: [{ children }],
  })
  const buffer = await Packer.toBuffer(document)
  return { buffer, stats: { bytes: buffer.byteLength, paragraphs: paragraphCount, tables: tableCount } }
}
