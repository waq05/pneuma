/**
 * 「Git 图谱」的解析：把宿主 `dock git-log { graph: true }` 回来的那段文本切成一行行。
 *
 * 零依赖 `.ts`（Node 的类型擦除直读，探针里能直接 import），不引 React——与
 * `git-branch.ts` 同一套写法。
 *
 * 宿主给的形状（`desktop-dock/index.ts` 的 `git-log`）：
 *
 *   `git log --graph --pretty=format:%x01%h%x09%an%x09%ad%x09%s --date=short -n 60`
 *
 * 于是每一行只有两种：
 *
 *   - **提交行**：行首是图线（`* | / \ _` 与空格），`%x01` 之后是 `hash 作者 日期 提交信息`；
 *   - **纯图线行**：合并进来的那几行续线，没有 `%x01`，只画线不画字。
 *
 * 判「是不是提交」只看有没有哨兵，不按 `*` 猜——`*` 只出现在提交那一列，但图线里的
 * 其它字符（`|`、`\`）同样会出现在提交行里，猜不准。
 *
 * @module dsc-ui-shell/plugins/files/git-graph
 */

/** 一条提交（或一行纯图线）在界面上的形态。 */
export interface GitGraphRow {
  /** 行首的图线（原样，含空格；行尾空白已剥掉）。 */
  graph: string
  /** 提交短 hash；纯图线续行为空串（界面据此只画线、不画字）。 */
  hash: string
  author: string
  date: string
  subject: string
}

/** 宿主打的哨兵：提交行的开头，见上面的说明。 */
const SENTINEL = '\u0001'

/** 泳道配色循环的条数（与样式表里 `git-lane-0…4` 对齐）。 */
export const LANE_COLORS = 5

/** 把宿主那段文本切成行；空行丢掉，行尾空白剥掉（不然等宽体的线会拖出一条尾巴）。 */
export function parseGraphLog(text: string): GitGraphRow[] {
  const rows: GitGraphRow[] = []
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.trim() === '') continue
    const at = line.indexOf(SENTINEL)
    if (at < 0) {
      rows.push({ graph: line.replace(/\s+$/, ''), hash: '', author: '', date: '', subject: '' })
      continue
    }
    const graph = line.slice(0, at).replace(/\s+$/, '')
    const [hash = '', author = '', date = '', ...rest] = line.slice(at + 1).split('\t')
    rows.push({ graph, hash, author, date, subject: rest.join('\t') })
  }
  return rows
}

/** 一行的图线按**列**拆成小格子：每列一个泳道号，界面据此给每列上色。 */
export function laneCells(graph: string): { char: string; lane: number }[] {
  return [...graph].map((char, index) => ({ char, lane: index % LANE_COLORS }))
}
