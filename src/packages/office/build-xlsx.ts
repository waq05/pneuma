/**
 * 用 `exceljs` 拼一份 Excel 工作簿：多个 sheet、表头加粗、列宽、冻结表头、数字与日期原样进单元格。
 *
 * 为什么选 exceljs 而不是已有的 SheetJS：SheetJS 社区版写不了单元格样式（加粗、填充、列宽
 * 里的字体与颜色），而「报表」这个场景样式就是一半价值。代价是这个库连带 archiver /
 * unzipper 一串依赖，所以它只在第一次真正生成时懒加载。
 *
 * @module @pneuma/office/build-xlsx
 */

/** 一列：表头文字与可选列宽（字符数）。 */
export interface XlsxColumnSpec {
  header: string
  width?: number
}

/** 一个工作表：列定义 + 数据行（行是数组，按列序对位）。 */
export interface XlsxSheetSpec {
  name?: string
  columns?: XlsxColumnSpec[]
  rows?: (string | number | boolean | null)[][]
  /** 冻结首行（表头不跟着滚）。 */
  freezeHeader?: boolean
}

/** 整份工作簿的结构化输入。 */
export interface XlsxSpec {
  author?: string
  sheets: XlsxSheetSpec[]
}

/** 生成结果。 */
export interface XlsxBuildResult {
  bytes: number
  sheets: number
  rows: number
}

/** exceljs 模块的类型：CJS 包，动态 import 后取 default 那层才是它导出的命名空间。 */
type ExcelJsModule = typeof import('exceljs')
type ExcelJsNamespace = ExcelJsModule & { default?: ExcelJsModule }

let cached: ExcelJsNamespace | null = null

/** 拿一次 exceljs 并缓存。 */
async function exceljsModule(): Promise<ExcelJsModule> {
  if (cached === null) cached = (await import('exceljs')) as ExcelJsNamespace
  return cached.default ?? cached
}

/** 把一份结构化工作簿写成 .xlsx 字节。 */
export async function buildXlsx(spec: XlsxSpec): Promise<{ buffer: Buffer; stats: XlsxBuildResult }> {
  const Excel = await exceljsModule()
  const workbook = new Excel.Workbook()
  workbook.creator = spec.author ?? 'Pneuma'
  workbook.created = new Date()
  let rowCount = 0

  spec.sheets.forEach((sheet, index) => {
    const worksheet = workbook.addWorksheet(sheet.name ?? `Sheet${String(index + 1)}`)
    if (sheet.columns !== undefined && sheet.columns.length > 0) {
      worksheet.columns = sheet.columns.map((column) => ({
        header: column.header,
        key: column.header,
        width: column.width ?? Math.min(Math.max(column.header.length + 6, 12), 60),
      }))
      const headerRow = worksheet.getRow(1)
      headerRow.font = { bold: true }
      headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F4F7' } }
      headerRow.alignment = { vertical: 'middle' }
      if (sheet.freezeHeader === true) worksheet.views = [{ state: 'frozen', ySplit: 1 }]
    }
    for (const row of sheet.rows ?? []) {
      worksheet.addRow(row)
      rowCount += 1
    }
  })

  const buffer = await workbook.xlsx.writeBuffer()
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer as ArrayBuffer)
  return { buffer: bytes, stats: { bytes: bytes.byteLength, sheets: spec.sheets.length, rows: rowCount } }
}
