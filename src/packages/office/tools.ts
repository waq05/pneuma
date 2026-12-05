/**
 * 三个生成工具：`office_create_docx` / `office_create_xlsx` / `office_create_pptx`。
 *
 * ## 为什么是结构化输入
 *
 * 模型给内容（标题、段落、表格、sheet、slide），宿主用库拼文件：输出稳定、可复现，
 * 模型不需要背 docx-js / exceljs / pptxgenjs 的 API。要更强排版自由度的场合另开脚本口，
 * 那是后续的事；这里先把「一句话生成一份能用的文档」做稳。
 *
 * ## 落盘规矩
 *
 * - 只做 numa 的硬禁（凭据目录、受保护路径），沙箱档位与审批**不在这里判**——那是守卫链
 *   与审批卡的职责，按调用方会话判。
 * - 目标已存在时默认**拒绝**，要覆盖必须显式给 `overwrite: true`：生成工具最怕的就是
 *   模型把用户改过的文件一把盖掉。
 *
 * @module @pneuma/office/tools
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { formatBytes } from '@pneuma/runtime/core/bytes.js'
import { writeHardBlockReason } from '@pneuma/runtime/core/path-policy.js'
import { sandboxPermissionProperties } from '@pneuma/runtime/core/tools/sandbox-args.js'
import type { ToolContext, ToolEntry } from '@pneuma/runtime/core/tools.js'
import { buildDocx, type DocxSectionSpec, type DocxTableSpec } from './build-docx.js'
import { buildPptx, type PptxSlideSpec } from './build-pptx.js'
import { buildXlsx, type XlsxColumnSpec, type XlsxSheetSpec } from './build-xlsx.js'
import { editDocx, editPptx, type TextReplacement } from './edit-ooxml.js'
import { editXlsx, type XlsxEditOp } from './edit-xlsx.js'

/** 生成前的目标检查结果。 */
interface Target {
  path: string
}

/** 读 `path` 并做硬禁与「不覆盖」检查，返回绝对路径。 */
function targetOf(cwd: string, args: Record<string, unknown>): Target {
  const raw = args['path']
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('path 必填：给出要生成的文件路径（绝对路径，或相对当前目录的路径）')
  }
  const file = resolve(cwd, raw.trim())
  const hard = writeHardBlockReason(file)
  if (hard !== null) throw new Error(hard)
  if (existsSync(file) && args['overwrite'] !== true) {
    throw new Error(
      `${file} 已经存在。确实要覆盖同一路径就在这次调用里加 overwrite: true；不确定的话换一个文件名，别把用户改过的内容盖掉。`,
    )
  }
  return { path: file }
}

/** 把字节落盘（父目录不存在就建）。 */
function writeOut(file: string, buffer: Buffer): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, buffer)
}

/** 单元格：只收字符串 / 数字 / 布尔 / null，别的一律报清楚。 */
function cell(value: unknown, where: string): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  throw new Error(`${where} 只能是字符串 / 数字 / 布尔 / null，收到的是 ${typeof value}`)
}

/** 字符串数组参数：不是数组就报清楚，元素不是字符串就转成字符串（数字编号很常见）。 */
function stringList(raw: unknown, where: string): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new Error(`${where} 必须是字符串数组`)
  return raw.map((item, index) => {
    if (typeof item === 'string') return item
    if (typeof item === 'number' || typeof item === 'boolean') return String(item)
    throw new Error(`${where}[${String(index)}] 必须是字符串`)
  })
}

/** 表格参数：表头 + 行。 */
function tableOf(raw: unknown, where: string): DocxTableSpec | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${where} 必须是对象：{ headers, rows }`)
  const record = raw as Record<string, unknown>
  const headers = stringList(record['headers'], `${where}.headers`) ?? []
  const rawRows = record['rows']
  if (rawRows !== undefined && !Array.isArray(rawRows)) throw new Error(`${where}.rows 必须是二维数组`)
  const rows = (rawRows ?? []).map((row, rowIndex) => {
    if (!Array.isArray(row)) throw new Error(`${where}.rows[${String(rowIndex)}] 必须是数组`)
    return row.map((value, columnIndex) => {
      const text = cell(value, `${where}.rows[${String(rowIndex)}][${String(columnIndex)}]`)
      return text === null ? '' : String(text)
    })
  })
  return { headers, rows }
}

/** 节参数：封面之后每一节。 */
function sectionsOf(raw: unknown): DocxSectionSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('sections 必须是数组')
  return raw.map((item, index) => {
    const where = `sections[${String(index)}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${where} 必须是对象`)
    const record = item as Record<string, unknown>
    const levelRaw = record['level']
    const level = levelRaw === undefined ? undefined : Number(levelRaw)
    if (level !== undefined && (!Number.isInteger(level) || level < 1 || level > 3)) {
      throw new Error(`${where}.level 只能是 1 / 2 / 3`)
    }
    const heading = record['heading']
    if (heading !== undefined && typeof heading !== 'string') throw new Error(`${where}.heading 必须是字符串`)
    return {
      heading: typeof heading === 'string' ? heading : undefined,
      level: level as 1 | 2 | 3 | undefined,
      paragraphs: stringList(record['paragraphs'], `${where}.paragraphs`),
      bullets: stringList(record['bullets'], `${where}.bullets`),
      table: tableOf(record['table'], `${where}.table`),
      pageBreakBefore: record['pageBreakBefore'] === true,
    }
  })
}

/** 工作表参数。 */
function sheetsOf(raw: unknown): XlsxSheetSpec[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('sheets 必须是非空数组：每个元素是一个工作表')
  return raw.map((item, index) => {
    const where = `sheets[${String(index)}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${where} 必须是对象`)
    const record = item as Record<string, unknown>
    const name = record['name']
    if (name !== undefined && typeof name !== 'string') throw new Error(`${where}.name 必须是字符串`)
    const rawColumns = record['columns']
    let columns: XlsxColumnSpec[] | undefined
    if (rawColumns !== undefined) {
      if (!Array.isArray(rawColumns)) throw new Error(`${where}.columns 必须是数组`)
      columns = rawColumns.map((column, columnIndex) => {
        if (typeof column === 'string') return { header: column }
        if (typeof column !== 'object' || column === null || Array.isArray(column)) {
          throw new Error(`${where}.columns[${String(columnIndex)}] 必须是字符串或 { header, width }`)
        }
        const cellRecord = column as Record<string, unknown>
        const header = cellRecord['header']
        if (typeof header !== 'string') throw new Error(`${where}.columns[${String(columnIndex)}].header 必须是字符串`)
        const width = cellRecord['width']
        if (width !== undefined && typeof width !== 'number') throw new Error(`${where}.columns[${String(columnIndex)}].width 必须是数字`)
        return { header, width: width as number | undefined }
      })
    }
    const rawRows = record['rows']
    if (rawRows !== undefined && !Array.isArray(rawRows)) throw new Error(`${where}.rows 必须是二维数组`)
    const rows = (rawRows ?? []).map((row, rowIndex) => {
      if (!Array.isArray(row)) throw new Error(`${where}.rows[${String(rowIndex)}] 必须是数组`)
      return row.map((value, columnIndex) => cell(value, `${where}.rows[${String(rowIndex)}][${String(columnIndex)}]`))
    })
    return { name, columns, rows, freezeHeader: record['freezeHeader'] === true }
  })
}

/** 幻灯片参数。 */
function slidesOf(raw: unknown): PptxSlideSpec[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('slides 必须是数组')
  return raw.map((item, index) => {
    const where = `slides[${String(index)}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${where} 必须是对象`)
    const record = item as Record<string, unknown>
    const title = record['title']
    const subtitle = record['subtitle']
    const notes = record['notes']
    if (title !== undefined && typeof title !== 'string') throw new Error(`${where}.title 必须是字符串`)
    if (subtitle !== undefined && typeof subtitle !== 'string') throw new Error(`${where}.subtitle 必须是字符串`)
    if (notes !== undefined && typeof notes !== 'string') throw new Error(`${where}.notes 必须是字符串`)
    const table = tableOf(record['table'], `${where}.table`)
    return {
      title: typeof title === 'string' ? title : undefined,
      subtitle: typeof subtitle === 'string' ? subtitle : undefined,
      bullets: stringList(record['bullets'], `${where}.bullets`),
      paragraphs: stringList(record['paragraphs'], `${where}.paragraphs`),
      notes: typeof notes === 'string' ? notes : undefined,
      table: table === undefined ? undefined : { headers: table.headers, rows: table.rows },
    }
  })
}

/** 把目标文件的大小读回来（写盘之后立刻取，回执里的数字才是真的）。 */
function sizeOf(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/** Word 生成工具。 */
export function createDocxTool(): ToolEntry {
  return {
    name: 'office_create_docx',
    description:
      '生成一份 Word（.docx）文档：可给标题 / 副标题 / 作者，再给若干节（每节可有标题、段落、项目符号、表格）。' +
      '适合报告、方案、会议纪要这类「结构化长文」。' +
      '目标文件已存在时默认拒绝写入，确实要覆盖请显式给 overwrite: true。' +
      '生成后可以用文件预览页签当场检查效果。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要生成的 .docx 路径（绝对路径，或相对当前目录）' },
        title: { type: 'string', description: '文档标题（放在封面/首行）' },
        subtitle: { type: 'string', description: '副标题，可选' },
        author: { type: 'string', description: '作者，可选（写进文档属性）' },
        sections: {
          type: 'array',
          description: '文档正文的各节，按顺序排',
          items: {
            type: 'object',
            properties: {
              heading: { type: 'string', description: '这一节的标题' },
              level: { type: 'integer', enum: [1, 2, 3], description: '标题级别，缺省 1' },
              paragraphs: { type: 'array', items: { type: 'string' }, description: '普通段落' },
              bullets: { type: 'array', items: { type: 'string' }, description: '项目符号列表' },
              table: {
                type: 'object',
                properties: {
                  headers: { type: 'array', items: { type: 'string' }, description: '表头' },
                  rows: { type: 'array', items: { type: 'array', items: {} }, description: '数据行（每行按列对位）' },
                },
              },
              pageBreakBefore: { type: 'boolean', description: '这一节从新的一页开始' },
            },
          },
        },
        overwrite: { type: 'boolean', description: '目标已存在时是否覆盖；缺省 false（拒绝写入）' },
        ...sandboxPermissionProperties,
      },
      required: ['path'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext) {
      const target = targetOf(ctx.cwd, args)
      const { buffer, stats } = await buildDocx({
        title: args['title'] as string | undefined,
        subtitle: args['subtitle'] as string | undefined,
        author: args['author'] as string | undefined,
        sections: sectionsOf(args['sections']),
      })
      writeOut(target.path, buffer)
      return `已生成 Word：${target.path}（${formatBytes(sizeOf(target.path))}，${String(stats.paragraphs)} 段、${String(stats.tables)} 张表）`
    },
  }
}

/** Excel 生成工具。 */
export function createXlsxTool(): ToolEntry {
  return {
    name: 'office_create_xlsx',
    description:
      '生成一份 Excel（.xlsx）工作簿：可给多个工作表，每个表可有列定义（表头 + 列宽）与数据行，可冻结表头。' +
      '适合报表、清单、对比表。目标文件已存在时默认拒绝写入，确实要覆盖请显式给 overwrite: true。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要生成的 .xlsx 路径（绝对路径，或相对当前目录）' },
        author: { type: 'string', description: '作者，可选（写进文档属性）' },
        sheets: {
          type: 'array',
          description: '工作表清单（至少一个）',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '工作表名' },
              columns: {
                type: 'array',
                description: '列定义：字符串或 { header, width }',
                items: {},
              },
              rows: {
                type: 'array',
                description: '数据行（每行按列序对位，可放字符串 / 数字 / 布尔 / null）',
                items: { type: 'array', items: {} },
              },
              freezeHeader: { type: 'boolean', description: '冻结首行表头' },
            },
          },
        },
        overwrite: { type: 'boolean', description: '目标已存在时是否覆盖；缺省 false（拒绝写入）' },
        ...sandboxPermissionProperties,
      },
      required: ['path', 'sheets'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext) {
      const target = targetOf(ctx.cwd, args)
      const { buffer, stats } = await buildXlsx({
        author: args['author'] as string | undefined,
        sheets: sheetsOf(args['sheets']),
      })
      writeOut(target.path, buffer)
      return `已生成 Excel：${target.path}（${formatBytes(sizeOf(target.path))}，${String(stats.sheets)} 个工作表、${String(stats.rows)} 行数据）`
    },
  }
}

/** PowerPoint 生成工具。 */
export function createPptxTool(): ToolEntry {
  return {
    name: 'office_create_pptx',
    description:
      '生成一份 PowerPoint（.pptx）：可给标题（自动生成封面）、副标题、作者，再给若干页（标题、要点、段落、表格、演讲者备注）。' +
      '适合汇报、路演、培训材料。目标文件已存在时默认拒绝写入，确实要覆盖请显式给 overwrite: true。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要生成的 .pptx 路径（绝对路径，或相对当前目录）' },
        title: { type: 'string', description: '演示文稿标题（有它就生成封面页）' },
        subtitle: { type: 'string', description: '封面副标题，可选' },
        author: { type: 'string', description: '作者，可选（写进文档属性）' },
        layout: { type: 'string', enum: ['16x9', '4x3'], description: '版式，缺省 16:9' },
        slides: {
          type: 'array',
          description: '内容页清单（封面之后按顺序排）',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '本页标题' },
              subtitle: { type: 'string', description: '本页副标题' },
              bullets: { type: 'array', items: { type: 'string' }, description: '要点列表' },
              paragraphs: { type: 'array', items: { type: 'string' }, description: '普通段落' },
              notes: { type: 'string', description: '演讲者备注' },
              table: {
                type: 'object',
                properties: {
                  headers: { type: 'array', items: { type: 'string' } },
                  rows: { type: 'array', items: { type: 'array', items: {} } },
                },
              },
            },
          },
        },
        overwrite: { type: 'boolean', description: '目标已存在时是否覆盖；缺省 false（拒绝写入）' },
        ...sandboxPermissionProperties,
      },
      required: ['path'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext) {
      const target = targetOf(ctx.cwd, args)
      const layout = args['layout'] === '4x3' ? '4x3' : '16x9'
      const { buffer, stats } = await buildPptx({
        title: args['title'] as string | undefined,
        subtitle: args['subtitle'] as string | undefined,
        author: args['author'] as string | undefined,
        layout,
        slides: slidesOf(args['slides']),
      })
      writeOut(target.path, buffer)
      return `已生成 PPT：${target.path}（${formatBytes(sizeOf(target.path))}，${String(stats.slides)} 页）`
    },
  }
}

/** 编辑工具的目标：必须是已存在的文件（不存在时指回生成工具）。 */
function existingTarget(cwd: string, args: Record<string, unknown>, createTool: string): string {
  const raw = args['path']
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('path 必填：给出要修改的文件路径（绝对路径，或相对当前目录）')
  }
  const file = resolve(cwd, raw.trim())
  const hard = writeHardBlockReason(file)
  if (hard !== null) throw new Error(hard)
  if (!existsSync(file)) throw new Error(`${file} 不存在。要新建请用 ${createTool}；这个工具只改已有文件。`)
  return file
}

/** `replacements: [{ find, replace }]` 参数。 */
function replacementsOf(raw: unknown): TextReplacement[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('replacements 必须是数组：[{ find, replace }]')
  return raw.map((item, index) => {
    const where = `replacements[${String(index)}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${where} 必须是 { find, replace }`)
    const record = item as Record<string, unknown>
    const find = record['find']
    const replace = record['replace']
    if (typeof find !== 'string' || find === '') throw new Error(`${where}.find 必须是非空字符串`)
    if (typeof replace !== 'string') throw new Error(`${where}.replace 必须是字符串`)
    return { find, replace }
  })
}

/** xlsx 的 `operations` 参数。 */
function xlsxOpsOf(raw: unknown): XlsxEditOp[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('operations 必须是非空数组')
  return raw.map((item, index) => {
    const where = `operations[${String(index)}]`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error(`${where} 必须是对象`)
    const record = item as Record<string, unknown>
    const op = record['op']
    const sheet = record['sheet']
    if (sheet !== undefined && typeof sheet !== 'string') throw new Error(`${where}.sheet 必须是字符串`)
    if (op === 'set') {
      const address = record['cell']
      if (typeof address !== 'string' || address === '') throw new Error(`${where}.cell 必须是 A1 这样的单元格地址`)
      return { op: 'set', sheet: sheet as string | undefined, cell: address, value: cell(record['value'], `${where}.value`) }
    }
    if (op === 'addRow') {
      const values = record['values']
      if (!Array.isArray(values)) throw new Error(`${where}.values 必须是数组`)
      return {
        op: 'addRow',
        sheet: sheet as string | undefined,
        values: values.map((value, columnIndex) => cell(value, `${where}.values[${String(columnIndex)}]`)),
      }
    }
    if (op === 'addSheet') {
      const name = record['name']
      if (typeof name !== 'string' || name === '') throw new Error(`${where}.name 必须是非空字符串`)
      return { op: 'addSheet', name, columns: stringList(record['columns'], `${where}.columns`) }
    }
    if (op === 'removeSheet') {
      const name = record['name']
      if (typeof name !== 'string' || name === '') throw new Error(`${where}.name 必须是非空字符串`)
      return { op: 'removeSheet', name }
    }
    if (op === 'setWidth') {
      const column = record['column']
      const width = record['width']
      if (typeof column !== 'string' || column === '') throw new Error(`${where}.column 必须是列号（A）或表头文字`)
      if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) throw new Error(`${where}.width 必须是正数`)
      return { op: 'setWidth', sheet: sheet as string | undefined, column, width }
    }
    throw new Error(`${where}.op 只能是 set / addRow / addSheet / removeSheet / setWidth，收到的是 ${String(op)}`)
  })
}

/** Excel 编辑工具。 */
export function createXlsxEditTool(): ToolEntry {
  return {
    name: 'office_edit_xlsx',
    description:
      '修改已有的 Excel（.xlsx）：按操作清单改单元格、加一行、加/删工作表、改列宽，其余内容原样保留（样式、合并、公式都带过去）。' +
      '只支持 .xlsx / .xlsm；不重算公式（要重算请用 Excel / WPS 打开保存一次）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要修改的 .xlsx 路径（绝对或相对当前目录），文件必须已存在' },
        operations: {
          type: 'array',
          description: '操作清单，按顺序执行',
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: ['set', 'addRow', 'addSheet', 'removeSheet', 'setWidth'],
                description: '操作类型',
              },
              sheet: { type: 'string', description: '工作表名；缺省用第一张' },
              cell: { type: 'string', description: 'op=set 时的单元格地址，例如 B2' },
              value: { description: 'op=set 时写入的值（字符串 / 数字 / 布尔 / null）' },
              values: { type: 'array', items: {}, description: 'op=addRow 时这一行的值' },
              name: { type: 'string', description: 'op=addSheet / removeSheet 时的工作表名' },
              columns: { type: 'array', items: { type: 'string' }, description: 'op=addSheet 时的表头' },
              column: { type: 'string', description: 'op=setWidth 时的列号（A）或表头文字' },
              width: { type: 'number', description: 'op=setWidth 时的列宽（字符数）' },
            },
            required: ['op'],
          },
        },
        ...sandboxPermissionProperties,
      },
      required: ['path', 'operations'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext) {
      const path = existingTarget(ctx.cwd, args, 'office_create_xlsx')
      const result = await editXlsx(path, xlsxOpsOf(args['operations']))
      return `已更新 Excel：${path}（执行 ${String(result.changed)} 个操作；现在的工作表：${result.sheets.join(' / ')}）`
    },
  }
}

/** Word 编辑工具。 */
export function createDocxEditTool(): ToolEntry {
  return {
    name: 'office_edit_docx',
    description:
      '修改已有的 Word（.docx）：做文本替换（换称呼、改数字）或在正文末尾追加段落。' +
      '替换只命中落在同一个文本段里的整段文字——Word 常把一句话拆成多段，命中不到时回执会说明；' +
      '页眉页脚、批注、表格结构不在本次范围。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要修改的 .docx 路径，文件必须已存在' },
        replacements: {
          type: 'array',
          description: '文本替换清单：{ find, replace }',
          items: {
            type: 'object',
            properties: {
              find: { type: 'string', description: '要找到的原文（纯文本，不用转义）' },
              replace: { type: 'string', description: '替换成什么（空字符串 = 删除）' },
            },
            required: ['find', 'replace'],
          },
        },
        appendParagraphs: { type: 'array', items: { type: 'string' }, description: '追加到正文末尾的段落' },
        appendHeadingLevel: { type: 'integer', enum: [1, 2, 3], description: '追加段落用哪个标题级别；缺省正文' },
        ...sandboxPermissionProperties,
      },
      required: ['path'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext) {
      const path = existingTarget(ctx.cwd, args, 'office_create_docx')
      const replacements = replacementsOf(args['replacements'])
      const appendParagraphs = stringList(args['appendParagraphs'], 'appendParagraphs')
      const levelRaw = args['appendHeadingLevel']
      const level = levelRaw === undefined ? undefined : Number(levelRaw)
      if (level !== undefined && (!Number.isInteger(level) || level < 1 || level > 3)) {
        throw new Error('appendHeadingLevel 只能是 1 / 2 / 3')
      }
      if (replacements.length === 0 && (appendParagraphs ?? []).length === 0) {
        throw new Error('什么都没给：replacements 与 appendParagraphs 至少给一样')
      }
      const result = await editDocx(path, { replacements, appendParagraphs, appendHeadingLevel: level as 1 | 2 | 3 | undefined })
      const parts = [`替换 ${String(result.replaced)} 处`]
      if (result.appended > 0) parts.push(`追加 ${String(result.appended)} 段`)
      return `已更新 Word：${path}（${parts.join('，')}）${result.note}`
    },
  }
}

/** PowerPoint 编辑工具。 */
export function createPptxEditTool(): ToolEntry {
  return {
    name: 'office_edit_pptx',
    description:
      '修改已有的 PowerPoint（.pptx）：跨所有幻灯片做文本替换（改标题、改数字）。' +
      '只动文字，不动形状位置、动画、演讲者备注；替换命中不到时回执会说明（文字可能被拆成多段）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要修改的 .pptx 路径，文件必须已存在' },
        replacements: {
          type: 'array',
          description: '文本替换清单：{ find, replace }',
          items: {
            type: 'object',
            properties: {
              find: { type: 'string', description: '要找到的原文' },
              replace: { type: 'string', description: '替换成什么（空字符串 = 删除）' },
            },
            required: ['find', 'replace'],
          },
        },
        ...sandboxPermissionProperties,
      },
      required: ['path', 'replacements'],
    },
    risk: 'write',
    async run(args, ctx: ToolContext) {
      const path = existingTarget(ctx.cwd, args, 'office_create_pptx')
      const replacements = replacementsOf(args['replacements'])
      if (replacements.length === 0) throw new Error('replacements 不能是空数组')
      const result = await editPptx(path, replacements)
      return `已更新 PPT：${path}（替换 ${String(result.replaced)} 处）${result.note}`
    },
  }
}

/** 六个工具一起交出去（注册顺序就是模型看到的顺序）。 */
export function createOfficeTools(): ToolEntry[] {
  return [
    createDocxTool(),
    createXlsxTool(),
    createPptxTool(),
    createDocxEditTool(),
    createXlsxEditTool(),
    createPptxEditTool(),
  ]
}
