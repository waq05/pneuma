/**
 * 改已有的 Excel：`exceljs` 读进来、按操作改、再写回同一路径。
 *
 * 为什么能保真：exceljs 是「整本工作簿解析成模型再序列化」的库，读写的样式、合并单元格、
 * 公式、列宽都能带过去（对比 SheetJS 社区版只能读样式、写不了）。代价是它只支持 .xlsx /
 * .xlsm，老 .xls 不支持。
 *
 * 操作是白名单，不是「随便写脚本」：改单元格、加行、加/删工作表、改列宽。要更复杂的
 * 公式重算、图表，交给用户在 Excel / WPS 里做——那需要 LibreOffice 的计算引擎，不在本包。
 *
 * @module @pneuma/office/edit-xlsx
 */

/** 一次编辑里的单个操作。 */
export type XlsxEditOp =
  | { op: 'set'; sheet?: string; cell: string; value: string | number | boolean | null }
  | { op: 'addRow'; sheet?: string; values: (string | number | boolean | null)[] }
  | { op: 'addSheet'; name: string; columns?: string[] }
  | { op: 'removeSheet'; name: string }
  | { op: 'setWidth'; sheet?: string; column: string; width: number }

/** 编辑结果。 */
export interface XlsxEditResult {
  changed: number
  sheets: string[]
}

/** exceljs 模块类型（CJS，动态 import 后取 default）。 */
type ExcelJsModule = typeof import('exceljs')
type ExcelJsNamespace = ExcelJsModule & { default?: ExcelJsModule }
/** 工作簿与工作表的类型都从模块导出的类推，避免引用 d.ts 里没有直接导出的 `Worksheet`。 */
type WorkbookHandle = InstanceType<ExcelJsModule['Workbook']>
type WorksheetHandle = NonNullable<ReturnType<WorkbookHandle['getWorksheet']>>

let cached: ExcelJsNamespace | null = null

/** 拿一次 exceljs 并缓存。 */
async function exceljsModule(): Promise<ExcelJsModule> {
  if (cached === null) cached = (await import('exceljs')) as ExcelJsNamespace
  return cached.default ?? cached
}

/** 按名字取表；名字缺省时取第一张。 */
function sheetOf(workbook: WorkbookHandle, name: string | undefined): WorksheetHandle {
  if (name === undefined || name === '') {
    const first = workbook.worksheets[0]
    if (first === undefined) throw new Error('这个工作簿里一张工作表都没有，先用 office_create_xlsx 建一份')
    return first
  }
  const found = workbook.getWorksheet(name)
  if (found === undefined) {
    throw new Error(`没有名为「${name}」的工作表；现有：${workbook.worksheets.map((sheet) => sheet.name).join(' / ')}`)
  }
  return found
}

/** 把一串操作应用到工作簿并写回文件。 */
export async function editXlsx(path: string, ops: XlsxEditOp[]): Promise<XlsxEditResult> {
  const Excel = await exceljsModule()
  const workbook = new Excel.Workbook()
  await workbook.xlsx.readFile(path)
  let changed = 0

  for (const op of ops) {
    if (op.op === 'set') {
      sheetOf(workbook, op.sheet).getCell(op.cell).value = op.value
      changed += 1
    } else if (op.op === 'addRow') {
      sheetOf(workbook, op.sheet).addRow(op.values)
      changed += 1
    } else if (op.op === 'addSheet') {
      const sheet = workbook.addWorksheet(op.name)
      if (op.columns !== undefined && op.columns.length > 0) {
        sheet.columns = op.columns.map((header) => ({ header, key: header, width: Math.min(Math.max(header.length + 6, 12), 60) }))
        sheet.getRow(1).font = { bold: true }
      }
      changed += 1
    } else if (op.op === 'removeSheet') {
      const sheet = workbook.getWorksheet(op.name)
      if (sheet === undefined) throw new Error(`没有名为「${op.name}」的工作表`)
      workbook.removeWorksheet(sheet.id)
      changed += 1
    } else {
      // setWidth：列号（A / B / AA）或列名都能接受，exceljs 的 column.key 就是表头文字。
      const sheet = sheetOf(workbook, op.sheet)
      const column = /^[A-Za-z]{1,3}$/.test(op.column)
        ? sheet.getColumn(op.column.toUpperCase())
        : sheet.getColumn(op.column)
      column.width = op.width
      changed += 1
    }
  }

  await workbook.xlsx.writeFile(path)
  return { changed, sheets: workbook.worksheets.map((sheet) => sheet.name) }
}
