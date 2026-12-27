/**
 * 状态面板（status 插件）的确定性探针。
 *
 * 三段：
 *   1. 纯逻辑——聚焦窗口 / 折叠桶语义 / 胶囊十档优先级链 / 时间口径（规则对照 ZCode
 *      `packages/ui/src/v4/ConversationStatusPanel.tsx`，模型按 Node 类型擦除直读 .ts，
 *      不需要先 build）；
 *   2. 形态钉——「同一壳收展（morph）」「按正文区宽度裁决而不是 window.innerWidth」
 *      「默认落点在顶栏页签行、胶囊可拖动」「七个分区的顺序」「Git 本地轮询三档」
 *      「预览卡开合延迟」「已结束目录经 teamPanel 服务」这几条只能靠文本钉住
 *      （它们是结构约定，不是可单位化的纯函数）；
 *   3. 宿主数据面的文本钉（新旧 surfaces / stopBackground 与 readBackground 白名单 /
 *      计划目录读会话账「按会话、不扫盘」/ 后台活按会话筛与归属校验 / 输出面读口走 peek）。
 *
 * 运行：node --import ./scripts/_i18n-alias.mjs scripts/ui-status-panel-test.mjs
 *
 * 为什么要 `--import`：这条探针要直读 `.ts`/`.tsx` 源码，而界面模块会取词（`@dsc/ui` 别名 +
 * 字典 JSON），裸 Node 两样都解析不了。`check:ui` 的批量壳已经替所有探针带上这条钩子，
 * 只有单跑时要自己写。
 *
 * @module dsc/scripts/ui-status-panel-test
 */
import { readFileSync } from 'node:fs'
import { readContractSource, resolveUiHalf } from './_check-runner.mjs'
import { readSource } from './_source.mjs'
import { fileURLToPath } from 'node:url'

// 界面半的新旧根由 resolveUiHalf 判：transcript 已搬进宿主包，旧根那条只剩兜底。
const UI = resolveUiHalf('transcript')

const model = await import(
  new URL('../src/packages/ui-status/ui/status-model.ts', import.meta.url).href
)
const {
  todoFocusWindow,
  foldBucketKind,
  capsuleSummary,
  formatAgo,
  formatCountdown,
  formatDuration,
  mateElapsedMs,
  longestElapsedMs,
  longestWorkElapsedMs,
} = model

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (rel) => readFileSync(`${root}${rel}`, 'utf8')

let failures = 0
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  ok  ${name}`)
  } else {
    failures += 1
    console.log(`FAIL  ${name}${detail === undefined ? '' : `  <- ${detail}`}`)
  }
}

/** 造一条 todo（只带模型读得到的三件：id / content / status）。 */
const todo = (id, status, content = `任务${id}`) => ({ id, content, status })

console.log('[1] 聚焦窗口')
{
  const six = [todo('a', 'completed'), todo('b', 'completed'), todo('c', 'in_progress'), todo('d', 'pending'), todo('e', 'pending'), todo('f', 'pending')]
  const plain = todoFocusWindow(six)
  check('≤6 条全显、无折叠', plain.compact === false && plain.focus.length === 6 && plain.preceding.length === 0 && plain.following.length === 0)

  // 9 条，进行中在第 5 位（0 基 4）：窗口 = 第 4..6 条（连续 3 条）
  const items = [
    todo('0', 'completed'), todo('1', 'completed'), todo('2', 'completed'), todo('3', 'completed'),
    todo('4', 'in_progress'), todo('5', 'pending'), todo('6', 'pending'), todo('7', 'pending'), todo('8', 'pending'),
  ]
  const mid = todoFocusWindow(items)
  check('>6 条聚焦进行中及其后续两条', mid.compact === true && mid.focus.map((i) => i.id).join(',') === '4,5,6')
  check('窗口前是前四条、后是后三条', mid.preceding.map((i) => i.id).join(',') === '0,1,2,3' && mid.following.map((i) => i.id).join(',') === '7,8')

  // 进行中在末尾：向前回填，窗口仍是连续 3 条
  const tailItems = [todo('0', 'completed'), todo('1', 'completed'), todo('2', 'pending'), todo('3', 'pending'), todo('4', 'pending'), todo('5', 'pending'), todo('6', 'pending'), todo('7', 'in_progress')]
  const tail = todoFocusWindow(tailItems)
  check('进行中在末尾：向前回填成连续 3 条', tail.focus.map((i) => i.id).join(',') === '5,6,7' && tail.following.length === 0)

  // 无进行中：首个待办；全办完：末尾三条
  const noRunning = [todo('0', 'completed'), todo('1', 'completed'), todo('2', 'pending'), todo('3', 'pending'), todo('4', 'pending'), todo('5', 'pending'), todo('6', 'pending')]
  check('无进行中时聚焦首个待办', todoFocusWindow(noRunning).focus.map((i) => i.id).join(',') === '2,3,4')
  const allDone = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => todo(String(n), 'completed'))
  const doneWindow = todoFocusWindow(allDone)
  check('全办完时取末尾三条', doneWindow.focus.map((i) => i.id).join(',') === '5,6,7' && doneWindow.preceding.length === 5)

  // 原序不被打乱：窗口永远是 items 的一段连续切片
  const contiguous = mid.focus.every((item, index) => items[4 + index] === item)
  check('窗口保持 snapshot 原序（连续切片）', contiguous)
}

console.log('[2] 折叠桶语义')
{
  check('前桶全办完 → completed', foldBucketKind([todo('0', 'completed'), todo('1', 'completed')], 'preceding') === 'completed')
  check('cancelled 也算办完', foldBucketKind([todo('0', 'completed'), todo('1', 'cancelled')], 'preceding') === 'completed')
  check('前桶混待办 → earlier', foldBucketKind([todo('0', 'completed'), todo('1', 'pending')], 'preceding') === 'earlier')
  check('后桶全待办 → waiting', foldBucketKind([todo('0', 'pending'), todo('1', 'pending')], 'following') === 'waiting')
  check('后桶混着 → later', foldBucketKind([todo('0', 'pending'), todo('1', 'completed')], 'following') === 'later')
}

console.log('[3] 胶囊优先级链（十档，顺序照 ZCode）')
{
  const base = {
    todos: null,
    goal: null,
    runningMates: 0,
    git: null,
    plans: [],
    runningWorks: [],
    runningTask: null,
    endedMates: 0,
  }
  const work = (id, title = `作业${id}`) => ({ id, kind: 'job', title, startedAt: 1 })

  check('全空 → null', capsuleSummary(base) === null)

  const s0 = capsuleSummary({ ...base, runningTask: '每天早报' })
  check('在跑的定点任务排第一（工作流档）', s0?.kind === 'workflow' && s0.text === '每天早报', JSON.stringify(s0))

  const todos = { items: [todo('0', 'pending'), todo('1', 'in_progress', '正在做这条'), todo('2', 'pending')], done: 0, total: 3, active: '正在做这条', revision: 1 }
  const s1 = capsuleSummary({ ...base, todos, runningWorks: [work('job-1')] })
  check('当前待办压过后台活兜底', s1?.kind === 'todo-current' && s1.text === '正在做这条', JSON.stringify(s1))
  const s1b = capsuleSummary({ ...base, todos, runningTask: '早报' })
  check('在跑的定点任务压过当前待办（ZCode 第一档位）', s1b?.kind === 'workflow' && s1b.text === '早报', JSON.stringify(s1b))

  const goalActive = { objective: '把状态面板补齐', phase: 'active', rounds: 1, maxRounds: 8, armed: true }
  const s2 = capsuleSummary({ ...base, goal: goalActive, runningMates: 1 })
  check('无待办时未完成目标排第二', s2?.kind === 'goal' && s2.text === '把状态面板补齐', JSON.stringify(s2))

  const git = { added: 12, removed: 3, files: 4 }
  const s3 = capsuleSummary({ ...base, goal: goalActive, git })
  check('未完成目标排在 Git 变更之前', s3?.kind === 'goal', JSON.stringify(s3))
  const s3b = capsuleSummary({ ...base, git })
  check('没有别的状态时 Git 变更自己撑胶囊', s3b?.kind === 'git' && s3b.added === 12 && s3b.files === 4, JSON.stringify(s3b))

  const s4 = capsuleSummary({ ...base, goal: { ...goalActive, phase: 'complete' }, git })
  check('Git 变更排在已完成目标之前（ZCode 的 git 档在 done goal 之前）', s4?.kind === 'git', JSON.stringify(s4))
  const s4b = capsuleSummary({ ...base, goal: { ...goalActive, phase: 'complete' } })
  check('没有 Git 变更时已完成目标自己出档', s4b?.kind === 'goal-done' && s4b.text === '把状态面板补齐', JSON.stringify(s4b))

  const doneTodos = { items: [todo('0', 'completed', '办完的一'), todo('1', 'completed', '办完的二')], done: 2, total: 2, active: null, revision: 1 }
  const s5 = capsuleSummary({ ...base, todos: doneTodos })
  check('没有当前项时报最后一条办完的', s5?.kind === 'todo-done' && s5.text === '办完的二', JSON.stringify(s5))

  const cancelled = { items: [todo('0', 'cancelled'), todo('1', 'cancelled')], done: 0, total: 2, active: null, revision: 3 }
  const s6 = capsuleSummary({ ...base, todos: cancelled })
  check('全取消（无当前 / 无办完）时落到进程进度', s6?.kind === 'progress' && s6.done === 0 && s6.total === 2, JSON.stringify(s6))

  const plans = [{ file: 'D:\\w\\.dsc\\plans\\b.md', title: '计划乙', at: 2 }, { file: 'D:\\w\\.dsc\\plans\\a.md', title: '计划甲', at: 1 }]
  const s7 = capsuleSummary({ ...base, plans })
  check('计划目录档：报最新一份的标题', s7?.kind === 'plan' && s7.text === '计划乙', JSON.stringify(s7))

  const s8 = capsuleSummary({ ...base, runningWorks: [work('job-1')] })
  check('只有后台活：报作业数', s8?.kind === 'running' && s8.works === 1 && s8.mates === 0, JSON.stringify(s8))
  const s9 = capsuleSummary({ ...base, runningMates: 2, runningWorks: [work('job-1')] })
  check('混合（队友 + 后台活）：两端都带上', s9?.kind === 'running' && s9.mates === 2 && s9.works === 1, JSON.stringify(s9))

  const s10 = capsuleSummary({ ...base, endedMates: 3 })
  check('只有已结束队友时兜底报一条（dsc 的有意偏离：面板是它们唯一入口）', s10?.kind === 'mates-ended' && s10.count === 3, JSON.stringify(s10))
  const s11 = capsuleSummary({ ...base, endedMates: 3, todos })
  check('已结束队友不压过任何主状态', s11?.kind === 'todo-current', JSON.stringify(s11))
}

console.log('[4] 时间口径')
{
  check('90 秒 → 1分30秒', formatDuration(90_000) === '1分30秒')
  check('8 秒 → 8秒', formatDuration(8_000) === '8秒')
  check('3.7 小时 → 3小时42分', formatDuration(3.7 * 3600_000) === '3小时42分')
  check('负数 / NaN → null', formatDuration(-1) === null && formatDuration(Number.NaN) === null)
  const running = { startedAt: 1_000, finishedAt: undefined }
  check('在跑的按 now 算', mateElapsedMs(running, 6_000) === 5_000)
  const idle = { startedAt: 1_000, finishedAt: 4_000 }
  check('收工的冻结在 finishedAt', mateElapsedMs(idle, 60_000) === 3_000)
  check('最长运行取最大', longestElapsedMs([idle, running], 6_000) === 5_000)
  check('后台活最长已运行', longestWorkElapsedMs([{ startedAt: 1_000 }, { startedAt: 3_000 }], 10_000) === 9_000)

  check('倒计时：90 秒 → 1分30秒后', formatCountdown(1_000 + 90_000, 1_000) === '1分30秒后')
  check('倒计时：已过点 → 已到点', formatCountdown(500, 1_000) === '已到点')
  check('倒计时：不到一秒 → 即将', formatCountdown(1_400, 1_000) === '即将')
  check('倒计时：没有排期 → null', formatCountdown(null, 1_000) === null)
  check('多久前：不到一分钟 → 刚刚', formatAgo(99_000, 100_000) === '刚刚')
  check('多久前：3.2 小时 → 3小时12分前', formatAgo(100_000, 100_000 + 3.2 * 3600_000) === '3小时12分前')
  check('多久前：未来时刻 → null', formatAgo(2_000, 1_000) === null)
}

console.log('[5] 形态钉（结构约定）')
{
  const status = read('src/packages/ui-status/ui/ui.tsx')
  const css = read('src/packages/ui-renderer/ui/styles/styles.css')
  const team = read(resolveUiHalf('team') + '/ui.tsx')
  const tasks = read('src/packages/ui-tasks/ui/ui.tsx')
  /** 去掉注释再查「不许出现」的东西：注释里提到 window.innerWidth 是在解释为什么不用它。 */
  const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  check('自动档按宿主宽度裁决（代码里不再读 window.innerWidth）', !stripComments(status).includes('window.innerWidth') && status.includes('ResizeObserver'))
  check('同一壳收展：data-expanded 在 aside 上', status.includes('data-expanded') && css.includes(".sp[data-expanded='0']"))
  check('收展过渡挂在 max-height 上', /\.sp\s*\{[\s\S]*?max-height[^;]*transition|transition:[\s\S]{0,120}max-height/.test(css))
  check('少动模式下停掉收展过渡', /@media \(prefers-reduced-motion: reduce\)[\s\S]{0,200}\.sp/.test(css))
  check('预览卡开合有延迟（120/80ms）', status.includes('PREVIEW_OPEN_MS') && status.includes('PREVIEW_CLOSE_MS'))
  check('折叠桶行带 data-sp-fold 钩子', status.includes('data-sp-fold'))
  check('子智能体行点开走宿主的 openTeammate（行钩子仍在）', status.includes("invoke('openTeammate'") && status.includes('data-sp-agent') && status.includes('data-sp-agent-state'))
  // 2026-11-08：入口统一到状态面板（标题旁不再有「智能体团队」按钮与名册面板），
  // 所以 teamPanel 服务与它的模态一并撤掉——成员只在这一处列一次。
  check('team 插件不再提供 teamPanel 服务（名册统一在状态面板）', !team.includes("ui.provide('teamPanel'"))
  check('进程行三态图标（进行中/办完/待办）', status.includes('sp-icon-run') && status.includes('sp-icon-done') && status.includes('sp-icon-wait'))

  check(
    '八个分区的渲染顺序（git → goal → plan → todo → terminal → workflow → agent → team）',
    /<GitSection[\s\S]*?<GoalSection[\s\S]*?<PlanSection[\s\S]*?<TodoSection[\s\S]*?<WorkSection[\s\S]*?<WorkflowSection[\s\S]*?<AgentSection[\s\S]*?<TeamBoardSection/.test(status),
  )
  // 两个分区分开画、各自按数据有无隐藏：没派子智能体不画成员区，没任务不画任务板区。
  check('子智能体区按「有没有队友」隐藏（showAgent 判在渲染处）', status.includes('const showAgent = mine.length > 0') && /\{showAgent \? \([\s\S]{0,200}?<AgentSection/.test(status))
  check('智能体团队区按「有没有任务」隐藏（showTeam 判在渲染处）', status.includes('const showTeam = board !== null && board.tasks.length > 0') && /\{showTeam && board !== null \? \([\s\S]{0,200}?<TeamBoardSection/.test(status))
  check('任务板是只读轮询（listTeamBoard；改任务仍走模型的 team_task 工具）', status.includes("invoke<TeamBoardView>('listTeamBoard'") && !status.includes("invoke('team_task'"))
  check(
    'Git 读数是本地轮询（三档 + 慢仓库退让）',
    status.includes('GIT_POLL_DIRTY_MS') && status.includes('GIT_POLL_CLEAN_MS') && status.includes('GIT_POLL_IDLE_MS') && status.includes('GIT_SLOW_MS'),
  )
  check('Git 区「更改」行点开右侧栏 Git 页签', status.includes("openDockTab('git')"))
  check('计划行点开右侧栏文件预览', status.includes('setDockPreview({ path: plan.file })'))
  check('终端区停止走 stopBackground（界面白名单里的那一条）', status.includes("invoke<string>('stopBackground'"))
  // 终端区行点击 → 只读输出面（work-output 页签）；打开与停止两个动作分开。
  check('终端行整行可点开输出面（setDockWorkOutput + work-output 页签）', status.includes('setDockWorkOutput({ id: work.id') && status.includes("kind: 'work-output'"))
  // 锚点用 class 而不是 data-tip：文案会随版本改写（这颗钮从「收掉这个后台活」改成过「停止任务」），
  // 钉 class 才钉得住「停止钮自己吃掉点击、不误触打开输出面」这条行为。
  check('停止钮 stopPropagation（不误触打开）', /className="sp-row-stop"[\s\S]{0,200}?event\.stopPropagation\(\)/.test(status))
  check('输出面是只读等宽 <pre>（不引 xterm）', status.includes('data-sp-output-text') && status.includes('<pre') && !stripComments(status).includes('@xterm'))
  check('输出面按 1s 轮询、只在 running 续拉', status.includes('WORK_POLL_MS = 1000') && /status === 'running'[\s\S]{0,80}setTimeout\(poll, WORK_POLL_MS\)/.test(status))
  check('输出面跟随滚动（滚离线底冻结 + 回底恢复）', status.includes('FOLLOW_BOTTOM_PX') && status.includes('data-sp-output-resume') && status.includes('setFrozen(null)'))
  check('输出面显式报头部丢字（droppedChars）', status.includes('data-sp-output-dropped') && status.includes("t('status.output.dropped'"))
  check('新区都有限高（计划 / 终端 / 工作流）', css.includes("data-sp-section='plan'") && css.includes("data-sp-section='terminal'") && css.includes("data-sp-section='workflow'"))
  check('只读行不给悬停底（.sp-row-static）', css.includes('.sp-row-static') && css.includes('.sp-row:has(.sp-row-static):hover'))
  check('增删读数用设计令牌上色', css.includes('.sp-add') && css.includes('.sp-del') && /\.sp-add\s*\{[^}]*--dsc-green/.test(css) && /\.sp-del\s*\{[^}]*--dsc-red/.test(css))

  check('任务条已撤（tasks 插件里没有 TaskDock / tasks.dock）', !stripComments(tasks).includes('TaskDock') && !tasks.includes('tasks.dock'))
  check('清空清单搬进进程区', status.includes('data-sp-clear') && status.includes("invoke('clearTodos'"))
  check('团队钮已撤（team 插件里没有 TeamButton / team.toggle）', !stripComments(team).includes('TeamButton') && !team.includes('team.toggle'))
  check('名册轮询仍在（常挂载的那条目录，3 秒一拍写进共享席位）', team.includes("invoke<TeammateView[]>('listTeammates'") && /function TeamEntry[\s\S]*?setInterval\(poll, 3000\)/.test(team))
  // 2026-11-08：名册模态整个删掉（成员只在状态面板列一次）。组件名与渲染点都不许回来。
  check('名册模态已撤（不再渲染 TeamPanel）', !stripComments(team).includes('TeamPanel'))
  // 2026-11-19：正文区那层只读视图撤了，发话 = 点开直接在输入框里说话，
  // 停止留在行尾（在跑的），移除也在行尾（收工的）。
  check('名册行尾：在跑停止、收工移除（动作不再挂只读层头部）', status.includes('data-sp-agent-remove') && status.includes("invoke('removeTeammate'") && status.includes("invoke('stopTeammate'") && !team.includes('ReaderActions'))
}

console.log('[6] 宿主数据面（文本钉）')
{
  const contract = readContractSource()
  const services = read('src/services/types.ts')
  const uiMethods = read('src/core/ui-methods.ts')
  const hostMethods = read('src/core/host-methods.ts')
  const toolsDefault = read('src/packages/tools-default/index.ts')
  // bash 实现已搬进 tools-default 包，顺着转发桩读真文件（断言内容不变）
  const bashCore = readSource('src/packages/tools-default/bash.ts')
  const plan = read('src/packages/plan/index.ts')
  const schedule = read('src/packages/schedule/index.ts')

  check('契约里有三个新面（scheduled 可缺席）',
    contract.includes('backgroundWorks: BackgroundWorkView[]') &&
      contract.includes('planDirectory: PlanEntryView[]') &&
      contract.includes('scheduled?: ScheduledTaskView[]'),
  )
  check('stopBackground 三处齐（契约 / 协议白名单 / 界面白名单 + 实参规格）', contract.includes('stopBackground(id: string)') && hostMethods.includes("'stopBackground'") && uiMethods.includes("'stopBackground'") && uiMethods.includes('stopBackground: ['))
  // 输出面读口：契约 + 协议白名单 + 界面白名单 + 实参规格，四处齐。
  check('readBackground 四处齐（契约 / 协议白名单 / 界面白名单 + 实参规格）',
    contract.includes('readBackground(id: string)') &&
      hostMethods.includes("'readBackground'") &&
      uiMethods.includes("'readBackground'") &&
      uiMethods.includes('readBackground: ['),
  )
  check('读口契约在服务面（BackgroundWorksService.read）+ 返回形状带 atEnd/丢字字段',
    services.includes('read(id: string): BackgroundOutputView') &&
      contract.includes('BackgroundOutputView') &&
      contract.includes('droppedChars: number') &&
      contract.includes('atEnd: boolean'),
  )
  check('读口走表上的 peek（尾部快照，不动模型的增量读游标）',
    toolsDefault.includes('terminals.peek(id)') && toolsDefault.includes('table.peek(id)') &&
      bashCore.includes('peek(jobId: string') && bashCore.includes('peek(sessionId: string'),
  )
  check('读口归属校验与 stop 同口径（读别家会话的活也拒）',
    toolsDefault.includes('属于别的会话，读不了') && (toolsDefault.match(/读不了/g) ?? []).length >= 2,
  )
  check('backgroundWorks 只出运行中的（作业 + 终端两条都是）', toolsDefault.includes("job.status !== 'running'") && toolsDefault.includes("term.status !== 'running'"))
  check('backgroundWorks 按当前会话筛（owner 对上才出，切会话互不可见）', toolsDefault.includes('job.owner !== sid') && toolsDefault.includes('term.owner !== sid') && toolsDefault.includes('ctx.session.current().meta.id'))
  check('停止也按归属校验（不收别家会话的活）', toolsDefault.includes('属于别的会话'))
  // 起进程的目录跟着**会话**走（第二十六批：进程目录不再是用户眼里的「当前工作区」）
  check('归属在起活时写进记录（JobRecord / TerminalRecord 的 owner）', bashCore.includes('owner?: string') && bashCore.includes('table.open(ctx.sessionId, ctx.cwd)') && bashCore.includes('...(owner === undefined ? {} : { owner })'))
  check('作业完成 / 终端自退都会抖快照', toolsDefault.includes("ctx.emit('dsc/changed')") && toolsDefault.includes('new TerminalTable({ onExit:'))
  check('计划目录读会话账（不扫盘）', plan.includes("state('plans')?.items") && !plan.includes('readdirSync'))
  check('终结时入账（批 / 拒 / 中断都写 plans；待批的不在账里）', plan.includes("proposed.appendState('plans'") && plan.includes('PLAN_HISTORY_LIMIT'))
  check('账按提交时刻倒序（决定隔多久都不乱）', plan.includes('submittedAt') && plan.includes('right.at - left.at'))
  check('工作流区绑的是定点任务（schedule 贡献 scheduled 面）', schedule.includes("ctx.surfaces.register('scheduled'"))
}

console.log('[7] Git 页签（空仓库不报错 + 未跟踪可预览 + 每文件行数 / 就地展开 / 提交对话框的形态钉）')
{
  const desktopDock = read('src/packages/desktop-dock/index.ts')
  // 执行姿势与 porcelain 解析在 core/git-exec.ts（desktop-dock 与 git 插件共用一份：
  // 两处都在读同一个工作区，解析规则不能有两份）。
  const gitExec = read('src/core/git-exec.ts')
  const changes = read('src/packages/ui-files/ui/changes.tsx')

  check(
    'diff 不再硬依赖 HEAD（先问 hasHead，问不到走未暂存 + 已暂存两段）',
    desktopDock.includes('async function hasHead') &&
      desktopDock.includes('async function trackedDiff') &&
      desktopDock.includes("git(cwd, ['diff', '--cached', ...guard, ...tail])"),
  )
  check('porcelain 用 -z（非 ASCII 路径不被 C 引号转义，才点得动）', desktopDock.includes("['status', '--porcelain=v1', '-z']") && gitExec.includes('export function parsePorcelainZ'))
  check('rename / copy 记录后面那条「原路径」要跳过', gitExec.includes("code[0] === 'R' || code[0] === 'C'"))
  check(
    '未跟踪文件按内容合成最小 patch（`--- /dev/null` + 全新增行）',
    desktopDock.includes('function untrackedPreview') &&
      desktopDock.includes("'new file mode 100644'") &&
      desktopDock.includes("'--- /dev/null'") &&
      desktopDock.includes('@@ -0,0 +1,'),
  )
  check('合成不出来的给一句说明（二进制 / 512KB / 空文件 / 目录条目）',
    desktopDock.includes('二进制文件，没有可预览的文本差异') &&
      desktopDock.includes('UNTRACKED_PREVIEW_MAX_BYTES') &&
      desktopDock.includes('空文件，没有内容可看') &&
      desktopDock.includes('未跟踪目录整条收录'),
  )
  check('「全部改动」把未跟踪的合成段并进去（条数里有它们，看不到就像坏了）', desktopDock.includes('const untracked = await untrackedPaths(cwd)') && desktopDock.includes('chunks.push(preview.patch)'))
  check('合成段有上限（40 个文件 / 2MB / 尾斜杠两边都剥）', desktopDock.includes('UNTRACKED_PREVIEW_MAX_FILES') && desktopDock.includes('UNTRACKED_PREVIEW_MAX_TOTAL_BYTES') && desktopDock.includes("replace(/\\/+$/, '')"))
  check('壳显示宿主给的 note（不自作主张说「没有改动」）', changes.includes("note: String(data?.note ?? '')") && changes.includes('props.diff.note') && !changes.includes('未跟踪文件不会出现在 diff 里'))

  // ② 未跟踪行数：逐文件读内容数换行符，与 untrackedPreview 共用一份判定
  check(
    '未跟踪行数：预览与统计共用一份读判定（readUntracked），逐文件数换行符',
    desktopDock.includes('function readUntracked') &&
      desktopDock.includes('function countUntrackedLines') &&
      desktopDock.includes("read.text.split('\\n').length - 1") &&
      desktopDock.includes('GIT_UNTRACKED_STAT_MAX_BYTES') &&
      desktopDock.includes('GIT_UNTRACKED_STAT_CONCURRENCY'),
  )
  check(
    '未跟踪行数口径：1MiB 上限 / 含 NUL 记 0 / removed 恒 0',
    desktopDock.includes('const GIT_UNTRACKED_STAT_MAX_BYTES = 1024 * 1024') &&
      desktopDock.includes("stats.set(path, countUntrackedLines(cwd, path))") &&
      desktopDock.includes('untrackedStats[path] = { added, removed: 0 }'),
  )
  check(
    '统计口径过滤：0 增 0 删的未跟踪项出列、目录折叠条目保留',
    desktopDock.includes("if (added === 0 && !path.endsWith('/')) continue"),
  )
  check(
    'git-status 的 stats 档给每文件增删（staged/unstaged/untracked 三张表）',
    desktopDock.includes('stagedStats') &&
      desktopDock.includes('unstagedStats') &&
      desktopDock.includes('untrackedStats') &&
      desktopDock.includes('workspaceNumstat(prefix, stagedNumstat)'),
  )
  check(
    '② 增删总计分档：tracked 走 numstat、未跟踪逐文件计入',
    desktopDock.includes("git(cwd, ['diff', '--cached', '--numstat', '-z'])") &&
      desktopDock.includes("git(cwd, ['diff', '--numstat', '-z'])") &&
      desktopDock.includes('await untrackedLineStats(cwd, untrackedRepo)'),
  )

  // ③ 路径基准：show-prefix rebase + 只列 cwd 之内
  check(
    '③ 读 show-prefix、把仓库根相对路径 rebase 到 cwd 相对',
    gitExec.includes("['rev-parse', '--show-prefix']") && gitExec.includes('export function toWorkspacePath'),
  )
  check(
    '③ 工作目录之外的变更整条过滤（status 与 numstat 都过一遍）',
    desktopDock.includes('工作目录之外的变更整条不列') && desktopDock.includes('if (path === null) continue'),
  )
  check(
    '③ 「全部改动」的 diff 也限定在 cwd 子树（pathspec 用 `.`）',
    desktopDock.includes("const tail = ['--', file ?? '.']"),
  )

  // ⑤ 每文件行数 + 就地展开 + 提交对话框（走既有审批）
  check(
    '⑤ 文件行尾带 +N/−N',
    changes.includes('git-file-counts') && changes.includes('changes-added') && changes.includes('changes-removed'),
  )
  check(
    '⑤ 点文件行在右侧栏开文件预览页签（改动挂成页签里的「改动」视图）',
    changes.includes("onOpenFile={(file) => openFileView('untracked', file)}") &&
      changes.includes('setDockFileView({') &&
      changes.includes("'git-diff', payload"),
  )
  check('⑤ 不再就地展开 diff（GitGroup 里没有 GitDiffView）', !/isOpen \? \(\s*<GitDiffView/.test(changes))
  check(
    '⑤ 已暂存组开预览也走 staged 段（git-diff 带 staged:true）',
    changes.includes("group === 'staged' ? { file: relative, staged: true }"),
  )
  check(
    '⑤ 提交对话框：列将提交的文件（staged 恒选 + 可选 unstaged），提交仍走 git-commit 审批',
    changes.includes('function CommitDialog') &&
      changes.includes("t('files.commit.include'") &&
      changes.includes("['git-commit', payload]"),
  )
  check(
    '⑤ 宿主 git-commit 带 paths：先暂存勾选路径再提交（同一张审批卡）',
    desktopDock.includes("git(cwd, ['add', '--', ...paths])"),
  )
}

console.log('[8] 工具卡补丁视图（读 / 写 / 改三类分流）')
{
  const dockModel = read('src/packages/ui-dockkit/ui/dock-model.ts')
  const dockState = read('src/packages/ui-dockkit/ui/dock-state.ts')
  const patchSources = read('src/packages/ui-dockkit/ui/patch-sources.ts')
  const dock = read('src/packages/ui-dockkit/ui/dock.tsx')
  const factory = read(UI + '/tool-card/factory.tsx')
  const preview = read('src/packages/ui-preview/ui/ui.tsx')
  const contract = readContractSource()
  const adapter = read('src/adapter/transcript.ts')

  // ── 契约 / 宿主：逐刀改动按 callId 缝回工具卡（补丁视图的数据源）──
  check('契约：ToolCallView 带本刀实际改动 change', /ToolCallView[\s\S]{0,2000}?change\?: ChangedFileView/.test(contract))
  check('宿主：tool/changes 把改动缝回对应工具卡（call.change）', adapter.includes('call: { ...owner.call, change: event.change }'))

  // ── dock：patch 是独立一种页签 kind（与 preview 分开）──
  check('patch 是独立页签 kind（DockTabKind 里单列 patch）', /DockTabKind =[\s\S]{0,900}?'patch'/.test(dockModel))
  check('模型：openPatch reducer（同路径去重 = 聚焦）', dockModel.includes('export function openPatch(surface: DockSurface, path: string)'))
  check('模型：存档解析认得 patch 页签（只存路径）', dockModel.includes("entry.kind === 'patch'") && dockModel.includes("tabs.push({ id: entry.id, kind: 'patch', path: entry.path })"))
  check('chip：patch 用文件彩色图标（走 preview 同一分支）', dock.includes("props.tab.kind === 'preview' || props.tab.kind === 'patch'"))

  // ── 补丁快照表：按**页签 id** 记（P0-11：按路径记会让关掉再开的同文件页签捡到上一刀的 hunks）──
  check(
    '补丁源是独立纯模块，导出五个口（记 / 读 / 忘一张 / 清死页签 / 订阅）',
    patchSources.includes('export function rememberPatch(tabId: string, patch: ChangedFileView)') &&
      patchSources.includes('export function patchOf(tabId: string): ChangedFileView | null') &&
      patchSources.includes('export function forgetPatch(tabId: string)') &&
      patchSources.includes('export function forgetDeadPatches(liveTabIds: Iterable<string>): void') &&
      patchSources.includes('export function subscribePatches(listener: () => void)'),
    'patch-sources.ts 的导出面变了：dock-state 与预览插件都按这五个名字接，少一个就是编译错或静默掉一条清理路径',
  )
  check(
    '补丁源表按页签 id 存（不是按路径的 Map）',
    patchSources.includes('const patches = new Map<string, ChangedFileView>()') && !patchSources.includes('patchSources = new Map'),
    '快照表还是按路径键的话，关掉补丁页签再开同一文件会显示上一刀的 diff（P0-11）',
  )
  check(
    '清死页签以全量布局为存活凭据（forgetDeadPatches 收 id 集合，dock-state 的 liveTabIds 扫全部会话）',
    patchSources.includes('export function forgetDeadPatches(liveTabIds: Iterable<string>): void') &&
      patchSources.includes('const live = new Set(liveTabIds)') &&
      /function liveTabIds\(\): Set<string>[\s\S]{0,400}?for \(const one of Object\.values\(surfaces\)\) collect\(one\)/.test(dockState) &&
      /for \(const pane of one\.panes\) for \(const tab of pane\.tabs\) live\.add\(tab\.id\)/.test(dockState),
    '存活集合的来源漂了：只按当前会话布局算的话，切走再切回，那个会话的补丁页签快照已被清掉，只能看到「补丁已过期」',
  )

  // ── dock-state：两个入口都是「先算布局、按结果布局里的页签 id 记快照」──
  check(
    'dock-state 从 patch-sources 取五个口（rememberPatch / patchOf / forgetPatch / forgetDeadPatches / subscribePatches）',
    dockState.includes("import { forgetDeadPatches, forgetPatch, patchOf, rememberPatch, subscribePatches } from './patch-sources'"),
    'dock-state 没接上 patch-sources：快照表与布局各活各的，清理与读取都对不上',
  )
  check(
    '单一入口：setDockPreview 带 patch 就在 mutate 里先 modelOpenPatch、再按结果布局取 tab id 记快照',
    dockState.includes('patch?: ChangedFileView') &&
      /setDockPreview[\s\S]{0,900}?const next = modelSetExpanded\(modelOpenPatch\(s, target\.path\), true\)[\s\S]{0,400}?const tabId = tabIdOf\(next, 'patch', target\.path\)[\s\S]{0,200}?rememberPatch\(tabId, patch\)/.test(
        dockState,
      ),
    'setDockPreview 没在同一个 mutate 里按新布局的页签 id 记快照：快照会挂到别的页签上，或者干脆没挂上',
  )
  check(
    '文件视图入口：setDockFileView 同样先 modelOpenPreview、再按 tab id 记快照',
    /export function setDockFileView[\s\S]{0,700}?const next = modelSetExpanded\(modelOpenPreview\(s, target\.path\), true\)[\s\S]{0,400}?const tabId = tabIdOf\(next, 'preview', target\.path\)[\s\S]{0,200}?rememberPatch\(tabId, patch\)/.test(
      dockState,
    ),
    'setDockFileView 还按路径记快照的话，「改动 / 预览」开关会读到别的页签的 hunks',
  )
  check(
    '预览页签：有补丁源时头部给「改动 / 预览」切换（按页签 id 读）',
    preview.includes('useDockPatchSource(tabId)') && preview.includes("t('preview.patchView.toPatch')"),
    '预览页签没按 tabId 读快照，或者头部切换入口被删了',
  )
  check(
    '补丁源只在内存（hunks 不落盘，重启给「已过期」说明）',
    dockState.includes('export function useDockPatchSource(tabId: string): ChangedFileView | null') &&
      dockState.includes('() => patchOf(tabId)') &&
      dockState.includes('() => null'),
    'useDockPatchSource 的服务端快照不给 null 的话，重启后补丁页签会抛而不是显示「已过期」',
  )
  check(
    '布局每次变更后清死页签（mutate / setDockSession / pruneDockKind 三处）',
    (dockState.match(/forgetDeadPatches\(/g) ?? []).length === 3,
    `forgetDeadPatches 调用次数 ${(dockState.match(/forgetDeadPatches\(/g) ?? []).length}：mutate / setDockSession / pruneDockKind 各一处，缺一处就有页签快照留在表里`,
  )
  check(
    '预览页签体把页签 id 传给预览本体（PreviewBody 按 tab.id 读快照）',
    preview.includes('<PreviewBody tabId={tab.id} path={path} cwd={cwd ?? \'\'} />'),
    'PreviewBody 没拿到 tab.id 就读不到快照，「改动 / 预览」开关永远只有预览一面',
  )

  // ── 工具卡：edit/write 传 patch，read 传 path；挡冒泡不折卡 ──
  // 2026-11-11：可点路径的外壳（类名 + `data-tc-*` + 悬停提示）抽到 `tool-card/path-button.tsx`，
  // 因为检索卡的命中文件列表要的是同一个外壳、但点击语义不同（卡体里没有冒泡要挡）。
  // 断言跟着代码走、判据一条没少：分流那颗三元仍在 factory（行为），属性在共用外壳（标记）。
  const pathButton = read(UI + '/tool-card/path-button.tsx')
  check('chip 分流：edit/write 开补丁视图、read 开文件当前内容', pathButton.includes('data-tc-source={opensPatch ? \'patch\' : \'file\'}') && factory.includes('setDockPreview(opensPatch ? { path: absPath, cwd, patch } : { path: absPath, cwd })'))
  check('chip 数据来自工具卡自己的 change（或进行中推演的 intended）', factory.includes('intended?.file ?? change ?? null') && factory.includes('change={call.change ?? null}'))
  check('chip 挡冒泡（鼠标 + 键盘两路）', /onClick=\{\(event\) => \{\s*event\.stopPropagation\(\)\s*setDockPreview/.test(factory) && factory.includes('event.stopPropagation()'))

  // ── preview 插件：patch 页签渲染 unified diff + 「打开原文件」──
  check('preview 插件报名 patch 页签', /registerDockTab\(\{\s*kind: 'patch'/.test(preview))
  check('patch 页签用既有 DiffRows 渲染（不引新依赖）', preview.includes('<DiffRows hunks={source.hunks} path={path} />'))
  check('patch 页签不再读盘：走 useDockPatchSource 拿快照（按 tab.id）', preview.includes('const source = useDockPatchSource(tab.id)') && !/PatchTab[\s\S]{0,800}?fs-read/.test(preview))
  check(
    '补丁视图另给「打开原文件」出口（开的是当前内容预览）',
    preview.includes("t('preview.patch.openTip')") && preview.includes('onClick={() => setDockPreview({ path })}'),
    '补丁页签少了「打开原文件」这个出口：用户看到 diff 之后没法一键跳到渲染后的当前内容',
  )
}

console.log('[9] 面板的落点与宽度锚（落点看页签行，宽度看正文区）')
{
  const statusPanel = read('src/packages/ui-status/ui/ui.tsx')
  const app = read('src/packages/ui-layout/ui/app.tsx')
  const shellCss = read('src/packages/ui-renderer/ui/styles/styles.css')

  // 空会话态里 `.chat-wrap` 只有内容高、还被上下 auto 边距推着居中：把面板锚在它上面的话，
  // 收起态的胶囊与展开态的面板会落在**版心**而不是正文区（0.6.67 用户报障的位置）。
  // 2026-11-02 起宿主解析是两段：先找顶栏页签行（默认落点），找不到才回落正文区。
  check(
    '落点常量在：顶栏页签行是默认落点',
    statusPanel.includes("const TOPBAR_TABS_SELECTOR = '.topbar .tabs'"),
  )
  check(
    '宿主解析两段：querySelector(页签行) 优先、closest(正文区) 兜底',
    statusPanel.includes('document.querySelector(TOPBAR_TABS_SELECTOR)') && statusPanel.includes('node?.closest(THREAD_AREA_SELECTOR)'),
  )
  check(
    '不再优先 portal 到输入框上方（COMPOSER_STATUS_SELECTOR / data-composer-status-host 都撤掉）',
    !statusPanel.includes('COMPOSER_STATUS_SELECTOR') &&
      !statusPanel.includes('composerHost') &&
      !app.includes('data-composer-status-host') &&
      !app.includes('composer-status-host') &&
      !shellCss.includes('.composer-status-host'),
  )
  // 宽度裁决与落点分开：胶囊挪到页签行之后，自动档的 1280px 仍然量正文区，
  // 否则「挪个位置」顺手把自动档的行为也改了。
  check(
    '宽度裁决量的是正文区（area）而不是 portal 宿主',
    statusPanel.includes('const [area, setArea] = useState<HTMLElement | null>(null)') &&
      statusPanel.includes('if (area === null) return undefined') &&
      statusPanel.includes('const measure = (): void => setAvail(element.clientWidth)') &&
      statusPanel.includes('observer.observe(element)'),
  )
  check('面板不再把 .chat-wrap 当定位父级', !statusPanel.includes("closest('.chat-wrap')") && !statusPanel.includes("querySelector('.chat-wrap')"))
  check('壳把锚点打在正文区那两态上（thread-main / thread-main-empty 是同一元素）', app.includes('data-thread-area=""'))
  check('锚点自带 position: relative（绝对定位浮层要的定位父级）', /\[data-thread-area\] \{[^}]*position: relative/.test(shellCss))
}

console.log('[10] 右上角的层序与「更多打开方式」的收起时机')
{
  const shellCss = read('src/packages/ui-renderer/ui/styles/styles.css')
  const sessions = read('src/packages/ui-sessions/ui/ui.tsx')
  const primitives = read('src/packages/ui-primitives/ui/icons-workspace.tsx')
  const barrel = read('src/packages/ui-primitives/ui/index.ts')

  // 胶囊（.sp-host）与菜单（.row-menu / .menu-backdrop）原先同为 40：同层时谁赢看 DOM 顺序，
  // 而胶囊挂在正文区、在 DOM 里比顶栏更靠后——于是顶栏「更多打开方式」的下拉被它压住两行
  // （2026-10-25 用户截图）。胶囊低一档之后，菜单与遮罩都稳稳在它上面。
  check(
    '胶囊低菜单一档（calc(--dsc-z-menu - 1)）',
    /\.sp-host \{[^}]*z-index: calc\(var\(--dsc-z-menu\) - 1\)/.test(shellCss),
  )
  check('负向：胶囊不再与菜单同层（同层就回到按 DOM 顺序压）', !/\.sp-host \{[^}]*z-index: var\(--dsc-z-menu\);/.test(shellCss))

  // 收起时机：原来只挂一张 .menu-backdrop。它跟胶囊同层，点胶囊不收起；而且它会把顶栏
  // 其他按钮的点击一起吞掉（点插件钮只收菜单、页面不动）。改成组外 pointerdown + Esc。
  const groupStart = sessions.indexOf('function WorkspaceOpenGroup')
  const groupSrc = sessions.slice(groupStart, groupStart + 6000)
  check('这一组在源码里定位到了', groupStart > 0 && groupSrc.includes('ws-open-menu'))
  check('按下别处就收起（捕获阶段 pointerdown）', groupSrc.includes("document.addEventListener('pointerdown', onPointerDown, true)"))
  check('Esc 也收起', groupSrc.includes("onKeyDown") && groupSrc.includes("event.key === 'Escape'"))
  check('只在点到组外时收起（组内点击不误关）', groupSrc.includes('groupRef.current?.contains(event.target) === true'))
  check('不再用遮罩接点击（遮罩会吞掉顶栏其他按钮）', !groupSrc.includes('className="menu-backdrop"'))

  // 视觉收敛：顶栏主钮与菜单四条统一用线性图标；彩色文件夹只留给侧栏当前工作区。
  for (const name of ['IconTerminal', 'IconFolderOpen', 'IconCode', 'IconCopy']) {
    check(`菜单项用线性图标 ${name}`, groupSrc.includes(`<${name} size={15} />`))
  }
  check('主钮用线性文件夹（16px）', groupSrc.includes('<IconFolderOpen size={16} />'))
  check('负向：主钮不再用彩色文件夹', !groupSrc.includes('<IconFolderOpenColor size={16} />'))
  const activeIconBlock = sessions.slice(
    sessions.indexOf('className="folder-icon"'),
    sessions.indexOf('className="folder-chevron"'),
  )
  check(
    '侧栏只给当前工作区上色（group.cwd === activeCwd + 开/合两态）',
    activeIconBlock.includes('group.cwd === activeCwd ?') &&
      activeIconBlock.includes('<IconFolderOpenColor size={15} /> : <IconFolderColor size={15} />'),
  )
  check(
    '其余工作区用线性文件夹 IconFolder / IconFolderOpen',
    activeIconBlock.includes('<IconFolderOpen size={15} />') &&
      activeIconBlock.includes('<IconFolder size={15} />'),
  )
  check('彩色图标自成一模块并从基元库转出（@dsc/ui 经 export * 拿得到）', barrel.includes("export * from './icons-workspace'") && primitives.includes('export function IconFolderColor'))
  check(
    '颜色写死 #RRGGBB（读对象本身的颜色，不跟主题跳色）',
    primitives.includes("const FOLDER_FRONT = '#F3B44C'") && primitives.includes("const VSCODE = '#2C9CE6'"),
  )
  check('尺寸经 iconSizeStyle 挂 --dsc-icon-size（按钮倍率认它）', primitives.includes('iconSizeStyle(size)') && read('src/packages/ui-primitives/ui/icons.tsx').includes('export function iconSizeStyle'))
}
console.log('[11] 状态胶囊的落点与拖动')
{
  const statusPanel = read('src/packages/ui-status/ui/ui.tsx')
  const shellCss = read('src/packages/ui-renderer/ui/styles/styles.css')

  // 2026-11-02 用户截图：收起态的胶囊正好压在消息流第一行（思考 · 进行中）上。默认落点
  // 挪到顶栏页签行右端——那一行右侧本来就是空的。这两条钉住「默认落点在页签行」这件事：
  // 掉了就说明有人把 CSS 改回正文区右上角，截图那种遮挡会跟着回来。
  check(
    '默认落点是页签行（.topbar .tabs .sp-host 且 top: 1px / right: 0）',
    /\.topbar \.tabs \.sp-host \{[^}]*top: 1px[^}]*right: 0/.test(shellCss),
  )
  check(
    '页签行自己是定位父级（position: relative）',
    /\.topbar \.tabs \{[^}]*position: relative/.test(shellCss),
  )

  // 位置要记住：存档键与两个阈值是行为契约（改数字就是改手感），得有人明确拍板才动。
  check('位置存档键 dsc.statusPanel.pos', statusPanel.includes("const POS_KEY = 'dsc.statusPanel.pos'"))
  check('拖动阈值 DRAG_SLOP = 4（位移不到 4px 算点击）', statusPanel.includes('const DRAG_SLOP = 4'))
  check('吸附阈值 SNAP_BACK_PX = 24（离默认点 24px 内松手复位）', statusPanel.includes('const SNAP_BACK_PX = 24'))
  check('拖动留白 DRAG_MARGIN = 8（不顶容器边）', statusPanel.includes('const DRAG_MARGIN = 8'))

  // 拖动用 Pointer Capture 攥住指针（拖出窗口外再回来还接着拖）；拖动期给宿主打标记，
  // CSS 靠这个属性换手形、临时抬层级。
  check(
    '拖动用 setPointerCapture 攥住指针',
    statusPanel.includes('setPointerCapture(event.pointerId)') && statusPanel.includes('releasePointerCapture(event.pointerId)'),
  )
  check(
    '拖动期给 .sp-host 打 data-dragging',
    statusPanel.includes("setAttribute('data-dragging', '1')") && statusPanel.includes("removeAttribute('data-dragging')"),
  )

  // 移动里按帧合并、直接写 DOM：面板每秒有一次时钟重渲染，移动里 setState 就是每次指针
  // 移动触发一次整棵树重渲染（拖拽条那几个把手早就是这么干的，照抄）。
  const moveStart = statusPanel.indexOf('const onMiniPointerMove = useCallback')
  const moveEnd = statusPanel.indexOf('const onMiniPointerUp = useCallback', moveStart)
  const moveSrc = moveStart < 0 || moveEnd < 0 ? '' : statusPanel.slice(moveStart, moveEnd)
  check('移动里按帧合并（requestAnimationFrame）', moveSrc.includes('requestAnimationFrame'))
  check('移动里直接写 host.style.transform', moveSrc.includes('style.transform = `translate3d('))
  check('负向：移动里不 setPos（每帧 setState 会重渲染整棵面板）', moveStart > 0 && !moveSrc.includes('setPos('))

  // 拖不出可见范围：按下时算一次区间，容器是 `.main`（兜底正文区），内缩 DRAG_MARGIN。
  // `applied` 传的是「此刻已生效的位移」，量到的矩形减掉它就是基准位置。
  check(
    '拖动范围有夹取（getBoundingClientRect + DRAG_MARGIN）',
    statusPanel.includes('function dragBounds(') &&
      statusPanel.includes("hostEl.closest('.main')") &&
      statusPanel.includes('DRAG_MARGIN - left') &&
      statusPanel.includes('frame.right - DRAG_MARGIN'),
  )
  check(
    '区间反了退化成 min（容器比胶囊还窄时不把胶囊甩出去）',
    statusPanel.includes('return min > max ? min : Math.min(Math.max(value, min), max)'),
  )

  // 拖动结束时浏览器还会补一次 click：不吞掉的话「拖一下」就变成「拖完弹开面板」。
  check(
    '拖动后吞掉那次 click（抑制标记，用完就清）',
    statusPanel.includes('suppressClickRef.current = true') &&
      statusPanel.includes('if (suppressClickRef.current)') &&
      statusPanel.includes('suppressClickRef.current = false'),
  )
  check('没拖动时仍然是「点一下展开」（onClick 里 chooseMode(panel)）', /onClick=\{\(\) => \{[\s\S]{0,300}?chooseMode\('panel'\)/.test(statusPanel))
  check('位移一律照写（0 也写，拖动与状态不给两套代码）', statusPanel.includes('transform: `translate3d(${String(pos.x)}px, ${String(pos.y)}px, 0)`'))

  // 拖动时是临时抬层级，基础层级必须仍是「低菜单一档」（2026-10-25 那条修过，别被顺手改掉）。
  check('负向：.sp-host 基础 z-index 仍是 calc(--dsc-z-menu - 1)', /\.sp-host \{[^}]*z-index: calc\(var\(--dsc-z-menu\) - 1\)/.test(shellCss))
  check('拖动时才抬到菜单层之上（data-dragging 那一档）', /\.sp-host\[data-dragging\] \{[^}]*z-index: calc\(var\(--dsc-z-menu\) \+ 1\)/.test(shellCss))
  check('胶囊的手形：常态 grab、拖动期 grabbing', /\.sp-mini \{[^}]*cursor: grab/.test(shellCss) && /\.sp-host\[data-dragging\] \.sp-mini \{[^}]*cursor: grabbing/.test(shellCss))
  check('触屏能拖（.sp-mini 带 touch-action: none）', /\.sp-mini \{[^}]*touch-action: none/.test(shellCss))

  // 2026-12-20 用户反馈：状态胶囊与展开面板补液体玻璃，档位同浮层菜单
  // （--dsc-glass-popover + blur 24 + saturate 1.4 + 边缘/阴影/顶部内高光）。
  const spGlass = /\.sp::before \{([^}]*)\}/.exec(shellCss)?.[1] ?? ''
  check('胶囊/面板玻璃面在 ::before（popover + blur 24 + saturate 1.4）', spGlass.includes('background: var(--dsc-glass-popover);') && spGlass.includes('backdrop-filter: blur(var(--dsc-glass-blur-pop, 24px)) saturate(1.4);') && spGlass.includes('-webkit-backdrop-filter: blur(var(--dsc-glass-blur-pop, 24px)) saturate(1.4);'))
  check('玻璃面沿用圆角与顶部内高光，压到内容之下（z-index -1）', spGlass.includes('border-radius: inherit;') && spGlass.includes('box-shadow: inset 0 1px 0 var(--dsc-glass-highlight);') && spGlass.includes('z-index: -1;') && spGlass.includes('pointer-events: none;'))
  check('胶囊壳走玻璃边缘/阴影并 isolation 隔离', /\.sp \{[\s\S]*?background: transparent;[\s\S]*?border: 1px solid var\(--dsc-glass-edge\);[\s\S]*?box-shadow: var\(--dsc-glass-shadow\);[\s\S]*?isolation: isolate;/.test(shellCss))
  const spShell = /\n\.sp \{([\s\S]*?)\n\}/.exec(shellCss)?.[1] ?? ''
  check('负向：.sp 不直接挂 backdrop-filter（fixed 的 .sp-mask 不被锁进胶囊）', spShell !== '' && !/backdrop-filter/.test(spShell))
}

console.log('[13] 面板搬进页签行之后，页签行的样式不许漏进面板')
{
  const shellCss = read('src/packages/ui-renderer/ui/styles/styles.css')
  const viewsCss = read('src/packages/ui-renderer/ui/styles/legacy/views.css')

  // 2026-11-02 报障：展开面板右上角的两颗图标钮只剩两个灰点。原因是面板整个浮层挂在
  // `.topbar .tabs` 里，而页签行有一条后代选择器 `.topbar .tabs button { padding: 0 10px;
  // font-size: 14px; ... }`——特异度（0,2,1）压过面板自己的 `.sp-icon-btn`（0,1,0），
  // 22px 的盒子被左右各 10px 内边距吃掉，内容区只剩 2px，13px 的图标被 flex 压成一条竖线。
  // 口径：页签行只认**直连子级**（页签本身就是 `.tabs` 的直接子元素，见 app.tsx），
  // 面板这棵子树从此不受影响。
  check(
    '页签行的按钮规则只吃直连子级（.topbar .tabs > button）',
    viewsCss.includes('.topbar .tabs > button {') &&
      viewsCss.includes('.topbar .tabs > button:hover') &&
      viewsCss.includes('.topbar .tabs > button.on'),
  )
  check(
    '负向：页签行不再用后代选择器点按钮（会把内边距/字号灌进面板）',
    !/\.topbar \.tabs button\b/.test(viewsCss) && !/\.topbar \.tabs button\b/.test(shellCss),
  )
  // 尺寸归面板自己：22px 的盒 + padding 0，图标才有 13px 的画布。
  check(
    '图标钮的尺寸还在（22px 盒、padding 0，图标才画得下）',
    /\.sp-icon-btn \{[^}]*height: 22px[^}]*padding: 0[^}]*width: 22px/.test(shellCss),
  )
}

if (failures === 0) {
  console.log('\n全部通过')
} else {
  console.log(`\n${failures} 项失败`)
}
process.exit(failures === 0 ? 0 : 1)
