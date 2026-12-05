/**
 * 「Git 图谱」页签的探针：解析、接线、样式三组。
 *
 *   1. **纯逻辑**（`src/packages/ui-files/ui/git-graph.ts`，零依赖 `.ts`，Node 的类型擦除直读）：
 *      宿主那段 `--graph` 输出怎么切、纯图线续行怎么认、泳道怎么循环取色。
 *   2. **接线**：宿主 `git-log` 真有 `graph: true` 那一档（读类 op，不多开新 op）、
 *      界面真报了一种页签、分支菜单底部真能开它。
 *   3. **样式**：图线那几条规则在壳的 styles.css 里，且只用 `--dsc-*` 令牌。
 *
 * 运行：npx tsc -p tsconfig.json && node scripts/ui-git-graph-test.mjs
 * （`check-ui.mjs` 会按 `ui-*-test.mjs` 命名自动收进来。）
 *
 * @module dsc/scripts/ui-git-graph-test
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readPluginSource } from './_check-runner.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(`${root}${rel}`, 'utf8')

let failures = 0
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  ok  ${name}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${name}${detail === undefined ? '' : `  <- ${detail}`}`)
}

// ── [1] 纯逻辑：把 `--graph` 的输出切成行 ────────────────────────────────────────
console.log('[1] 图线解析（git-graph.ts）')
{
  const { parseGraphLog, laneCells, LANE_COLORS } = await import(
    new URL('../src/packages/ui-files/ui/git-graph.ts', import.meta.url).href
  )
  // 三行提交 + 一条合并续线（真实 `git log --graph` 的形状：续线没有哨兵）。
  const sample = [
    '* \u0001a1b2c3d\u0009阿奇\u00092026-12-05\u0009feat: 分支弹窗对齐',
    '|\\',
    '| * \u0001e4f5a6b\u0009阿奇\u00092026-12-04\u0009fix: 滚轮滑不动',
    '* | \u0001c7d8e9f\u0009别人\u00092026-12-03\u0009chore: 换令牌',
    '|/',
    '* \u00010001112\u0009阿奇\u00092026-12-02\u0009init',
  ].join('\n')
  const rows = parseGraphLog(sample)
  check('六行都留下了（提交行与纯图线行都在）', rows.length === 6, String(rows.length))
  check('第一条提交：图线 + 四个字段切对', rows[0].graph === '*' && rows[0].hash === 'a1b2c3d' && rows[0].author === '阿奇' && rows[0].date === '2026-12-05' && rows[0].subject === 'feat: 分支弹窗对齐', JSON.stringify(rows[0]))
  check('合并续线认成纯图线（没有 hash，线留着）', rows[1].hash === '' && rows[1].graph === '|\\', JSON.stringify(rows[1]))
  check('第二条提交的前缀是 `| * ` 而不是只有一个星号', rows[2].graph === '| *', JSON.stringify(rows[2].graph))
  check('行尾空白剥掉（等宽体不留拖尾）', rows.every((row) => !/\s$/.test(row.graph)))
  check('CRLF 的那一份也切得开', parseGraphLog(sample.replace(/\n/g, '\r\n')).length === 6)
  check('空文本给空表（空仓库）', parseGraphLog('').length === 0)
  check('只有空白也当没读', parseGraphLog('\n  \n').length === 0)
  // 提交信息里带制表符：不能被切碎，多出来的段拼回 subject。
  const withTab = parseGraphLog('* \u0001abc1234\u0009作者\u00092026-12-01\u0009fix: a\u0009b')
  check('提交信息里的制表符不切碎 subject', withTab[0].subject === 'fix: a\tb', JSON.stringify(withTab[0].subject))

  check('泳道数 5（与样式表 git-lane-0…4 对齐）', LANE_COLORS === 5)
  const cells = laneCells('| * ')
  check('泳道按列走：0、1、2、3 各一列', cells.length === 4 && cells.every((cell, index) => cell.lane === index % 5))
  check('图线字符原样保留（空格也在，位置不能丢）', cells.map((cell) => cell.char).join('') === '| * ')
}

// ── [2] 接线：宿主那一档 + 界面那条报名的路 ──────────────────────────────────────
console.log('[2] 接线')
{
  const dock = read('src/packages/desktop-dock/index.ts')
  const graphOp = dock.slice(dock.indexOf("case 'git-log':"), dock.indexOf("case 'git-diff':"))
  check('宿主 git-log 真有 graph 档（同一条读类 op，没多开新 op）', dock.includes("if (payload.graph === true)") && graphOp.includes("'--graph'"))
  check('哨兵 %x01 打在图线之后、字段之前（没有它分不出续线）', /'--pretty=format:%x01%h%x09%an%x09%ad%x09%s'/.test(graphOp))
  check('条数上限收在 1–200（不让一次把整本历史拉回来）', graphOp.includes('Math.min(Math.max(Math.trunc(asked), 1), 200)'))
  check('老的那一档没被改坏（不带 graph 时仍回 { log }）', graphOp.includes("log: await git(cwd, ['log', '--pretty=format:%h%x09%an%x09%ad%x09%s'"))

  const files = readPluginSource('src/packages/ui-files/ui')
  const filesUi = read('src/packages/ui-files/ui/ui.tsx')
  const panel = read('src/packages/ui-files/ui/git-graph-panel.tsx')
  check('页签报名真加了（kind: git-graph）', filesUi.includes("kind: 'git-graph'") && filesUi.includes('component: GitGraphPanel'))
  check('停用插件时会退掉这条报名（不漏一张空壳页签）', /return \(\) => \{\s*\n\s*offFiles\(\)\s*\n\s*offGit\(\)\s*\n\s*offGraph\(\)/.test(filesUi))
  check('面板读的是那一条 op（读类，直接放行）', panel.includes("['git-log', { graph: true }]"))
  check('面板用的是纯解析函数（不自己切字符串）', panel.includes('parseGraphLog(') && panel.includes('laneCells('))
  check('解析在零依赖 .ts 里（探针读得到）', files.includes('export function parseGraphLog'))

  const composer = readPluginSource('src/packages/ui-composer/ui')
  const menu = read('src/packages/ui-composer/ui/branch-menu.tsx')
  check('分支菜单底部第二条开图谱页签', menu.includes("openDockTab('git-graph')"))
  check('开完把菜单收掉（不留一张盖着页签的浮层）', /openDockTab\('git-graph'\)\s*\n\s*onOpenChange\(false\)/.test(menu))
  check('菜单里两条底部动作（新建 + 图谱）', (menu.match(/className="git-foot-btn"/g) ?? []).length === 2)
  check('composer 没有自己发 git-log（图谱归 files 插件）', !composer.includes("'git-log'"))
}

// ── [3] 样式：图线那几条规则只用 --dsc-* 令牌 ────────────────────────────────────
console.log('[3] 样式')
{
  const shellCss = read('src/packages/ui-renderer/ui/styles/styles.css')
  const graphCss = shellCss.slice(shellCss.indexOf('.git-graph-pane'), shellCss.indexOf('.git-graph-meta'))
  check('图线的规则在壳的 styles.css 里', graphCss.includes('.git-graph-lanes') && graphCss.includes("font-family: var(--dsc-font-mono)"))
  check('图线用 pre 保空格（不然图线会错位）', /\.git-graph-lanes \{[^}]*white-space: pre;/.test(shellCss))
  check('五条泳道各有颜色', [0, 1, 2, 3, 4].every((lane) => new RegExp(`\\.git-lane-${String(lane)} \\{\\s*\\n\\s*color: var\\(--dsc-`).test(shellCss)))
  const allCss = ['styles.css', 'legacy/tokens.css', 'legacy/base.css', 'legacy/primitives.css', 'legacy/views.css']
    .map((file) => read(`src/packages/ui-renderer/ui/styles/${file}`))
    .join('\n')
  const ghost = [...graphCss.matchAll(/var\((--dsc-[a-z0-9-]+)/g)]
    .map((match) => match[1])
    .filter((token, index, all) => all.indexOf(token) === index)
    .filter((token) => !allCss.includes(`${token}:`))
  check('样式里没有幽灵令牌', ghost.length === 0, ghost.join('、'))
}

if (failures === 0) {
  console.log('\n全部通过')
} else {
  console.log(`\n${failures} 项失败`)
}
process.exit(failures === 0 ? 0 : 1)
