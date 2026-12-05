/**
 * Office 文档生成（`@pneuma/office`，实验档默认关）：六个工具，在宿主进程里直接写
 * `.docx` / `.xlsx` / `.pptx`：三个生成、三个编辑。
 *
 * ## 为什么与 ops 分成两个包
 *
 * `ops` 是「读」——读 PDF / Word / CSV、批量读、改之前看差异，它靠外部 Rust worker
 * （dsh-ops）。本包是「写」——用纯 JS 库生成 Office 文件，不拉起任何外部进程，也不需要
 * 用户先装什么。两者的失败面、默认开关、依赖都完全不同，塞进一个开关会逼用户为了生成
 * 文档去装一个外部程序。
 *
 * ## 为什么默认关
 *
 * 它会往磁盘落文件，并带上三个 npm 库（docx / exceljs / pptxgenjs，解包后五十来 MB）。
 * 按 numa 的规矩，会写盘、会显著增重的那几档先放实验档；验收之后再决定是否默认开。
 *
 * ## 依赖是懒加载的
 *
 * 插件挂载只注册三个工具和一段提示词，不 import 那三个库；第一次真正生成时才加载，
 * 所以「开着但没生成过文档」的会话不付这份内存与启动成本。
 *
 * @module @pneuma/office
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { createOfficeTools } from './tools.js'

/** 提示词贡献：告诉模型有这些工具、以及生成/编辑的边界。 */
const PROMPT =
  '要生成 Word / Excel / PPT 文件时用 office_create_docx / office_create_xlsx / office_create_pptx：' +
  '给结构化内容（标题、段落、表格、工作表、幻灯片），宿主用库直接拼出文件，不需要写脚本、也不依赖 Python。' +
  '改已有文件用 office_edit_xlsx（改单元格、加行、加/删工作表、改列宽）、office_edit_docx（文本替换、末尾追加段落）、' +
  'office_edit_pptx（跨页文本替换）：这三个只做文本与行列级改动，不重排版式，也不重算公式。' +
  '生成工具的目标文件已存在时默认拒绝覆盖，要走覆盖得显式给 overwrite: true。' +
  '生成或改完之后可以打开右侧文件预览页签，用 .docx / .xlsx / .pptx 的预览当场检查效果。'

export const officePlugin: Plugin.Object = {
  name: 'office',
  inject: ['tools', 'prompt'],
  apply(ctx) {
    const offTools = createOfficeTools().map((tool) => ctx.tools.register(tool))
    const offPrompt = ctx.prompt.register('office', () => PROMPT, { order: 62 })
    ctx.effect(
      () => () => {
        for (const off of offTools) off()
        offPrompt()
      },
      'office: tools + prompt',
    )
    return () => {
      for (const off of offTools) off()
      offPrompt()
    }
  },
}
