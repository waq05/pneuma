/**
 * 设置分区投影自检：内置分区 / 插件贡献分区 / 声明了 inSettings 的「插件代管但归设置页」分区。
 *
 * 为什么单独立一张网：桌面端设置页只列 `builtin: true` 的分区，而 remote 插件注册的
 * 「远程控制」分区原先 builtin 为 false，又不属于插件中心那档（remote 插件由 boot/headless
 * 直接挂载，没有插件卡），于是两头落空——设置的入口在界面上根本点不开。这一批给
 * `SettingsService.registerSection` 加了第二参 `{ inSettings: true }`，投影的 `builtin`
 * 取 `section.inSettings === true || 原判定`。
 *
 * 断言三件事：
 *   1. 远程控制分区在 listSections 里 builtin=true（桌面端因此过滤得到它）；
 *   2. 插件中心的清单（listPlugins）不受影响：注册前后逐字节一致，投影里也不多出 inSettings 字段；
 *   3. 不传第二参的插件分区照旧 builtin=false（外部插件不会因此挤进设置页）。
 *
 * 全部跑在临时 HOME 上，真实 ~/.dsc 一个字节都不动。
 *
 * 用法：pnpm run build && node scripts/settings-sections-check.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const shotHome = mkdtempSync(join(tmpdir(), 'dsc-settings-sections-'))
process.env.HOME = shotHome
process.env.USERPROFILE = shotHome
mkdirSync(join(shotHome, '.dsc'), { recursive: true })
// 假端点：内核装配需要一个能读的 config.yaml，不连真模型
writeFileSync(join(shotHome, '.dsc', 'config.yaml'), 'model:\n  name: test\n', 'utf8')

const { createKernel } = await import('../lib/host/kernel.js')
const { remotePlugin } = await import('../lib/packages/remote/index.js')

let failures = 0
function check(label, condition, extra = '') {
  if (condition) {
    console.log(`PASS  ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL  ${label}${extra === '' ? '' : ` → ${extra}`}`)
}

/**
 * 分区投影的字段是 IPC 契约，多一个字段就等于改了协议——这里按名单核对。
 *
 * 2026-11-06：终端环境并进「通用」页，投影多了一个 `parent` 位。它**只在分区
 * 声明了「并进哪一页」时出现**，其余分区的投影形状一位不多（不让所有分区白背一个键）。
 */
const VIEW_KEYS = 'builtin,custom,fields,groups,id,order,subtitle,title'
const EMBEDDED_VIEW_KEYS = 'builtin,custom,fields,groups,id,order,parent,subtitle,title'

/** 一个分区投影的键名落在允许的两张名单里（带 parent 的只可能是并进某页的那种）。 */
const viewKeysOk = (section) =>
  Object.keys(section).sort().join(',') === (section.parent === undefined ? VIEW_KEYS : EMBEDDED_VIEW_KEYS)

const kernel = await createKernel({ config: {}, resumeSessionPath: undefined })
const pluginsBefore = kernel.ui.listPlugins()
const sectionsBefore = kernel.settings.sections()

console.log('── 内核自己的分区照旧内置 ──')
for (const id of ['general', 'models', 'skills', 'archive', 'usage', 'about']) {
  const view = sectionsBefore.find((section) => section.id === id)
  check(`${id} 仍在设置页（builtin=true）`, view !== undefined && view.builtin === true, JSON.stringify(view?.builtin))
}
check(
  '分区投影的字段名一份不多（inSettings 不进 IPC；parent 只在并进某页时出现）',
  sectionsBefore.every(viewKeysOk),
  JSON.stringify(Object.keys(sectionsBefore[0] ?? {}).sort().join(',')),
)
check(
  '没有 parent 的分区，投影形状与改之前逐键一致（八个键，一个不多一个不少）',
  sectionsBefore
    .filter((section) => section.parent === undefined)
    .every((section) => Object.keys(section).sort().join(',') === VIEW_KEYS),
  JSON.stringify(
    sectionsBefore
      .filter((section) => section.parent === undefined)
      .map((section) => `${section.id}:${Object.keys(section).sort().join(',')}`)
      .filter((entry) => entry.split(':')[1] !== VIEW_KEYS),
  ),
)

console.log('\n── 工作树：插件代管，进设置页且手画全局管理页 ──')
const worktreesView = sectionsBefore.find((section) => section.id === 'worktrees')
check('工作树分区已注册', worktreesView !== undefined, JSON.stringify(sectionsBefore.map((section) => section.id)))
check('工作树分区 builtin=true（设置页列得到）', worktreesView?.builtin === true, String(worktreesView?.builtin))
check('工作树分区 custom=true（由 ui-settings 手画管理页）', worktreesView?.custom === true, String(worktreesView?.custom))
check('工作树分区没有 parent（独立成页）', worktreesView?.parent === undefined, String(worktreesView?.parent))

console.log('\n── 并进父页的分区（parent） ──')
/**
 * 并进父页的分区名单：
 * - 终端环境（tools-default，order 6）、媒体显示（media-view，14）、额外工作区根
 *   （desktop-dock，42）并进「通用」页末尾；
 * - 本地语音识别（local-asr，16）并进「语音输入」页末尾。
 * 它们都不单占左栏一格。
 */
const EMBEDDED_PARENTS = {
  'terminal-env': 'general',
  'media-view': 'general',
  'desktop-dock-workspaces': 'general',
  'local-asr': 'voice',
}
const EMBEDDED_IDS = Object.keys(EMBEDDED_PARENTS)
const terminalView = sectionsBefore.find((section) => section.id === 'terminal-env')
const generalView = sectionsBefore.find((section) => section.id === 'general')
check('终端环境仍注册着（内容没被删）', terminalView !== undefined, JSON.stringify(sectionsBefore.map((section) => section.id)))
check('终端环境声明了 parent=general（不再单开一页）', terminalView?.parent === 'general', String(terminalView?.parent))
const mediaView = sectionsBefore.find((section) => section.id === 'media-view')
check('媒体显示仍注册着（三项参数没被删）', mediaView !== undefined, JSON.stringify(sectionsBefore.map((section) => section.id)))
check('媒体显示声明了 parent=general（不再单开一页）', mediaView?.parent === 'general', String(mediaView?.parent))
const workspacesView = sectionsBefore.find((section) => section.id === 'desktop-dock-workspaces')
check('额外工作区根仍注册着（授权入口没被删）', workspacesView !== undefined, JSON.stringify(sectionsBefore.map((section) => section.id)))
check('额外工作区根声明了 parent=general（不再单开一页）', workspacesView?.parent === 'general', String(workspacesView?.parent))
const localAsrView = sectionsBefore.find((section) => section.id === 'local-asr')
const voiceView = sectionsBefore.find((section) => section.id === 'voice')
check('本地语音识别仍注册着（模型面板没被删）', localAsrView !== undefined, JSON.stringify(sectionsBefore.map((section) => section.id)))
check('本地语音识别声明了 parent=voice（并进语音输入页）', localAsrView?.parent === 'voice', String(localAsrView?.parent))
check('「通用」与「语音输入」自己不在任何页里', generalView?.parent === undefined && voiceView?.parent === undefined, `${String(generalView?.parent)} / ${String(voiceView?.parent)}`)
check(
  '只有这四个分区有 parent，且各自指向正确的父页（没有别的被误并的）',
  sectionsBefore.every((section) => {
    const expected = EMBEDDED_PARENTS[section.id]
    return expected === undefined ? section.parent === undefined : section.parent === expected
  }),
  JSON.stringify(sectionsBefore.filter((section) => section.parent !== undefined).map((section) => `${section.id}→${section.parent}`)),
)
const visibleSections = sectionsBefore.filter((section) => section.parent === undefined).map((section) => section.id)
check('按壳的规则算导航：四个并进的分区都不在', EMBEDDED_IDS.every((id) => !visibleSections.includes(id)), JSON.stringify(visibleSections))
check('按壳的规则算导航：general 与 voice 还在', visibleSections.includes('general') && visibleSections.includes('voice'))

console.log('\n── 远程控制：插件代管，但要进设置页 ──')
const beforeMount = kernel.ui.listPlugins()
await kernel.plugin(remotePlugin, {})
const afterMount = kernel.ui.listPlugins()
const remote = kernel.settings.sections().find((section) => section.id === 'remote')
check('远程控制分区已注册', remote !== undefined, JSON.stringify(kernel.settings.sections().map((s) => s.id)))
check('远程控制分区 builtin=true（桌面端设置页因此列得到它）', remote?.builtin === true, String(remote?.builtin))
check('远程控制分区还是那张通用表单（fields 有控件）', (remote?.fields ?? []).length > 0, String(remote?.fields?.length))
check(
  '远程控制不在插件中心的清单里（它由 boot/headless 直接挂载，没有插件卡）',
  afterMount.every((item) => item.file !== 'remote'),
  JSON.stringify(afterMount.map((item) => item.file)),
)
check(
  '挂上远程控制插件不改变插件中心清单',
  JSON.stringify(beforeMount) === JSON.stringify(afterMount),
  `${beforeMount.length} → ${afterMount.length}`,
)

console.log('\n── 终端界面：TUI 自己的显示偏好 ──')
const tuiSectionView = kernel.settings.sections().find((section) => section.id === 'tui')
check('终端界面分区已注册', tuiSectionView !== undefined, JSON.stringify(kernel.settings.sections().map((s) => s.id)))
check('终端界面分区是声明式（非 custom，两端同一张表渲染）', tuiSectionView?.custom === false, String(tuiSectionView?.custom))
check(
  '思考块默认展开开关在字段表里',
  tuiSectionView?.fields.some((field) => field.key === 'reasoningDefaultOpen') === true,
  JSON.stringify(tuiSectionView?.fields.map((field) => field.key)),
)
const tuiSaved = await kernel.settings.save('tui', 'reasoningDefaultOpen', true)
check('写入思考块默认展开成功', tuiSaved.ok === true, JSON.stringify(tuiSaved))
check('成功回执走 notice（不进 error 字段）', tuiSaved.ok === true && tuiSaved.notice !== undefined, JSON.stringify(tuiSaved))
check('值落到了 prefs.ui（ui 层深合并不动其它键）', kernel.settings.prefs().ui.reasoningDefaultOpen === true, String(kernel.settings.prefs().ui.reasoningDefaultOpen))

console.log('\n── 浏览器自动化：字段收成分组（0.6.62 的子页导航数据面） ──')
const { browserPlugin } = await import('../lib/packages/browser/index.js')
await kernel.plugin(browserPlugin, {})
const browserSectionView = kernel.settings.sections().find((section) => section.id === 'browser')
const browserGroups = browserSectionView?.groups ?? []
check(
  '浏览器分区声明了四组',
  JSON.stringify(browserGroups.map((group) => group.id)) === JSON.stringify(['startup', 'safety', 'runtime', 'status']),
  JSON.stringify(browserGroups),
)
check(
  '每个带组字段的 group 都指向声明过的组',
  (browserSectionView?.fields ?? []).every((field) => field.group === undefined || browserGroups.some((group) => group.id === field.group)),
  JSON.stringify((browserSectionView?.fields ?? []).map((field) => field.group)),
)
check(
  '分区里没有无组字段（15 个全收进了组）',
  (browserSectionView?.fields ?? []).some((field) => field.group === undefined) === false,
  JSON.stringify((browserSectionView?.fields ?? []).filter((field) => field.group === undefined).map((field) => field.label)),
)

console.log('\n── 终端界面：状态栏段开关（prefs.ui.statusBar） ──')
const statusBarFields = (tuiSectionView?.fields ?? []).filter((field) => String(field.key).startsWith('statusBar.'))
check('状态栏组声明在 tui 分区上', (tuiSectionView?.groups ?? []).some((group) => group.id === 'status-bar'), JSON.stringify(tuiSectionView?.groups))
check('状态栏组有 10 个开关', statusBarFields.length === 10, JSON.stringify(statusBarFields.map((field) => field.key)))
const barSaved = await kernel.settings.save('tui', 'statusBar.model', false)
check('状态栏开关保存成功且静默（无 notice）', barSaved.ok === true && barSaved.notice === undefined, JSON.stringify(barSaved))
check('prefs.ui.statusBar 深合并不动其它段', kernel.settings.prefs().ui.statusBar.model === false && kernel.settings.prefs().ui.reasoningDefaultOpen === true, JSON.stringify(kernel.settings.prefs().ui.statusBar))

console.log('\n── 插件贡献的分区：不传第二参照旧不进设置页 ──')
const offPlain = kernel.settings.registerSection({
  id: 'probe-plain',
  title: '普通插件分区',
  order: 999,
  fields: () => [],
  values: () => ({}),
})
const offInSettings = kernel.settings.registerSection(
  { id: 'probe-in-settings', title: '声明进设置页的插件分区', order: 998, fields: () => [], values: () => ({}) },
  { inSettings: true },
)
const withProbes = kernel.settings.sections()
const plain = withProbes.find((section) => section.id === 'probe-plain')
const declared = withProbes.find((section) => section.id === 'probe-in-settings')
check('不传第二参的插件分区 builtin=false（不挤进设置页）', plain?.builtin === false, String(plain?.builtin))
check('传了 { inSettings: true } 的插件分区 builtin=true', declared?.builtin === true, String(declared?.builtin))
check(
  '注册插件分区不改变插件中心清单',
  JSON.stringify(kernel.ui.listPlugins()) === JSON.stringify(pluginsBefore),
  `${pluginsBefore.length} → ${kernel.ui.listPlugins().length}`,
)
check(
  '新注册的分区投影仍只有原来的字段（没声明 parent 就不多键）',
  withProbes.every(viewKeysOk),
  JSON.stringify(Object.keys(declared ?? {}).sort().join(',')),
)
check(
  '插件中心清单里没有 inSettings 字段泄漏',
  !JSON.stringify(kernel.ui.listPlugins()).includes('inSettings'),
)

console.log('\n── 退订与只读闸门 ──')
offInSettings()
check(
  '退订后分区消失',
  !kernel.settings.sections().some((section) => section.id === 'probe-in-settings'),
)
const saveDenied = await kernel.settings.save('probe-in-settings', 'x', 'y')
check('退订后的分区写不进去', saveDenied.ok === false, JSON.stringify(saveDenied))
offPlain()
check('远程控制分区仍在（退订互不影响）', kernel.settings.sections().some((section) => section.id === 'remote'))

console.log('')
if (failures === 0) {
  console.log('设置分区投影自检：全部通过')
  rmSync(shotHome, { recursive: true, force: true })
} else {
  console.log(`设置分区投影自检：${failures} 条失败（临时 HOME 留在 ${shotHome} 供排查）`)
}
process.exit(failures === 0 ? 0 : 1)
