/**
 * 「点新会话要看得见一行」的静态探针（2026-11-03 报障）。
 *
 * 报障原话：点「新建会话」应该有新会话出现，切走要隐藏、输入框里的字要留着；
 * 当时的毛病是**什么行都不出现**（正文其实已经切到空会话了，侧栏一片安静）。
 *
 * 钉住六件事（缺一条就不是这个行为）：
 *   [1] 契约与宿主：`SessionSummary.unsaved`；会话目录（`packages/session/catalog.ts`）
 *       用扫盘结果**合并**，当前会话另外 hold 一行——扫不到的本地行不删、最多一条；
 *   [2] 落盘那一刻：补刷守卫只在「目录里还不是扫盘真行」时才扫，且按文件大小去重；
 *   [3] 界面：临时行只是一张回执——改名 / 置顶 / 归档 / 分叉 / 拖拽 / 右键菜单一律不给；
 *   [4] 点「新会话」时把所在工作区展开，别让回执被折叠挡住。
 *   [5] 点会话当场高亮，点「新会话」时撤掉旧高亮。
 *   [6] refresh() 先合并扫盘、再补当前会话这一行（2026-12-07 报障的正面回归）。
 *
 * ## 这个探针能证什么、不能证什么
 *
 * 它是**文本钉子**：每条判据都在读源码字符串（`includes`）。所以它防的是「这段接线被
 * 随手改掉或删掉」，不是「行为变了」——有人把参数名从 `scanned` 改成 `items`、行为一字
 * 未变，它照样会红。
 *
 * 判据后面配的「弄脏副本必须红」是对**内存字符串**做替换（`dirty()`），证明这条判据
 * 确实依赖那段文本、不是恒真。它不等于「把文件改坏后跑一遍会红」，两者别混：行为回归
 * 由 `src/packages/session/tests/catalog.spec.ts` 与
 * `tests/integration/session-unsaved-row.int.spec.ts` 兜（后者在旧代码上必红，已实测）。
 *
 * 跑法：node scripts/ui-sessions-unsaved-row-test.mjs
 *
 * @module dsc/scripts/ui-sessions-unsaved-row-test
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) console.log(`  ok  ${name}`)
  else {
    console.log(`  FAIL ${name}${detail === '' ? '' : `：${detail}`}`)
    failures += 1
  }
}
const read = (part) => readFileSync(join(root, part), 'utf8')
const dirty = (hay, from, to) => hay.split(from).join(to)

const contract = read('src/contract/session.ts')
const host = read('src/packages/session/index.ts')
const catalog = read('src/packages/session/catalog.ts')
const ui = read('src/packages/ui-sessions/ui/ui.tsx')

// ── [1] 契约与宿主 ────────────────────────────────────────────────────────────────
// 2026-12-07 之后「这一行在不在」由会话目录管（catalog.ts），不再靠 refresh() 当场
// 拼一份扫盘结果：扫盘成功就合并，当前会话另外 hold 一行，两件事分开钉。
const contractHasFlag = (s) => s.includes('unsaved?: boolean')
const catalogMergesScan = (s) => s.includes('applyScan(scanned: readonly SessionSummary[], alive:')
const catalogHoldsLocalRow = (s) => s.includes('hold(summary: SessionSummary)')
// 合并只删「已经确认过」的行：扫不到的本地行必须留着（写入流刚打开、磁盘还读不到）。
const catalogSparesLocalRow = (s) => s.includes('if (!row.confirmed) continue')
const catalogOnePlaceholder = (s) => s.includes('if (!row.confirmed && id !== summary.id) this.rows.delete(id)')
// 宿主三个入口（open / refresh / turn-start）都要走 holdCurrent；队友记录不列。
const hostHoldsCurrent = (s) => s.includes('holdCurrent()') && s.includes('catalog.hold(localRow(next')
const hostSkipsTeammate = (s) => s.includes("if (session.meta.origin === 'subagent') return")

check('[1] 契约里有 unsaved 标记', contractHasFlag(contract))
check('[1] 目录用扫盘结果合并（不是整份覆盖）', catalogMergesScan(catalog))
check('[1] 当前会话单独 hold 一行（不靠扫盘扫到）', catalogHoldsLocalRow(catalog))
check('[1] 扫不到的本地行不被合并删掉', catalogSparesLocalRow(catalog))
check('[1] 同一时刻只留一条本地行', catalogOnePlaceholder(catalog))
check('[1] 宿主在 open / refresh / turn-start 写当前会话', hostHoldsCurrent(host))
check('[1] 队友的运行记录不占一行', hostSkipsTeammate(host))
check('[1] 契约判据对脏副本必须红', !contractHasFlag(dirty(contract, 'unsaved?: boolean', 'unsaved?: string')))
check('[1] 合并判据对脏副本必须红', !catalogMergesScan(dirty(catalog, 'applyScan(scanned: readonly SessionSummary[], alive:', 'applyScan(items: SessionSummary[])')))
check('[1] hold 判据对脏副本必须红', !catalogHoldsLocalRow(dirty(catalog, 'hold(summary: SessionSummary)', 'hold(row: SessionSummary)')))
check('[1] 本地行保留判据对脏副本必须红', !catalogSparesLocalRow(dirty(catalog, 'if (!row.confirmed) continue', 'if (false) continue')))
check('[1] 唯一占位判据对脏副本必须红', !catalogOnePlaceholder(dirty(catalog, 'if (!row.confirmed && id !== summary.id)', 'if (false)')))
check('[1] 宿主 hold 判据对脏副本必须红', !hostHoldsCurrent(dirty(host, 'catalog.hold(localRow(next', 'catalog.hold(localRow(session)')))
check('[1] 队友过滤判据对脏副本必须红', !hostSkipsTeammate(dirty(host, "'subagent'", "'teammate'")))

// ── [2] 落盘那一刻的补刷守卫 ──────────────────────────────────────────────────────
// 目录里已经是扫盘真行就不必再扫；还没确认时按文件大小只补刷一次（不是一条路径一辈子一次）。
const guardUsesCatalog = (s) => s.includes('if (catalog.isConfirmed(session.filePath)) return')
const guardDedupesBySize = (s) => s.includes('refreshedFor === key') && s.includes('statSync(session.filePath).size')
check('[2] 补刷守卫只认已确认的行', guardUsesCatalog(host))
check('[2] 补刷按文件大小去重（切回来还能再补）', guardDedupesBySize(host))
check('[2] 守卫判据对脏副本必须红', !guardUsesCatalog(dirty(host, 'if (catalog.isConfirmed(session.filePath)) return', 'if (false) return')))
check('[2] 按大小去重判据对脏副本必须红', !guardDedupesBySize(dirty(host, 'refreshedFor === key', 'refreshedFor === session.filePath')))

// ── [3] 临时行是只读回执 ──────────────────────────────────────────────────────────
const readsFlag = (s) => s.includes('const unsaved = session.unsaved === true')
const noMenu = (s) => s.includes('if (unsaved) return')
const noPin = (s) => s.includes('unsaved ? (') && s.includes('<span className="row-slot" />')
const noArchive = (s) => s.includes('{unsaved ? null : archived ? (')
const noRename = (s) => s.includes('if (!archived && !unsaved)')
const noDrag = (s) => s.includes('session.unsaved !== true')

check('[3] 行组件认出临时行', readsFlag(ui))
check('[3] 临时行不弹右键菜单', noMenu(ui))
check('[3] 临时行不画图钉（占位撑住行首）', noPin(ui))
check('[3] 临时行不给归档钮', noArchive(ui))
check('[3] 临时行不给双击改名', noRename(ui))
check('[3] 临时行不参与拖拽', noDrag(ui))
check('[3] 行组件判据对脏副本必须红', !readsFlag(dirty(ui, 'session.unsaved === true', 'session.unsaved')))
check('[3] 菜单判据对脏副本必须红', !noMenu(dirty(ui, 'if (unsaved) return', 'if (false) return')))
check('[3] 图钉判据对脏副本必须红', !noPin(dirty(ui, 'unsaved ? (', 'archived ? (')))
check('[3] 归档钮判据对脏副本必须红', !noArchive(dirty(ui, '{unsaved ? null : archived ? (', '{archived ? (')))
check('[3] 改名判据对脏副本必须红', !noRename(dirty(ui, 'if (!archived && !unsaved)', 'if (!archived)')))
check('[3] 拖拽判据对脏副本必须红', !noDrag(dirty(ui, 'session.unsaved !== true', 'true')))

// ── [4] 点名新建时要展开所在工作区 ────────────────────────────────────────────────
const expandsOnNew = (s) => s.includes('prefs.expansion[cwd] === false')
check('[4] 点「新会话」先展开所在工作区', expandsOnNew(ui))
check('[4] 展开判据对脏副本必须红', !expandsOnNew(dirty(ui, 'prefs.expansion[cwd] === false', 'false')))

// 删工作区时别把临时行交给归档（它的路径上没有文件，整批会失败）
const skipsUnsavedOnDelete = (s) => s.includes('const real = sessionsOfGroup.filter((session) => session.unsaved !== true)')
check('[4] 删工作区跳过临时行', skipsUnsavedOnDelete(ui))
check('[4] 跳过判据对脏副本必须红', !skipsUnsavedOnDelete(dirty(ui, 'session.unsaved !== true', 'true')))

// ── [5] 点会话当场高亮（2026-11-03），点「新会话」时撤掉还没落地的高亮 ──────────────
// 高亮只认快照里的 status.sessionPath 的话，用户点完要等宿主读盘 + 推帧（30–150ms）
// 才看到「有反应」。乐观值补这一拍；而新建会话时必须把它撤掉，否则侧栏会继续亮旧行。
const optimistic = (s) => s.includes('const shownPath = pendingOpen ?? currentPath') && s.includes('setPendingOpen(id ?? null)')
check('[5] 点会话当场高亮（乐观值优先，快照到了交还真值）', optimistic(ui))
check('[5] 新会话那一拍先撤掉旧高亮', ui.includes('setPendingOpen(id ?? null)'))
check('[5] 乐观高亮判据对脏副本必须红', !optimistic(dirty(ui, 'setPendingOpen(id ?? null)', 'if (id !== undefined) setPendingOpen(id)')))
check('[5] 撤高亮判据对脏副本必须红', !dirty(ui, 'setPendingOpen(id ?? null)', 'if (id !== undefined) setPendingOpen(id)').includes('setPendingOpen(id ?? null)'))

// ── [6] 2026-12-07 报障的正面回归：一行都不能凭空消失 ──────────────────────────────
// 症状：点新会话、发一句话，那一轮里侧栏没有这条会话、顶栏标题退回「新会话」。
// 根因是两个「以为」叠在一起：`Session.write()` 先置 persisted、写入流才异步开文件
// （src/core/session.ts:1431、:1451），这段窗口里扫盘读不到它；而旧的 refresh() 用
// 扫盘结果**整份覆盖**缓存、补行判据又是 `!persisted`——于是既不补行也被覆盖掉。
// 修法是把它当目录：扫盘只做合并，当前会话的行走另一条路。
//
// 顺序不钉：本地行 confirmed 为 false，扫盘不会删它，扫到了也照样整行覆盖——
// 先合并还是先补行结果一样。这里只钉「refresh 里两件事都做了」。
const refreshDoesBoth = (s) => {
  const scan = s.indexOf('catalog.applyScan(listed,')
  if (scan < 0) return false
  const archive = s.indexOf('async archive(', scan)
  if (archive < 0) return false
  return s.slice(scan, archive).includes('holdCurrent()')
}
// 「这一行在」之外还得「像一条会话」：标题与排序键从内存历史派生，否则顶栏照样显示
// 「新会话」、行也排到创建时刻上去（2026-12-07 报障的另一半）。
const localRowTakesTitle = (s) => s.includes('const title = sidecar?.title ?? sidecar?.autoTitle ?? firstUserTitle(session)')
const localRowTakesTurn = (s) =>
  s.includes('const lastTurnAt = lastUserAt(session)') && s.includes('updatedAt: lastTurnAt ?? session.meta.createdAt')
const contractSaysMonotonic = (s) => s.includes('只会从有变无，不会从无变有')
const turnStartFlips = (s) => s.includes("ctx.on('dsc/turn-start'") && s.includes('payload.sessionPath !== session.filePath')

check('[6] refresh() 里合并扫盘与补当前行两件事都在', refreshDoesBoth(host))
check('[6] 本地行从内存历史取标题（顶栏不再退回「新会话」）', localRowTakesTitle(host))
check('[6] 本地行从最后一条用户消息取排序键', localRowTakesTurn(host))
check('[6] 契约写明 unsaved 只降不升', contractSaysMonotonic(contract))
check('[6] 第一条消息被接受那一拍就翻掉 unsaved', turnStartFlips(host))
check('[6] 两件事都在判据对脏副本必须红', !refreshDoesBoth(dirty(host, 'catalog.applyScan(listed,', 'const _unused = (')))
check('[6] 标题派生判据对脏副本必须红', !localRowTakesTitle(dirty(host, 'firstUserTitle(session)', 'undefined')))
check('[6] 排序键判据对脏副本必须红', !localRowTakesTurn(dirty(host, 'lastUserAt(session)', 'undefined')))
check('[6] 单调判据对脏副本必须红', !contractSaysMonotonic(dirty(contract, '只会从有变无，不会从无变有', '会来回翻')))
check('[6] turn-start 判据对脏副本必须红', !turnStartFlips(dirty(host, 'payload.sessionPath !== session.filePath', 'true')))

console.log('─'.repeat(24))
if (failures === 0) {
  console.log('ui-sessions-unsaved-row-test：全部绿。')
  process.exit(0)
}
console.log(`ui-sessions-unsaved-row-test：${String(failures)} 处未过。`)
process.exit(1)
