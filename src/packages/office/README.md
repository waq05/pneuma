# office（Office 文档生成与编辑）

一句话：office 包注册六个工具，在宿主进程里用纯 JS 库直接生成和修改 Word / Excel / PowerPoint，不依赖 Python、LibreOffice 或任何外部进程。

## Model Experience（模型体验）

- 生成三件：`office_create_docx`（标题 / 副标题 / 作者 + 若干节，每节可有标题、段落、项目符号、表格）、`office_create_xlsx`（多工作表 + 列定义 + 数据行 + 冻结表头）、`office_create_pptx`（封面 + 若干页，每页标题、要点、段落、表格、演讲者备注）。
- 编辑三件：`office_edit_xlsx`（改单元格 / 加行 / 加删工作表 / 改列宽，其余内容原样保留）、`office_edit_docx`（文本替换 + 末尾追加段落）、`office_edit_pptx`（跨幻灯片文本替换）。
- 全部 `risk: write`。生成输入是**结构化内容**，不是脚本：模型给标题、段落、表格、sheet、slide，宿主用库拼文件（build-docx.ts / build-xlsx.ts / build-pptx.ts）；编辑走 OOXML 包里改文本（edit-ooxml.ts）或 exceljs 读改写（edit-xlsx.ts）。
- 回执写清结果：文件路径、真实大小（写盘后现读）、段落数 / 表格数 / 工作表数 / 页数；编辑回执写替换命中数，命中 0 时给一句「换更短的片段」。
- 生成目标已存在时**默认拒绝**，要覆盖必须显式给 `overwrite: true`（tools.ts 的 targetOf）；编辑只改已存在的文件，不存在时指回生成工具。
- 提示词贡献一段 order 62 的系统提示：说清六件工具的分工与边界（index.ts）。

## Known Limitations（已知限制）

- **编辑只到「文本与行列」这一层**：docx / pptx 只改落在同一个文本段里的文字，Word 常把一句话拆成多个 run，跨 run 的替换命不中；页眉页脚、脚注、批注、表格结构不在范围。xlsx 不重算公式。
- **样式只有固定一档**：docx 用库默认样式；xlsx 只有表头加粗 / 浅灰填充 / 列宽 / 冻结首行；pptx 是固定深色封面 + 浅色内容页。复杂母版、图表、动画不在这六个工具的输入范围里。
- **依赖四个 npm 库**：docx（MIT）、exceljs（MIT）、pptxgenjs（MIT）、jszip（MIT），解包后约五十 MB。前三个是**懒加载**的：插件挂载只注册工具，第一次真正生成才 import。
- **老格式不支持**：只认 .docx / .xlsx / .xlsm / .pptx；.doc / .xls / .ppt 不在范围（那需要转换器）。
- **默认关**：见下方「行与开关」。

## 行与开关

- 行 id `office`，包名 `@pneuma/office`，order 3790（package.json）。
- resolution 是 overridable。
- 默认关：`cordis.patch.yml` 第 5 行 `disabled: true`；`pneuma.experimental: true`，进插件中心的实验档。
- inject 两个服务：`tools`、`prompt`（index.ts）。
- 停用后模型侧少掉六个工具与那段提示词，其它能力不受影响。
