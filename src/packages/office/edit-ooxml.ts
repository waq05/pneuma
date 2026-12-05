/**
 * 改已有的 Word / PowerPoint：直接在 OOXML 包里做「文本替换」和「Word 追加段落」。
 *
 * 为什么是这个范围：Node 生态里没有成熟的 docx/pptx **读写**库（docx 只写、docx-preview
 * 只渲染、pptxgenjs 只写），要保真地改就得动包里的 XML。文本级改动（换称呼、改数字、
 * 更新标题）是最常见也最安全的一档；版式、表格结构、图片替换不在本次范围。
 *
 * ## 已知边界（写进工具说明，不假装没有）
 *
 * - Word 把一句话拆成多个 `<w:t>` 运行时（改过一次格式就会拆），替换只命中**落在同一个
 *   run 里**的整段文字。命中不到时回执给出 0，并提示换更短的片段或改用别的办法。
 * - PowerPoint 同理：只改 `<a:t>` 里的文字，不改形状位置、动画、备注。
 * - 不处理页眉页脚、脚注、批注里的文字（这些在别的 XML 部件里）。
 *
 * @module @pneuma/office/edit-ooxml
 */
import { readFileSync, writeFileSync } from 'node:fs'
import JSZip from 'jszip'

/** 一次替换：找到 find 的纯文本，换成 replace。 */
export interface TextReplacement {
  find: string
  replace: string
}

/** Word 的编辑输入。 */
export interface DocxEditSpec {
  replacements?: TextReplacement[]
  /** 追加到正文末尾的段落（空数组 = 不追加）。 */
  appendParagraphs?: string[]
  /** 追加段落用一个内置标题样式（Heading1/2/3），缺省用正文。 */
  appendHeadingLevel?: 1 | 2 | 3
}

/** 编辑结果。 */
export interface OoxmlEditResult {
  replaced: number
  appended: number
  /** 一点都没改到时给一句人话提示（换更短的片段等）。 */
  note: string
}

/** 把纯文本转成 XML 文本节点内容。 */
function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 在 XML 的某个文本标签里做替换，返回新 XML 与命中次数。 */
function replaceInTextNodes(xml: string, tag: string, find: string, replace: string): { xml: string; hits: number } {
  const pattern = new RegExp(`(<${tag}(?:\\s[^>]*)?>)([\\s\\S]*?)(</${tag}>)`, 'g')
  let hits = 0
  const next = xml.replace(pattern, (_whole, open: string, text: string, close: string) => {
    if (!text.includes(find)) return `${open}${text}${close}`
    hits += text.split(find).length - 1
    return `${open}${text.split(find).join(replace)}${close}`
  })
  return { xml: next, hits }
}

/** 一段 Word 段落的 XML（正文或指定标题样式）。 */
function paragraphXml(text: string, headingLevel?: 1 | 2 | 3): string {
  const style = headingLevel === undefined ? '' : `<w:pPr><w:pStyle w:val="Heading${String(headingLevel)}"/></w:pPr>`
  return `<w:p>${style}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`
}

/** 读 OOXML 包里的一个部件为文本。 */
async function readPart(zip: JSZip, name: string): Promise<string> {
  const entry = zip.file(name)
  if (entry === null) throw new Error(`这个文件里没有 ${name}，可能不是有效的 Office 文档（或已加密）`)
  return entry.async('text')
}

/** 改 .docx：文本替换 + 末尾追加段落。 */
export async function editDocx(path: string, spec: DocxEditSpec): Promise<OoxmlEditResult> {
  const zip = await JSZip.loadAsync(readFileSync(path))
  let xml = await readPart(zip, 'word/document.xml')
  let replaced = 0

  for (const replacement of spec.replacements ?? []) {
    if (replacement.find === '') throw new Error('replacements 里的 find 不能是空字符串')
    const outcome = replaceInTextNodes(xml, 'w:t', escapeXml(replacement.find), escapeXml(replacement.replace))
    xml = outcome.xml
    replaced += outcome.hits
  }

  let appended = 0
  if (spec.appendParagraphs !== undefined && spec.appendParagraphs.length > 0) {
    const block = spec.appendParagraphs.map((text) => paragraphXml(text, spec.appendHeadingLevel)).join('')
    // sectPr 是正文末尾的节属性：段落必须插在它前面，否则会把节属性顶掉。
    const sectIndex = xml.lastIndexOf('<w:sectPr')
    if (sectIndex >= 0) {
      xml = `${xml.slice(0, sectIndex)}${block}${xml.slice(sectIndex)}`
    } else {
      const bodyEnd = xml.lastIndexOf('</w:body>')
      if (bodyEnd < 0) throw new Error('word/document.xml 里没有 <w:body>，无法追加段落')
      xml = `${xml.slice(0, bodyEnd)}${block}${xml.slice(bodyEnd)}`
    }
    appended = spec.appendParagraphs.length
  }

  if (replaced === 0 && appended === 0) {
    return { replaced, appended, note: '没有改到任何内容：find 可能需要更短的片段（Word 会把一句话拆成多个文本段），或者用 office_read_docx 先看清原文。' }
  }

  zip.file('word/document.xml', xml)
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  writeFileSync(path, buffer)
  return { replaced, appended, note: '' }
}

/** 改 .pptx：跨所有幻灯片做文本替换（只动 `<a:t>` 里的文字）。 */
export async function editPptx(path: string, replacements: TextReplacement[]): Promise<OoxmlEditResult> {
  const zip = await JSZip.loadAsync(readFileSync(path))
  const slideNames = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort()
  if (slideNames.length === 0) throw new Error('这个文件里没有找到幻灯片（ppt/slides/*.xml），可能不是有效的 .pptx')
  let replaced = 0

  for (const name of slideNames) {
    let xml = await readPart(zip, name)
    let changed = false
    for (const replacement of replacements) {
      if (replacement.find === '') throw new Error('replacements 里的 find 不能是空字符串')
      const outcome = replaceInTextNodes(xml, 'a:t', escapeXml(replacement.find), escapeXml(replacement.replace))
      if (outcome.hits > 0) {
        xml = outcome.xml
        replaced += outcome.hits
        changed = true
      }
    }
    if (changed) zip.file(name, xml)
  }

  if (replaced === 0) {
    return { replaced, appended: 0, note: '没有改到任何内容：PPT 的文字也可能被拆成多段，换更短的片段再试，或用预览页签确认原文。' }
  }
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  writeFileSync(path, buffer)
  return { replaced, appended: 0, note: '' }
}
