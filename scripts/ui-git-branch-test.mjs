/**
 * 输入框上那颗分支钮（`src/packages/ui-composer/ui`）的探针。
 *
 * 三组断言：
 *
 *   1. **纯逻辑**（`plugins/composer/git-branch.ts`，零依赖 `.ts`，Node 类型擦除直读）：
 *      搜索怎么筛、哪种失败要补一句「往哪儿走」。
 *   2. **接线**（读 `ui.tsx` 文本）：读数来自宿主快照面 `surfaces.git`（壳不自己拍 git）、
 *      不是仓库时整行不画、两个写口走 `dock` 的写类 op、切完关菜单。
 *   3. **档位与令牌**：两个 op 真在 `DOCK_WRITE_OPS` 里（= 必过审批）、清单 op 是读类
 *      （= 界面通道直接放行）、审批卡文案在表里；新加的 CSS 只用 `--dsc-*` 令牌
 *      （拼错的幽灵令牌会静默透明，差集扫描能查）。
 *
 * 运行：npx tsc -p tsconfig.json && node scripts/ui-git-branch-test.mjs
 *
 * @module dsc/scripts/ui-git-branch-test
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

// ── [1] 纯逻辑：搜索与「要不要补一句」 ──────────────────────────────────────────
console.log('[1] 分支钮的纯逻辑（git-branch.ts）')
{
  // 零依赖 `.ts`，Node 的类型擦除直读（与 ui-paging-test 同一套写法；`.tsx` 读不了）。
  const { filteredBranches, wouldOverwrite } = await import(
    new URL('../src/packages/ui-composer/ui/git-branch.ts', import.meta.url).href
  )
  const rows = [
    { name: 'main', current: true },
    { name: 'feat/ui', current: false },
    { name: 'fix-bug', current: false },
  ]
  check('空搜索词原样返回（顺序不动：宿主已把当前分支排第一）', filteredBranches(rows, '') === rows)
  check('空格也只算空词（trim 之后为空）', filteredBranches(rows, '   ') === rows)
  check('包含匹配', filteredBranches(rows, 'ui').length === 1 && filteredBranches(rows, 'ui')[0].name === 'feat/ui')
  check('大小写不敏感', filteredBranches(rows, 'MAIN').length === 1 && filteredBranches(rows, 'MAIN')[0].name === 'main')
  check('搜不到给空表（菜单里说「没有匹配的分支」）', filteredBranches(rows, 'zzz').length === 0)
  check('git 拒切换的原文（改动会被覆盖）认得出来', wouldOverwrite('error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt\nPlease commit your changes or stash them before you switch branches.'))
  check('另一种写法（stash 那句单独出现）也认得', wouldOverwrite('Please commit your changes or stash them'))
  check('别的失败不误判（例如分支名不合法）', !wouldOverwrite("fatal: 'bad name' is not a valid branch name"))
  check('空串不误判', !wouldOverwrite(''))
}

// ── [2] 壳侧接线（composer 插件文本）───────────────────────────────────────────
console.log('[2] 输入框那颗钮的接线')
{
  const composer = readPluginSource('src/packages/ui-composer/ui')
  // 分支行 2026-10-28 搬进 branch-menu.tsx：判「在输入框外面」要分两个文件读。
  const view = read('src/packages/ui-composer/ui/ui.tsx')
  const menu = read('src/packages/ui-composer/ui/branch-menu.tsx')
  const shellCss = read('src/packages/ui-renderer/ui/styles/styles.css')

  check('读数取宿主快照面 surfaces.git（壳不自己拍 git）', composer.includes("(surfaces as Record<string, unknown>)['git']") && !composer.includes('git-status'))
  check('投影缺席 / 不是仓库时回落空读数（repo: false）', composer.includes('const EMPTY_GIT: GitSurface') && composer.includes('repo: false'))
  check('不是仓库时整行不画', /return git\.repo \? \(\s*\n\s*<div className="composer-git">/.test(menu))
  // 分支行在输入框**外面**（用户报「git 管理按钮，需要与输入框作出区分」）：插件根节点是
  // `.composer-stack`，分支行与输入框一起住进 `.composer-shell` 外层壳（2026-12 视觉收敛）。
  const iMenu = view.indexOf('<BranchMenu')
  const iShell = view.lastIndexOf('"composer-shell"', iMenu)
  const iStack = view.lastIndexOf('"composer-stack"', iShell)
  const iBox = view.indexOf('"composer"', iShell)
  const iBar = view.indexOf('"composer-bar"', iBox)
  check('分支行自己画出 .composer-git（那一列由它负责）', menu.includes('className="composer-git"'))
  check('插件根节点是外面那一列（.composer-stack）', iStack > 0)
  check(
    '列 → 外层壳（.composer-shell）→ 分支行 → 输入框，顺序不能反',
    iStack >= 0 && iShell > iStack && iMenu > iShell && iBox > iMenu && iBar > iBox,
    `${String(iStack)} / ${String(iShell)} / ${String(iMenu)} / ${String(iBox)} / ${String(iBar)}`,
  )
  check(
    '只读 / 创建中卡片也包进 .composer-shell（壳结构一致）',
    (view.match(/className="composer-shell"/g) ?? []).length >= 4,
  )
  for (const handler of ['onPaste', 'onDrop', 'onDragOver']) {
    const at = view.indexOf(handler)
    check(`${handler} 仍挂在输入框本体上（命中面 = 看得见的那个框）`, at > iBox && at < iBar)
  }
  check(
    '提示 / 故障行留在外壳之外（不再被外框圈住）',
    view.indexOf('shell-composer-hint') > iBar && view.indexOf('shell-composer-fault') > iBar,
  )
  check(
    '钮上显示分支名 + 箭头（无菜单时也读得出在哪条分支；工作树模式显示所选起点）',
    (composer.includes('className="git-branch-name">{git.branch}') ||
      composer.includes('className="git-branch-name">{worktreeRefLabel}')) &&
      composer.includes('<IconBranch size={13} />'),
  )
  check('菜单展开即重读清单（不复用上次的快照）', /channel\s+\.invoke<GitBranchList>\('dock', \['git-branches', \{\}\]\)/.test(composer))
  check('当前分支滚进视野（分支多的仓库里不必自己找）', composer.includes("querySelector<HTMLElement>('[data-branch-current=\"true\"]')") && composer.includes("scrollIntoView({ block: 'nearest' })"))
  check('切分支走 dock 的写类 op（过审批那一档）', composer.includes("invoke('dock', ['git-checkout', { branch: name }], { timeoutMs: HUMAN_WAIT_TIMEOUT_MS })"))
  check('新建分支走 dock 的写类 op', composer.includes("invoke('dock', ['git-branch-create', { branch: name }], { timeoutMs: HUMAN_WAIT_TIMEOUT_MS })"))
  check('菜单在等审批之前先收起（卡才是这一刻该看的东西，别被菜单盖住）', /onFault\(null\)\s*\n\s*\/\/ 菜单先收起来[\s\S]{0,200}?onOpenChange\(false\)/.test(menu))
  check('失败写进输入区下面那行 fault（不是静默）', menu.includes('onFault(wouldOverwrite(text) ?') && composer.includes("t('branch.overwrite'"))
  // 模型 / 档位两颗 2026-10-28 搬进 model-controls.tsx：它们打开时走 onTakeOver()，
  // 权限 / 模式两颗仍然直接 setBranchOpen(false)。四颗各有一条「收别的」路径。
  const controls = read('src/packages/ui-composer/ui/model-controls.tsx')
  check(
    '四颗旋钮的浮层互斥（开一颗收掉另外三颗）',
    (view.match(/setBranchOpen\(false\)/g) ?? []).length >= 3 &&
      (view.match(/controls\.close\(\)/g) ?? []).length >= 3 &&
      (controls.match(/onTakeOver\(\)/g) ?? []).length >= 2,
  )

  // 等人的宿主方法要更长的超时：审批卡自己能等 5 分钟，默认那 30 秒会把「等你点卡」
  // 报成「宿主超时」，而且点完卡那次切换已经被页面放弃了（实机走查抓到的）。
  const channel = read('src/packages/ui-runtime/ui/host-channel.ts')
  const changes = read('src/packages/ui-files/ui/changes.tsx')
  // 超时闸本身是手写的（老内核没有 `AbortSignal.timeout`，那条线在
  // scripts/ui-legacy-compat-test.mjs 里钉），这里只钉口径：预算能按调用给、默认 30 秒。
  check('通道支持按调用给超时（默认 30 秒不变）', channel.includes('const budget = options?.timeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS') && channel.includes('const gate = new AbortController()'))
  check('长窗口常量盖得住审批卡（5 分半 > 卡的 5 分钟）', channel.includes('export const HUMAN_WAIT_TIMEOUT_MS = 330_000') && read('src/packages/approval/index.ts').includes('DEFAULT_APPROVAL_TIMEOUT_MS = 300_000'))
  check('四个过审批的 git 写口都带上了它（暂存 / 提交 / 切 / 建）', (changes.match(/timeoutMs: HUMAN_WAIT_TIMEOUT_MS/g) ?? []).length === 2 && (composer.match(/timeoutMs: HUMAN_WAIT_TIMEOUT_MS/g) ?? []).length === 2)

  // CSS：新加的规则只用 --dsc-* 令牌（拼错的幽灵令牌会静默透明）
  // 切片从 `.composer-git` 到创建分支弹框那块（状态面板那段的注释是它后面的稳定锚点）。
  // 注释先剥掉：注释里提到一个不存在的令牌名（比如解释「为什么不用它」）不是幽灵令牌，
  // 它不产生任何声明。
  const gitCss = shellCss
    .slice(shellCss.indexOf('.composer-git'), shellCss.indexOf('/* ══════════ 状态面板'))
    .replace(/\/\*[\s\S]*?\*\//g, '')
  check('新加的样式在壳的 styles.css 里（不是硬编码色值）', gitCss.includes('.composer-git') && gitCss.includes('.model-pop.git-pop'))
  // 令牌表在 legacy/tokens.css：把壳那一摞 CSS 合起来查，差集里的就是幽灵。
  const allCss = ['styles.css', 'legacy/tokens.css', 'legacy/base.css', 'legacy/primitives.css', 'legacy/views.css']
    .map((file) => read(`src/packages/ui-renderer/ui/styles/${file}`))
    .join('\n')
  const ghost = [...gitCss.matchAll(/var\((--dsc-[a-z0-9-]+)/g)]
    .map((match) => match[1])
    .filter((token, index, all) => all.indexOf(token) === index)
    .filter((token) => !allCss.includes(`${token}:`))
  check('样式里没有幽灵令牌（每个 var 都在令牌表里定义过）', ghost.length === 0, ghost.join('、'))
  // 框外那一行 + 壳的视觉收敛（2026-12）：一列套一张透明外壳，分支工作树改 ghost
  check('外面那一列在样式表里（.composer-stack 是列布局）', /\.composer-stack \{[^}]*display: flex;[^}]*flex-direction: column;/.test(shellCss))
  check(
    '外层壳在样式表里（.composer-shell 纵向列，且不裁剪子级菜单）',
    /\.composer-shell \{[^}]*display: flex;[^}]*flex-direction: column;/.test(shellCss) &&
      !/\.composer-shell \{[^}]*overflow: hidden/.test(shellCss),
  )
  check(
    '输入卡单层（内层 .composer 不再有独立圆角/描边/外边距）',
    /\.composer-shell > \.composer \{[^}]*background: transparent;[^}]*border: 0;[^}]*box-shadow: none;[^}]*margin: 0;/.test(shellCss),
  )
  check(
    '分支行内距与高度（5px 10px 2px / 最小 34px / 间距 6px）',
    /\.composer-git \{[^}]*gap: 6px;[^}]*min-height: 34px;[^}]*padding: 5px 10px 2px;/.test(shellCss),
  )
  check(
    '分支钮与工作树开关去边框（ghost：透明底 + border: 0）',
    /\.model-btn\.git-btn,\s*\n\.worktree-check,\s*\n\.worktree-check\.on \{[^}]*background: transparent;[^}]*border: 0;/.test(shellCss),
  )
  check(
    'hover / 展开用填充与文字提亮（不再描边）',
    /\.model-btn\.git-btn:hover,\s*\n\.model-btn\.git-btn\.open,\s*\n\.worktree-check:hover \{[^}]*background: var\(--dsc-control-hover-bg\);[^}]*color: var\(--dsc-text-primary\);/.test(shellCss),
  )
  check('工作树开关推到分支行右端', /\.worktree-check \{[^}]*margin-left: auto;/.test(shellCss))
  check('菜单在输入框**左端**展开（右缘对齐会探出窗口）', /\.model-pop\.git-pop \{[^}]*left: 0[^}]*right: auto/.test(shellCss))

  // 2026-12-05：分支弹窗对齐 zcode，并修掉「滚轮滑不动」。
  check(
    '分支清单显式可滚（滚轮那条：overflow-y: auto + 滚动不传给正文）',
    /\.model-pop\.git-pop \.git-branch-list \{[^}]*overflow-y: auto;[^}]*overscroll-behavior: contain;/.test(shellCss),
  )
  check(
    '设置页那条 .model-list 已限定，不再盖掉分支清单的滚动',
    /\.models-page \.model-list,\s*\n\.model-list\[data-model-list\] \{/.test(read('src/packages/ui-renderer/ui/styles/legacy/views.css')),
  )
  check('菜单里有「分支」分组名（照 zcode：搜索框下面先说是哪一类）', menu.includes("t('branch.group')"))
  check(
    '当前分支那一行带一句现状（有未提交改动时才出第二行）',
    menu.includes('git-row-note') && menu.includes("t('branch.row.note.dirty'") && menu.includes("t('branch.row.note.detached')"),
  )
  check(
    '新建分支改弹框（菜单里不再就地展开，弹框单独成文件）',
    menu.includes('BranchCreateDialog') &&
      !menu.includes('git-create') &&
      read('src/packages/ui-composer/ui/branch-create-dialog.tsx').includes('useDialogFocus'),
  )
  check('菜单里没有标题行（zcode 没有，那行是白白的高度开销）', !menu.includes('pop-label'))
}

// ── [3] op 分档与审批文案（真读宿主常量）────────────────────────────────────────
console.log('[3] op 分档：切 / 建过审批，清单直接放行')
{
  const { DOCK_READ_OPS, DOCK_WRITE_OPS, DOCK_WRITE_LABEL } = await import('../lib/core/dock-ops.js')
  check('git-branches 是读类（界面通道直接放行）', DOCK_READ_OPS.includes('git-branches'))
  check('git-checkout 是写类（过审批）', DOCK_WRITE_OPS.includes('git-checkout'))
  check('git-branch-create 是写类（过审批）', DOCK_WRITE_OPS.includes('git-branch-create'))
  check('切换的卡片文案写清了切到哪条', DOCK_WRITE_LABEL['git-checkout'].toolName === 'git: 切换分支' && DOCK_WRITE_LABEL['git-checkout'].summary({ branch: 'feat/x' }) === '切到 feat/x')
  check('新建的卡片文案写清了新建哪条', DOCK_WRITE_LABEL['git-branch-create'].summary({ branch: 'feat/x' }) === '新建并切到 feat/x')
  check('没给分支名时卡片也说得清（不留空）', DOCK_WRITE_LABEL['git-checkout'].summary({}) === '切到 （没有指定分支名）')
}

// ── [4] 宿主侧：三个 op 都真接了（desktop-dock 的 switch 分支）────────────────────────
console.log('[4] 宿主 desktop-dock 的三个 op')
{
  const dock = read('src/packages/desktop-dock/index.ts')
  check('git-branches 真有实现（for-each-ref refs/heads）', dock.includes("case 'git-branches':") && dock.includes("'for-each-ref'"))
  check('git-checkout 真有实现（switch --no-guess，避开 checkout 的分支/路径歧义）', dock.includes("case 'git-checkout':") && dock.includes("'switch', '--no-guess'"))
  check('git-branch-create 真有实现（switch -c）', dock.includes("case 'git-branch-create':") && dock.includes("'-c'"))
  check('写类落盘后催一拍 git 读数（那颗钮当场跟上）', dock.includes("if (write) ctx.get('git')?.refresh()"))
  const gitPlugin = read('src/packages/git/index.ts')
  check('快照面登记为 surfaces.git（一片轻读：分支 + 改动条数）', gitPlugin.includes("ctx.surfaces.register('git'") && gitPlugin.includes("['status', '--porcelain=v1', '-z']"))
  check('「没人看就不拍」：只在这片最近被读过时才跑 git', gitPlugin.includes('const INTEREST_MS') && gitPlugin.includes('if (Date.now() - lastReadAt > INTEREST_MS)'))
  check(
    '首次被读就当场补一拍（打开窗口后那颗钮不等 5 秒巡检；实机走查抓到的坑）',
    gitPlugin.includes('const first = lastReadAt === 0') && gitPlugin.includes('if (first || now - fetchedAt > POLL_CLEAN_MS) schedule(0)'),
  )
  check('读过之后记下取数时刻（过期判断才有依据）', gitPlugin.includes('fetchedAt = Date.now()'))
  check('事件催拍：回合收工', gitPlugin.includes("ctx.on('dsc/turn-end', refresh)"))
  // 换会话不再无条件重拍（2026-11-03）：同一个工作区里的会话共用一个仓库读数，
  // 每切一次就拉三个 git 子进程是白烧（实测每次切换 30–50ms 的进程创建开销）。
  // 目录真变了才重拍，读数本身由 12s/30s 的巡检保鲜。
  check(
    '换会话只在工作目录变了时才催拍',
    gitPlugin.includes("ctx.on('dsc/session-open', ({ session }) => {") && gitPlugin.includes('if (session.meta.cwd !== cacheCwd) refresh()'),
  )
  check('缓存记着自己属于哪个目录', gitPlugin.includes('let cacheCwd: string | null = null') && gitPlugin.includes('cacheCwd = cwd'))
}

if (failures === 0) {
  console.log('\n全部通过')
} else {
  console.log(`\n${failures} 项失败`)
}
process.exit(failures === 0 ? 0 : 1)
