/**
 * 用 `pptxgenjs` 拼一份 PowerPoint：封面 + 每页标题 / 要点 / 表格 / 备注。
 *
 * 版式只做「能直接拿去开会」这一档：封面深色、内容页浅色、标题与正文两档字号、
 * 表格走原生表格。复杂图形、动画、母版留给以后（模型真要，走生成后的手工调整）。
 *
 * 为什么这里自己写一小份类型：pptxgenjs 4.0.1 的 d.ts 把默认导出声明成了模块命名空间，
 * `import('pptxgenjs').default` 被 TS 认成整个模块而不是那个类，直接用会报「缺
 * prototype / AlignH」。本文件只在边界上转一次型，后面的调用仍按结构化接口校验。
 *
 * @module @pneuma/office/build-pptx
 */

/** 一页里的表格。 */
export interface PptxTableSpec {
  headers: string[]
  rows: string[][]
}

/** 一页幻灯片的结构化输入。 */
export interface PptxSlideSpec {
  title?: string
  /** 副标题：只在一页没有 bullets / table 时单独占一行，不做封面。 */
  subtitle?: string
  bullets?: string[]
  paragraphs?: string[]
  table?: PptxTableSpec
  /** 演讲者备注。 */
  notes?: string
}

/** 整份演示文稿的结构化输入。 */
export interface PptxSpec {
  title?: string
  subtitle?: string
  author?: string
  /** 缺省 16:9；4:3 显式给。 */
  layout?: '16x9' | '4x3'
  slides?: PptxSlideSpec[]
}

/** 生成结果。 */
export interface PptxBuildResult {
  bytes: number
  slides: number
}

/** 版式配色：封面深底，内容页浅底，一个蓝色强调。 */
const COVER_BG = '1F2937'
const CONTENT_BG = 'FFFFFF'
const TITLE_COLOR = '1F2937'
const BODY_COLOR = '374151'
const ACCENT = '2563EB'

/** 文本框参数（只列本文件用到的字段）。 */
interface TextOptions {
  x: number
  y: number
  w: number
  h: number
  fontSize: number
  bold?: boolean
  color?: string
  align?: 'left' | 'center' | 'right'
  valign?: 'top' | 'middle' | 'bottom'
  lineSpacingMultiple?: number
}

/** 形状参数。 */
interface ShapeOptions {
  x: number
  y: number
  w: number
  h: number
  fill?: { color: string }
  line?: { color: string }
}

/** 表格参数。 */
interface TableOptions {
  x: number
  y: number
  w: number
  border?: { type: string; color: string; pt: number }
}

/** 一页（`addSlide()` 的返回）。 */
interface SlideHandle {
  background: { color: string }
  addText(text: string | { text: string; options?: Record<string, unknown> }[], options?: TextOptions): unknown
  addShape(kind: unknown, options: ShapeOptions): unknown
  addTable(rows: unknown[][], options: TableOptions): unknown
  addNotes(notes: string): unknown
}

/** 演示文稿实例（`new PptxGenJS()` 的返回）。 */
interface PresentationHandle {
  layout: string
  author: string
  title: string
  readonly ShapeType: { rect: unknown }
  addSlide(): SlideHandle
  write(props: { outputType: 'nodebuffer' }): Promise<unknown>
}

/** pptxgenjs 的默认导出是构造器：缓存它，避免每次生成都重新加载模块。 */
type PptxGenJSClass = new () => PresentationHandle

let cached: PptxGenJSClass | null = null

/** 拿一次 pptxgenjs 的构造器并缓存（边界上转一次型，理由见文件头）。 */
async function pptxClass(): Promise<PptxGenJSClass> {
  if (cached === null) cached = (await import('pptxgenjs')).default as unknown as PptxGenJSClass
  return cached
}

/** 把一份结构化演示文稿写成 .pptx 字节。 */
export async function buildPptx(spec: PptxSpec): Promise<{ buffer: Buffer; stats: PptxBuildResult }> {
  const PptxGenJS = await pptxClass()
  const pptx = new PptxGenJS()
  pptx.layout = spec.layout === '4x3' ? 'LAYOUT_4x3' : 'LAYOUT_16x9'
  pptx.author = spec.author ?? 'Pneuma'
  pptx.title = spec.title ?? ''

  const total = 10
  let slideCount = 0

  if (spec.title !== undefined && spec.title !== '') {
    const cover = pptx.addSlide()
    cover.background = { color: COVER_BG }
    cover.addText(spec.title, {
      x: 0.7,
      y: 1.9,
      w: total - 1.4,
      h: 1.1,
      fontSize: 32,
      bold: true,
      color: 'FFFFFF',
      align: 'left',
    })
    if (spec.subtitle !== undefined && spec.subtitle !== '') {
      cover.addText(spec.subtitle, { x: 0.7, y: 3.05, w: total - 1.4, h: 0.7, fontSize: 16, color: 'D1D5DB' })
    }
    if (spec.author !== undefined && spec.author !== '') {
      cover.addText(spec.author, { x: 0.7, y: 4.5, w: total - 1.4, h: 0.4, fontSize: 12, color: '9CA3AF' })
    }
    slideCount += 1
  }

  for (const slideSpec of spec.slides ?? []) {
    const slide = pptx.addSlide()
    slide.background = { color: CONTENT_BG }
    let cursor = 0.45
    if (slideSpec.title !== undefined && slideSpec.title !== '') {
      slide.addText(slideSpec.title, {
        x: 0.6,
        y: 0.35,
        w: total - 1.2,
        h: 0.7,
        fontSize: 24,
        bold: true,
        color: TITLE_COLOR,
      })
      slide.addShape(pptx.ShapeType.rect, { x: 0.62, y: 1.06, w: 0.9, h: 0.05, fill: { color: ACCENT }, line: { color: ACCENT } })
      cursor = 1.35
    }
    if (slideSpec.paragraphs !== undefined && slideSpec.paragraphs.length > 0) {
      slide.addText(
        slideSpec.paragraphs.map((text) => ({ text, options: { breakLine: true } })),
        { x: 0.7, y: cursor, w: total - 1.4, h: 0.9, fontSize: 14, color: BODY_COLOR, valign: 'top' },
      )
      cursor += 1.0
    }
    if (slideSpec.bullets !== undefined && slideSpec.bullets.length > 0) {
      slide.addText(
        slideSpec.bullets.map((text) => ({ text, options: { bullet: true, breakLine: true } })),
        { x: 0.7, y: cursor, w: total - 1.4, h: 3.0, fontSize: 16, color: BODY_COLOR, valign: 'top', lineSpacingMultiple: 1.2 },
      )
      cursor += 3.05
    }
    if (slideSpec.table !== undefined) {
      const rows = [
        slideSpec.table.headers.map((text) => ({
          text,
          options: { bold: true, color: 'FFFFFF', fill: { color: ACCENT }, fontSize: 12 },
        })),
        ...slideSpec.table.rows.map((row) =>
          row.map((text) => ({ text, options: { fontSize: 11, color: BODY_COLOR, fill: { color: 'F9FAFB' } } })),
        ),
      ]
      slide.addTable(rows, { x: 0.7, y: Math.min(cursor, 4.2), w: total - 1.4, border: { type: 'solid', color: 'E5E7EB', pt: 1 } })
    }
    if (slideSpec.notes !== undefined && slideSpec.notes !== '') slide.addNotes(slideSpec.notes)
    slideCount += 1
  }

  // 一页都没有时补一张空白页：pptxgenjs 没有页码也可以写出文件，但空文件对用户没有意义。
  if (slideCount === 0) {
    const blank = pptx.addSlide()
    blank.background = { color: CONTENT_BG }
    blank.addText('（空演示文稿）', { x: 0.6, y: 2.4, w: total - 1.2, h: 0.6, fontSize: 18, color: BODY_COLOR, align: 'center' })
    slideCount = 1
  }

  const output = await pptx.write({ outputType: 'nodebuffer' })
  const buffer = Buffer.isBuffer(output) ? output : Buffer.from(output as ArrayBuffer)
  return { buffer, stats: { bytes: buffer.byteLength, slides: slideCount } }
}
