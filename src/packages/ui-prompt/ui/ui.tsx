/**
 * 等待用户决定的三种卡：审批卡、计划审阅卡、提问卡。
 *
 * 这三张卡在旧界面里是输入区这个纵向容器里输入框**上方**的兄弟节点，谁在上谁在下由一个
 * 次序决定。搬进界面壳后它们仍是同一个位置——`shell.composer` 槽，次序改由注册时的 `order`
 * 表达（本插件 10，输入框 50，排队条 60），于是「卡在上、输入框在中、排队条在后」这条旧
 * 布局关系不必由壳硬编码。
 *
 * 样式一行都不新写：class 名逐字照抄旧实现（`desktop/src/renderer/ApprovalCard.tsx` 与
 * `TaskDock.tsx` 的 PlanReview / AskCard 两段），规则体在 `src/packages/ui-renderer/ui/styles/legacy/views.css`
 * 里现成（行号同旧 `desktop/src/renderer/styles.css`）：审批卡 1955 起、内嵌差异 2028 起、
 * 四颗按钮与 `.btn-ghost`/`.btn-primary` 2098 起、计划卡 6632 起、提问卡 6698 起
 * （底栏与翻页器在 7997 起的补充段）、拒绝反馈框 9985、差异行 9762 起。
 * 本文件用到的 class 只有两个不在那份旧样式表里，而且都**不是我新造的**：
 * 交回宿主的失败提示用 `.shell-composer-fault`（`src/packages/ui-renderer/ui/styles/styles.css:179`），
 * 卡片渲染崩溃用 `.slot-crash`（`src/packages/ui-renderer/ui/styles/styles.css:25`）。
 *
 * 数据一律从宿主快照的 `surfaces` 里取（`pendingApproval` / `pendingPlan` /
 * `pendingQuestion`），销掉它们只走界面通道的三个方法（`answerApproval` / `answerPlan` /
 * `answerQuestion`）。**权限模式不给改**：`setPolicy` 不在界面通道的白名单里
 * （`src/core/ui-methods.ts` 那张表里没有它），所以卡片只把「现在是哪一档」写出来，不画控件。
 *
 * @module dsc-ui-shell/plugins/prompt
 */
// React 的合成键盘事件改名引入：本文件同时要用 DOM 的 `KeyboardEvent`（window 级监听，
// 那是原生事件），两个同名类型撞在一起时，别名比在每处写 `globalThis.KeyboardEvent` 清楚。
import {
  Component,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import {
  ACTIONS_SERVICE,
  DockTransition,
  MarkdownView,
  KNOWN_TOOLS,
  createT,
  defineUiPlugin,
  useHostChannel,
  useHostSelector,
  useService,
  IconChevronDown,
  IconChevronRight,
  type ActionsHandle,
  type ApprovalAnswer,
  type ApprovalPolicy,
  type ApprovalRequestView,
  type AskOptionView,
  type AskUserView,
  type CollaborationMode,
  type DiffHunkView,
  type HostSnapshot,
  type ModeSurface,
  type PlanDecision,
  type PlanView,
  type PolicySurface,
  type SessionSummary,
  type TierOption,
  type UiAction,
} from '@dsc/ui'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
// 构建时 JSON 直接内联进 `client.js`，运行期不需要宿主下发文件。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

export default defineUiPlugin({
  name: t('plugin.name'),
  apply(ui) {
    // order 10：三张卡都排在输入框上方（composer.box 是 50、composer.queue 是 60）。
    ui.slots.register('shell.composer', { id: 'prompt.cards', order: 10 }, PromptCards)
  },
})

/**
 * 槽条目本体：三张卡按「审批 → 计划 → 提问」的固定次序排。
 *
 * 三张卡都没挂起时返回 `null` 而不是一个空外壳：`.composer-zone` 是 flex 列、子节点带内距，
 * 挂一个空 div 会在输入框上方白顶出一条间距，让用户以为输入框跳了一下。
 */
function PromptCards(): ReactNode {
  const approval = useHostSelector(readApproval, sameContent)
  const plan = useHostSelector(readPlan, sameContent)
  const question = useHostSelector(readQuestion, sameContent)
  // 脏数据 / 空题在 askItems 里被过滤成 0 题：此时不能挂空 wrapper（旧测试与视觉都要求整块不占位）。
  const hasQuestion = question !== null && askItems(question).length > 0
  // 审批 / 计划 / 提问挂起时登记到命令面板：用户按 Ctrl+K 就能看到「等待处理」一组，
  // 回车直接滚到并聚焦对应卡片——三张卡散在输入框上方，长会话里不必自己找。
  const actions = useService<ActionsHandle>(ACTIONS_SERVICE)
  const pendingActions = useMemo<UiAction[]>(() => {
    const list: UiAction[] = []
    const focusCard = (kind: 'approval' | 'plan' | 'ask'): void => {
      const node = document.querySelector<HTMLElement>(`[data-pending-card="${kind}"]`)
      if (node === null) return
      node.scrollIntoView({ block: 'center' })
      // 按卡片类型选默认焦点：提问卡落到输入框/选项（折叠时先展开再聚焦），审批卡
      // 绝不默认落到「允许」按钮（优先拒绝/差异按钮，没有就聚焦容器），计划卡落到操作区。
      if (kind === 'ask') {
        const panel = node.querySelector<HTMLElement>('.ask-panel')
        if (panel !== null && panel.hasAttribute('hidden')) {
          const fold = node.querySelector<HTMLButtonElement>('.ask-fold:not([disabled])')
          if (fold !== null) {
            fold.click()
            setTimeout(() => {
              const opened = node.querySelector<HTMLElement>('.ask-panel:not([hidden])')
              const next =
                opened?.querySelector<HTMLElement>(
                  '.ask-input:not([disabled]), input:not([disabled]), textarea:not([disabled]), .ask-option:not([disabled])',
                ) ?? fold
              next.focus({ preventScroll: true })
            }, 0)
            return
          }
        }
        const target =
          panel?.querySelector<HTMLElement>(
            '.ask-input:not([disabled]), input:not([disabled]), textarea:not([disabled]), .ask-option:not([disabled])',
          ) ?? node
        ;(target ?? node).focus({ preventScroll: true })
        return
      }
      if (kind === 'approval') {
        const target =
          node.querySelector<HTMLElement>('.approval-actions button.danger:not([disabled])') ??
          node.querySelector<HTMLElement>('.approval-diff-toggle:not([disabled])') ??
          node
        if (target === node && node.tabIndex < 0) node.tabIndex = -1
        target.focus({ preventScroll: true })
        return
      }
      const target =
        node.querySelector<HTMLElement>('.plan-foot button:not([disabled])') ??
        node.querySelector<HTMLElement>('button:not([disabled]), textarea, input, [tabindex="0"]') ??
        node
      if (target === node && node.tabIndex < 0) node.tabIndex = -1
      target.focus({ preventScroll: true })
    }
    if (approval !== null) {
      list.push({
        id: 'prompt.pending.approval',
        label: t('palette.pending.approval'),
        hint: t('palette.pending.approvalHint', { tool: approval.meaning ?? approval.toolName }),
        group: t('palette.pending.group'),
        keywords: ['approval', '审批', 'pending', '等待', '确认'], // i18n-keep 搜索关键词
        run: () => {
          focusCard('approval')
        },
      })
    }
    if (plan !== null) {
      list.push({
        id: 'prompt.pending.plan',
        label: t('palette.pending.plan'),
        hint: t('palette.pending.planHint', { title: plan.title }),
        group: t('palette.pending.group'),
        keywords: ['plan', '计划', 'pending', '等待', '审阅'], // i18n-keep 搜索关键词
        run: () => {
          focusCard('plan')
        },
      })
    }
    if (hasQuestion && question !== null) {
      const first = askItems(question)[0]
      list.push({
        id: 'prompt.pending.ask',
        label: t('palette.pending.ask'),
        hint: t('palette.pending.askHint', { question: first?.question ?? '' }),
        group: t('palette.pending.group'),
        keywords: ['ask', 'question', '提问', '回答', 'pending', '等待'], // i18n-keep 搜索关键词
        run: () => {
          focusCard('ask')
        },
      })
    }
    return list
  }, [approval, plan, question, hasQuestion])
  useEffect(() => {
    if (actions === undefined || pendingActions.length === 0) return undefined
    return actions.register('prompt', pendingActions)
  }, [actions, pendingActions])
  // 不在三张都空时提前 return null：每张卡各自包在 DockTransition 里，
  // show 翻 false 后还要留着最后一帧播 180ms 退场；提前卸载会把退场动画掐掉。
  return (
    <>
      <DockTransition show={approval !== null}>
        {approval === null ? null : (
          // key 跟着请求 id 走：挂起的请求换了（上一张答完、下一张顶上来）就整块重挂，
          // 「差异展开没展开」「上一次交失败的原因」这些本地状态自然归零，不会串到新卡上。
          <CardBoundary key={`approval:${approval.id}`} label={t('card.approval')}>
            <ApprovalCard request={approval} />
          </CardBoundary>
        )}
      </DockTransition>
      <DockTransition show={plan !== null}>
        {plan === null ? null : (
          // 同旧界面：计划换了文件就重挂，拒绝框里没提交的反馈不留给下一份计划。
          <CardBoundary key={`plan:${plan.file}`} label={t('card.plan')}>
            <PlanReview plan={plan} />
          </CardBoundary>
        )}
      </DockTransition>
      <DockTransition show={hasQuestion}>
        {!hasQuestion || question === null ? null : (
          <CardBoundary key={`ask:${question.id}`} label={t('card.ask')}>
            <AskCard question={question} />
          </CardBoundary>
        )}
      </DockTransition>
    </>
  )
}

/* ────────────────────────────── 快照读取 ────────────────────────────── */

/** 快照里的一块 surfaces；不是对象就当没有（帧是宿主拼的，这里只做形状检查）。 */
function surfacesOf(snapshot: HostSnapshot | null): Record<string, unknown> | null {
  const value = snapshot?.['surfaces']
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/** 快照里的 status 那一片；取不到给 null。 */
function statusOf(snapshot: HostSnapshot | null): Record<string, unknown> | null {
  const value = snapshot?.['status']
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

/**
 * 挂起的审批请求。
 *
 * 为什么只挡「不是对象」这一种：壳与宿主永远同一次构建一起发（壳就是从宿主的 `/` 里取回来
 * 的），字段形状对不上的帧在通道层就被判成错误了（`src/packages/ui-core/frames.ts` 是严格版）。
 * 再抄一遍字段校验只会多一份要维护的口径。
 */
function readApproval(snapshot: HostSnapshot | null): ApprovalRequestView | null {
  const value = surfacesOf(snapshot)?.['pendingApproval']
  return typeof value === 'object' && value !== null ? (value as ApprovalRequestView) : null
}

/** 挂着等用户批的计划。 */
function readPlan(snapshot: HostSnapshot | null): PlanView | null {
  const value = surfacesOf(snapshot)?.['pendingPlan']
  return typeof value === 'object' && value !== null ? (value as PlanView) : null
}

/** 模型发起的提问（可能一次带一批题目，见 `AskUserView.questions`）。 */
function readQuestion(snapshot: HostSnapshot | null): AskUserView | null {
  const value = surfacesOf(snapshot)?.['pendingQuestion']
  return typeof value === 'object' && value !== null ? (value as AskUserView) : null
}

/** 当前会话的工作目录（审批卡的差异行把目标路径显示成相对路径用）。 */
function readCwd(snapshot: HostSnapshot | null): string {
  const cwd = statusOf(snapshot)?.['cwd']
  return typeof cwd === 'string' ? cwd : ''
}

/**
 * 「内容没变」的比较：**不**按引用比。
 *
 * 为什么必须自己写：宿主每推一帧都是一次 JSON 解析，`surfaces.pendingApproval` 这类字段
 * 每帧都是一个新对象，默认的 `Object.is` 会把三张卡判成「每帧都变了」——长回合一秒几十帧，
 * 卡上的差异行与计划正文会跟着白重画。按内容比之后只有内容真变了才换引用，卡才重画。
 *
 * 为什么用 `JSON.stringify` 而不是逐个字段比：这三份数据全是可序列化的纯数据（没有函数、
 * 没有循环引用），而且本来就是刚从 JSON 解出来的——再序列化一次的开销与帧里那次解析同量级，
 * 换来的是「不用维护一张随时会漏字段的字段表」。
 */
function sameContent(previous: unknown, next: unknown): boolean {
  if (previous === next) return true
  if (previous === null || next === null) return false
  return JSON.stringify(previous) === JSON.stringify(next)
}

/* ────────────────────────────── 分卡错误边界 ────────────────────────────── */

/**
 * 每张卡各自一层小错误边界。
 *
 * 壳已经给槽条目套了一层（崩了会把这个条目整个退位，见 `slots-react.tsx`），但三张卡是
 * **同一个条目**：提问卡的数据长歪了不该把已经挂着、等用户点「这次允许」的审批卡一起带走。
 * 所以这里再各包一层——崩哪张只顶掉哪张，另外两张照常能答；壳那一层因此不会被惊动，
 * `prompt.cards` 这个条目也不会退位。
 *
 * 为什么不用 `slot-crash` 之外的样式：这一行就是「一块界面坏了」的同位物，壳的补充样式里
 * 已经有现成的红框。渲染期的异常栈 React 自己会打到控制台，这里不再重复上报。
 */
class CardBoundary extends Component<{ label: string; children: ReactNode }, { error: string | null }> {
  constructor(props: { label: string; children: ReactNode }) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div className="slot-crash" data-card-crash={this.props.label}>
          {t('card.crash', { label: this.props.label, error: this.state.error })}
        </div>
      )
    }
    return this.props.children
  }
}

/* ────────────────────────────── 通用小工具 ────────────────────────────── */

/**
 * 路径的展示形态（工作目录内 → 相对路径，home 内 → `~/…`，其余原样）。
 *
 * 逐字搬自旧实现 `desktop/src/renderer/file-util.ts:89-107`，**不能 import**：
 * 插件 bundle 只能 require 白名单里的模块（`ui-shell/src/platform-modules.json`），
 * desktop 目录不在里面，构建期就会被挡下来。
 */
function displayPathOf(path: string, cwd: string): string {
  if (path === '') return ''
  const posix = path.replace(/\\/g, '/')
  if (cwd !== '') {
    const base = `${cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/`
    const low = posix.toLowerCase()
    const baseLow = base.toLowerCase()
    if (low === baseLow.slice(0, -1)) return '.'
    if (low.startsWith(baseLow)) return posix.slice(base.length)
  }
  return posix
}

/**
 * 焦点是不是落在「用户正在打字」的地方（输入框 / 文本域 / 可编辑区）。
 *
 * 审批卡的快捷键要问这一句：用户在提问卡的输入框里敲 `s`、在别处的文本框里敲 `n`，
 * 那是打字，不是「本会话允许 / 拒绝」。
 */
function isTypingTarget(): boolean {
  const node = document.activeElement
  if (node === null) return false
  const tag = node.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (!(node instanceof HTMLElement)) return false
  if (node.isContentEditable) return true
  return node.getAttribute('role') === 'textbox' || node.getAttribute('aria-multiline') === 'true'
}

/** 有没有模态浮层打开（设置 / 命令面板 / 输入区 popover 等）：有的话审批快捷键不该越层抢键。 */
function hasOpenOverlay(): boolean {
  return (
    document.querySelector(
      '[role="dialog"], [aria-modal="true"], .settings-mask, .palette-mask, .pop-mask, [role="menu"], [role="listbox"]',
    ) !== null
  )
}

/** 一次界面通道调用的失败原因（宿主给的是人话，直接显示）。 */
function reasonOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/* ────────────────────────────── 审批卡 ────────────────────────────── */

/** 风险档位对应的中文与配色档位（critical 借 high 那套红样式，旧实现就是这么映射的）。 */
const RISK: Readonly<Record<ApprovalRequestView['risk'], { label: string; tone: string }>> = {
  low: { label: t('risk.low'), tone: 'low' },
  medium: { label: t('risk.medium'), tone: 'medium' },
  high: { label: t('risk.high'), tone: 'high' },
  critical: { label: t('risk.critical'), tone: 'high' },
}

/**
 * 档位兜底名：旧界面写死的那一份（宿主档位表查不到时用它）。
 *
 * 四档——「AI 复核」上一版是第四档，现在拆成了正交的一根轴（审阅者 `reviewer`），
 * 不在这张表里；这张表只管「自动放行集」那四档，缺了会编译期报错。
 */
const POLICY_TEXT: Readonly<Record<ApprovalPolicy, string>> = {
  readonly: t('policy.readonly'),
  'auto-edit': t('policy.autoEdit'),
  guarded: t('policy.guarded'),
  'full-access': t('policy.fullAccess'),
}
const MODE_TEXT: Readonly<Record<CollaborationMode, string>> = {
  build: t('mode.build'),
  plan: t('mode.plan'),
  explore: t('mode.explore'),
  quiet: t('mode.quiet'),
}

/**
 * 从写死的档位名表里取一个词。
 *
 * 泛型 `T extends string` 这一手是为了两头都要：映射用 `Record<ApprovalPolicy, string>` 声明，
 * 契约加了档位而这里忘了补就会**编译期**报错；而线上真拿到一个契约之外的字符串时
 * （宿主比壳新，或者帧被人改过），查不到就给兜底词，绝不把 `undefined` 画到界面上。
 */
function fixedText<T extends string>(map: Readonly<Record<T, string>>, id: T, fallback: string): string {
  return map[id] ?? fallback
}

function policySurface(snapshot: HostSnapshot | null): PolicySurface | null {
  const value = surfacesOf(snapshot)?.['policy']
  return typeof value === 'object' && value !== null ? (value as PolicySurface) : null
}

function modeSurface(snapshot: HostSnapshot | null): ModeSurface | null {
  const value = surfacesOf(snapshot)?.['mode']
  return typeof value === 'object' && value !== null ? (value as ModeSurface) : null
}

/** 档位表里那一档的显示名；表里没有（宿主换了档位清单）返回 null。 */
function optionLabel<T extends string>(options: readonly TierOption<T>[], id: T): string | null {
  for (const option of options) if (option.id === id) return option.label
  return null
}

/**
 * 卡片头上那行「权限 X · 模式 Y」。
 *
 * 两件事分开定，是刻意的：
 *   - **档位取请求里的那一份**（`request.policy` / `request.mode`）：这张卡是照「当时那一档」
 *     问的，用户看到的与批准的就该是同一档；界面别处的当前档位随时可能被改，不能拿它冒充。
 *   - **名字优先用宿主档位表里的 label**：输入区底栏的档位菜单显示的也是这一份名字，
 *     同一个档位在两处写成两个词，用户会以为它们不是一回事。查不到再退回旧界面的写死映射，
 *     这样宿主还没贡献 surfaces 时卡片仍画得出人话。
 */
function readModeLine(snapshot: HostSnapshot | null): string {
  const request = readApproval(snapshot)
  if (request === null) return ''
  const policy = policySurface(snapshot)
  const mode = modeSurface(snapshot)
  const policyName =
    (policy === null ? null : optionLabel(policy.options, request.policy)) ??
    fixedText(POLICY_TEXT, request.policy, t('policy.unknown'))
  // 审阅者与档位同一个口径：取请求里的那一份、名字优先用宿主表里的 label。
  // 它是本版拆出来的正交轴（谁在裁要问的事），卡上不写会让用户以为「谁问」就等于「谁裁」。
  const reviewerName =
    optionLabel(policy?.reviewerOptions ?? [], request.reviewer) ??
    (request.reviewer === 'auto-review' ? t('reviewer.auto') : t('reviewer.user'))
  const modeName =
    (mode === null ? null : optionLabel(mode.options, request.mode)) ?? fixedText(MODE_TEXT, request.mode, t('mode.build'))
  return t('modeLine', { policy: policyName, reviewer: reviewerName, mode: modeName })
}

/**
 * 审批卡的会话归属标注：这张卡是不是别的会话弹过来的。
 *
 * 口径照旧实现（`desktop/src/renderer/App.tsx:71-78`）：就是当前查看的这条会话、或者请求
 * 里没带会话路径，都不标（重复信息）；查不到标题（刚归档之类）笼统标「后台会话」。
 *
 * 为什么把整件事做成一个选择器、返回字符串：它依赖 `request` + `status` + `sessions` 三处，
 * 其中 `sessions` 每帧都是新数组。返回字符串按值比，帧里别的东西怎么变都不会惊动这张卡。
 */
function readOwnerLabel(snapshot: HostSnapshot | null): string | null {
  const request = readApproval(snapshot)
  if (request === null || request.sessionPath === undefined) return null
  const current = statusOf(snapshot)?.['sessionPath']
  if (typeof current === 'string' && request.sessionPath === current) return null
  const sessions = snapshot?.['sessions']
  if (!Array.isArray(sessions)) return t('owner.background')
  return (sessions as SessionSummary[]).find((item) => item.id === request.sessionPath)?.title ?? t('owner.background')
}

/**
 * 「为什么问你」那几句话里没有信息量的几句。
 *
 * 命令层的兜底说法是「需要授权」，工作区内写是「工作区内的改动需要确认」——两张卡里
 * 有一张就是这两句，念三遍等于没念。真正有话说的是复核否决、沙箱边界、安全钩子
 * 这类具体原因，那些照原样留在卡上。
 */
const GENERIC_REASONS = new Set([
  t('reason.auth'),
  t('reason.workspace'),
  // 宿主发的是中文原文（与界面语言无关），所以两种写法都收：英文界面下 `t()` 给的是译文。
  zh['reason.auth'],
  zh['reason.workspace'],
])

/** 这句话是不是通用兜底（是就不画：省一行，也省得用户去猜它是什么意思）。 */
function isGenericReason(reason: string): boolean {
  return GENERIC_REASONS.has(reason)
}

/**
 * 交上去之后等卡片消失的宽限。
 *
 * 正常路径是「invoke 成功 → 宿主销卡 → 下一帧快照里 pendingApproval 变 null → 这张卡卸载」，
 * 一帧之内的事。超了这个宽限卡还在，就是**界面这一帧落后了**（宿主侧的卡已经销掉，
 * 界面还画着）：这时必须自己收场，不能干等。
 */
const GHOST_CARD_GRACE_MS = 1500

/** 审批卡：挂起的工具审批，四个决定照后端授权的三档语义。 */
const ApprovalCard = memo(function ApprovalCard({ request }: { request: ApprovalRequestView }): ReactNode {
  const channel = useHostChannel()
  // 授权档位按 `scopes` 过滤；空数组回退成「只给这一次」——宁可多问一次，也不要凭空给出
  // 本会话/永久放行。`hardline` 时一个放行按钮都不给（下面整个 actions 换成一句硬地板说明）。
  const scopes: Array<'once' | 'session' | 'always'> = request.scopes.length > 0 ? request.scopes : ['once']
  /** 内嵌差异默认收起：折叠行已经给了路径与增删计数，摊开会把决定按钮顶出视野。 */
  const [diffOpen, setDiffOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [fault, setFault] = useState<string | null>(null)
  /** 等卡片消失的兜底计时器；卡片正常卸载时由下面的 cleanup 收掉。 */
  const ghostTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cwd = useHostSelector(readCwd)
  const owner = useHostSelector(readOwnerLabel)
  const modeLine = useHostSelector(readModeLine)

  /**
   * 交回宿主一个决定。
   *
   * `answerApproval` 只收一个实参（第二个「来源标记」由宿主那一侧自己认，界面**不要**传：
   * `src/core/ui-methods.ts` 那张放行表里它是可选的，传了反而多一处要跟着改的地方）。
   *
   * 提交后按钮保持 disabled 防重复点；失败了要放开按钮并把原因写进卡里——卡还挂着，
   * 用户得能重来，而且不能「点了没反应还不说为什么」。
   */
  const answer = (choice: ApprovalAnswer): void => {
    if (busy) return
    setBusy(true)
    setFault(null)
    void channel.invoke('answerApproval', [choice]).then(
      () => {
        // 成功不等于收场：宿主回 ok 只是说「这个决定收到了」，卡片要在下一帧快照里
        // 才会消失。卡真没销掉时（宿主那边已经找不到这张卡、界面还画着），按钮会一直
        // disabled——disabled 的按钮连 onClick 都不触发，用户看到的就是「点了没反应」，
        // 而且 fault 那句话也不会出现（根本没走到 catch）。所以这里挂一个宽限：
        // 到点卡还在，就放开按钮、说清原因、并主动重开数据通道拉一帧全量把旧卡刷掉。
        ghostTimer.current = setTimeout(() => {
          setBusy(false)
          setFault(t('card.stale'))
          channel.reconnect()
        }, GHOST_CARD_GRACE_MS)
      },
      (reason: unknown) => {
        setBusy(false)
        setFault(reasonOf(reason))
      },
    )
  }

  /**
   * 卡片卸载（= 宿主真把卡销掉了）时收掉兜底计时器。
   *
   * 不征依赖：只登记一次清理，读到的是 ref 里那个具体实例。
   */
  useEffect(() => {
    return () => {
      if (ghostTimer.current !== null) clearTimeout(ghostTimer.current)
    }
  }, [])

  /**
   * 快捷键：window 级监听（与旧实现同一个层面），但看清焦点、并且拦下默认行为。
   *
   * 相对旧实现（`ApprovalCard.tsx:36-46`）改了三点，前两点是刻意的改进：
   *   ① 焦点在输入框 / 文本域 / 可编辑区里时不抢键。用户在提问卡的自由输入框里敲 `s`、
   *      在别处的文本框里敲 `n`，那是打字；旧实现一律抢走，会当场替他点掉审批。
   *   ② 命中之后 `preventDefault`。这些字母在浏览器里还有别的含义（`s` 可能触发保存、
   *      `a` 触发全选），处理了我们自己的决定就得把它拦下来，否则页面别处的默认行为
   *      会跟这一下抢。
   *   ③ 旧实现写的是 `event.key.toLowerCase() === 'Escape'`——小写化后的 `'escape'` 永远
   *      不等于 `'Escape'`，于是 Esc **从来没生效过**。这里按语义让 Esc 真能拒。
   *
   * 监听只注册一次（下面依赖数组是空的），每次渲染把最新的处理函数换进 ref：`busy`、
   * `scopes` 这些一变就是新闭包，而监听本身不必跟着重挂——`answer` 里那句 `if (busy) return`
   * 因此拦得住连按，档位变了也不用等一次重挂。这也是壳里既有的写法
   * （`src/packages/ui-layout/ui/runtime-context.tsx:54-56` 同样在渲染期刷新 ref）。
   */
  const onKeyRef = useRef<(event: KeyboardEvent) => void>(() => undefined)
  onKeyRef.current = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
    if (isTypingTarget() || hasOpenOverlay()) return
    // 输入法组合中（选字、拼音候选）的按键不是快捷键：老引擎用 keyCode 229 报组合中。
    if (event.isComposing || event.keyCode === 229) return
    const key = event.key.toLowerCase()
    if (request.hardline) {
      // 硬地板只接受拒绝（n/4/Esc）；放行键在这里全部忽略，不能靠快捷键绕过。
      if (key === 'n' || key === 'escape' || key === '4') {
        event.preventDefault()
        answer('reject')
      }
      return
    }
    // 数字键是输入法开着时的备选：字母会被候选框吃掉，1/2/3/4 按按钮顺序对应
    // 「这次允许 / 本会话允许 / 永久允许 / 拒绝」，与按钮上的 kbd 提示一致。
    const choice: ApprovalAnswer | null =
      (key === 'y' || key === '1') && scopes.includes('once')
        ? 'allow-once'
        : (key === 's' || key === '2') && scopes.includes('session')
          ? 'allow-session'
          : (key === 'a' || key === '3') && scopes.includes('always')
            ? 'allow-always'
            : key === 'n' || key === 'escape' || key === '4'
              ? 'reject'
              : null
    if (choice === null) return
    event.preventDefault()
    answer(choice)
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      onKeyRef.current(event)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  const risk = RISK[request.risk]
  const riskEstimated = request.riskEstimated === true
  const toolLabel = KNOWN_TOOLS[request.toolName]?.verb ?? request.toolName
  const keys: Array<{
    scope: 'once' | 'session' | 'always'
    answer: ApprovalAnswer
    label: string
    key: string
    digit: string
    title: string
  }> = [
    {
      scope: 'once',
      answer: 'allow-once',
      label: t('allow.once'),
      key: 'y',
      digit: '1',
      title: t('allow.once.tip'),
    },
    {
      scope: 'session',
      answer: 'allow-session',
      label: t('allow.session'),
      key: 's',
      digit: '2',
      title: t('allow.session.tip'),
    },
    {
      scope: 'always',
      answer: 'allow-always',
      label: t('allow.always'),
      key: 'a',
      digit: '3',
      title:
        request.suggestedRule === null
          ? t('allow.always.noRule')
          : t('allow.always.rule', { rule: request.suggestedRule.join(' ') }),
    },
  ]

  return (
    <div
      className={`approval risk-${risk.tone}`}
      title={modeLine}
      data-pending-card="approval"
      role="region"
      aria-label={t('card.approval')}
      tabIndex={-1}
    >
      <div className="approval-head">
        <span className="tool-name">{toolLabel}</span>
        {/* 低风险不画徽章：每张卡都挂一枚「低风险」，看到第二张就成了背景噪音。
            值得停下来看一眼的是「这次不是低风险」——只在那种时候占位。
            兜底风险档（AI 复核没给出有效结论）不是判官判的，改画「风险待确认」。 */}
        {request.risk === 'low' && !riskEstimated ? null : (
          <span className={`risk-badge tone-${risk.tone}`}>
            {riskEstimated ? t('risk.estimated') : risk.label}
          </span>
        )}
      </div>
      {/* 一行中文说清这次要干什么：多数人读不懂 `Get-Content x | %{…}`，
          但他看得懂「读文件内容 x」。命令原文仍在下一行。 */}
      {request.meaning === undefined ? null : <div className="approval-meaning">{request.meaning}</div>}
      {/* 「将做的改动」在场时参数行是重复的：那一段已经把「写哪个文件、增删几行」说全了，
          而 write 的参数摘要就是一段被截断的 JSON 正文。摘要与含义相同时也别重复画一遍。 */}
      {request.diff === undefined && request.argsSummary !== request.meaning ? (
        <div className="approval-args" title={request.argsSummary}>
          {request.argsSummary}
        </div>
      ) : null}
      {request.escalation === undefined ? null : (
        <div className="approval-escalation" data-approval-escalation="">
          <div className="approval-escalation-line">
            {t('escalation.line', { effect: request.escalation.effect })}
            {request.escalation.scope === 'session' ? t('escalation.sessionNote') : ''}
          </div>
          <div className="approval-escalation-why">
            {t('escalation.why', { justification: request.escalation.justification })}
          </div>
        </div>
      )}
      {owner === null || owner === '' ? null : (
        <div className="approval-owner">{t('owner.label', { owner })}</div>
      )}
      {request.diff === undefined ? null : (
        <div className="approval-diff">
          <div className="approval-diff-head">
            <span className="approval-diff-path" title={request.diff.path}>
              {`${
                request.diff.status === 'added'
                  ? t('diff.write')
                  : request.diff.status === 'deleted'
                    ? t('diff.delete')
                    : t('diff.modify')
              } ${displayPathOf(request.diff.path, cwd)}`}
            </span>
            <span className="changes-counts">
              {request.diff.status === 'added' ? (
                <span className="diff-badge">{t('diff.badge.added')}</span>
              ) : null}
              {request.diff.status === 'deleted' ? (
                <span className="diff-badge">{t('diff.badge.deleted')}</span>
              ) : null}
              <span className="changes-added">{`+${String(request.diff.added)}`}</span>
              <span className="changes-removed">{`-${String(request.diff.removed)}`}</span>
            </span>
            <button
              type="button"
              className="approval-diff-toggle"
              aria-expanded={diffOpen}
              onClick={() => {
                setDiffOpen((value) => !value)
              }}
            >
              {diffOpen ? t('diff.collapse') : t('diff.expand')}
            </button>
          </div>
          {/* 这两条是「照参数执行会失败」的预告：宿主读盘比对不出来才给，看到就别点允许。 */}
          {request.diff.mismatch === 'missing' ? <div className="tc-warn">{t('diff.missing')}</div> : null}
          {request.diff.mismatch === 'ambiguous' ? <div className="tc-warn">{t('diff.ambiguous')}</div> : null}
          {request.diff.fellBack === true ? (
            <div className="approval-diff-note">{t('diff.fellBack')}</div>
          ) : null}
          {diffOpen ? (
            <div className="approval-diff-body">
              {request.diff.hunks.length === 0 ? (
                <p className="tc-intended-note">{t('diff.noChange')}</p>
              ) : (
                <DiffRows hunks={request.diff.hunks} />
              )}
            </div>
          ) : null}
        </div>
      )}
      {isGenericReason(request.reason) ? null : <div className="approval-reason">{request.reason}</div>}
      {request.hardline ? (
        <div className="approval-hardline" aria-keyshortcuts="n 4 Escape">
          {t('hardline')}
          <span className="approval-hardline-keys">
            {' '}
            <kbd>n</kbd>/<kbd>4</kbd>/<kbd>Esc</kbd>
          </span>
        </div>
      ) : (
        <div className="approval-actions">
          {keys
            .filter((entry) => scopes.includes(entry.scope))
            .map((entry) => (
              <button
                key={entry.scope}
                type="button"
                className="btn"
                title={entry.title}
                aria-keyshortcuts={`${entry.key} ${entry.digit}`}
                disabled={busy}
                onClick={() => {
                  answer(entry.answer)
                }}
              >
                {entry.label}
                <kbd>
                  {entry.key}/{entry.digit}
                </kbd>
              </button>
            ))}
          <button
            type="button"
            className="btn danger"
            title={t('reject.tip')}
            aria-keyshortcuts="n 4 Escape"
            disabled={busy}
            onClick={() => {
              answer('reject')
            }}
          >
            {t('reject')}
            <kbd>n/4</kbd>
          </button>
        </div>
      )}
      {fault === null ? null : <div className="shell-composer-fault">{t('fault', { message: fault })}</div>}
    </div>
  )
})

/* ────────────────────────────── 差异行 ────────────────────────────── */

/**
 * 差异正文：一段 hunk 一块，逐行「旧行号 / 新行号 / 记号 / 内容」。
 *
 * DOM 与 class 照旧实现 `desktop/src/renderer/DiffPane.tsx:37-47` 的 unified 视图
 * （`.diff-body` / `.diff-hunk` / `.diff-line.diff-add|diff-del|diff-ctx` / `.diff-no` /
 * `.diff-sign` / `.diff-text`，规则体在 `legacy/views.css:9762-9835`）。
 * 旧实现还给每行套了一层 shiki 语法高亮，这里不做：壳里没有那个模块，插件也不许自带依赖；
 * 少了高亮只是没那么好看，差异本身一个字不少。
 */
function DiffRows({ hunks }: { hunks: readonly DiffHunkView[] }): ReactNode {
  return (
    <div className="diff-body">
      {hunks.map((hunk, index) => (
        <div className="diff-hunk" key={`${String(hunk.oldStart)}-${String(hunk.newStart)}-${String(index)}`}>
          <div className="diff-hunk-head">{`@@ -${String(hunk.oldStart)},${String(hunk.oldCount)} +${String(
            hunk.newStart,
          )},${String(hunk.newCount)} @@`}</div>
          {hunk.lines.map((line, at) => (
            <div
              className={`diff-line diff-${line.kind === 'add' ? 'add' : line.kind === 'remove' ? 'del' : 'ctx'}`}
              key={String(at)}
            >
              <span className="diff-no">{line.oldLine === null ? '' : String(line.oldLine)}</span>
              <span className="diff-no">{line.newLine === null ? '' : String(line.newLine)}</span>
              <span className="diff-sign">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ''}</span>
              <span className="diff-text">{line.text}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

/* ────────────────────────────── 计划审阅卡 ────────────────────────────── */

/** 计划评审卡：计划正文就地可读，批准 / 拒绝决定切不切回执行档；拒绝可附反馈原话。 */
const PlanReview = memo(function PlanReview({ plan }: { plan: PlanView }): ReactNode {
  const channel = useHostChannel()
  // 计划正文走会话同款 markdown 渲染（MarkdownView）：正文里写的相对路径文件链接要按
  // 当前工作目录拼绝对路径，否则点一下只能得到一个空 href（与正文那条口径一致）。
  const cwd = useHostSelector(readCwd)
  const pending = plan.decision === 'pending'
  const [rejecting, setRejecting] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [fault, setFault] = useState<string | null>(null)

  /**
   * 交回决定。反馈为空就只传一个实参（`['rejected']`）：空串对宿主是「用户没写」，
   * 传与不传造成的区别是结果文案里多一句空话，所以这里统一按「没写」处理。
   */
  const answer = (decision: PlanDecision, text?: string): void => {
    if (busy) return
    setBusy(true)
    setFault(null)
    const args: unknown[] = text === undefined || text === '' ? [decision] : [decision, text]
    void channel.invoke('answerPlan', args).catch((reason: unknown) => {
      setBusy(false)
      setFault(reasonOf(reason))
    })
  }

  const sendReject = (): void => {
    const text = feedback.trim()
    answer('rejected', text === '' ? undefined : text)
  }

  return (
    <div
      className={`plan-card${pending ? ' pending' : ' settled'}`}
      data-pending-card="plan"
      role="region"
      aria-label={t('card.plan')}
      tabIndex={-1}
    >
      <div className="plan-head">
        <span className="plan-title">{plan.title}</span>
        <span className="plan-verdict">
          {pending ? t('plan.pending') : plan.decision === 'approved' ? t('plan.approved') : t('plan.rejected')}
        </span>
      </div>
      <div className="plan-body">
        <MarkdownView text={plan.text} path="" baseDir={cwd} />
      </div>
      {pending && rejecting ? (
        <textarea
          className="plan-feedback"
          value={feedback}
          onChange={(event) => {
            setFeedback(event.target.value)
          }}
          placeholder={t('plan.feedback')}
          rows={3}
          autoFocus
        />
      ) : null}
      <div className="plan-foot">
        <span className="plan-file" title={plan.file}>
          {plan.file}
        </span>
        {pending ? (
          rejecting ? (
            <>
              <button
                type="button"
                className="btn-primary plan-btn"
                disabled={busy}
                onClick={sendReject}
                title={t('plan.reject.tip')}
              >
                {t('plan.reject')}
              </button>
              <button
                type="button"
                className="btn plan-btn"
                disabled={busy}
                onClick={() => {
                  setRejecting(false)
                }}
              >
                {t('cancel')}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn-primary plan-btn"
                disabled={busy}
                onClick={() => {
                  answer('approved')
                }}
                title={t('plan.approve.tip')}
              >
                {t('plan.approve')}
              </button>
              <button
                type="button"
                className="btn plan-btn"
                disabled={busy}
                onClick={() => {
                  setRejecting(true)
                }}
                title={t('plan.revise.tip')}
              >
                {t('plan.revise')}
              </button>
            </>
          )
        ) : null}
      </div>
      {fault === null ? null : <div className="shell-composer-fault">{t('fault', { message: fault })}</div>}
    </div>
  )
})

/* ────────────────────────────── 提问卡 ────────────────────────────── */

/** 提问卡里的一题（字段与契约的单题视图同源；一批里的位置就是它的标识）。 */
interface AskItem {
  /** 这题在本次提问里的稳定标识：换一批问题就换一串 key（草稿与焦点都按它存）。 */
  key: string
  header?: string
  question: string
  options: AskOptionView[]
  multiSelect: boolean
  /** 「其他」自由输入是否允许。 */
  freeText: boolean
}

/** 一题的作答草稿（对照旧实现 `TaskDock.tsx:160-167`）。 */
interface AskDraft {
  picked: string[]
  free: string
  skipped: boolean
}

const EMPTY_DRAFT: AskDraft = { picked: [], free: '', skipped: false }

/**
 * 把一批里的一条原始数据收成一题；`question` 不是非空字符串就丢掉——宿主喂进来的脏数据
 * 不该把整张卡打空（逐字照旧实现 `TaskDock.tsx:175-199`）。
 */
function toAskItem(raw: unknown, key: string): AskItem | null {
  if (typeof raw !== 'object' || raw === null) return null
  const doc = raw as Record<string, unknown>
  const question = typeof doc['question'] === 'string' ? doc['question'].trim() : ''
  if (question === '') return null
  const options: AskOptionView[] = []
  if (Array.isArray(doc['options'])) {
    for (const option of doc['options']) {
      if (typeof option !== 'object' || option === null) continue
      const entry = option as Record<string, unknown>
      const label = typeof entry['label'] === 'string' ? entry['label'] : ''
      if (label === '') continue
      options.push({
        label,
        ...(typeof entry['description'] === 'string' ? { description: entry['description'] } : {}),
      })
    }
  }
  const header = typeof doc['header'] === 'string' ? doc['header'].trim() : ''
  return {
    key,
    ...(header === '' ? {} : { header }),
    question,
    options,
    multiSelect: doc['multiSelect'] === true,
    freeText: doc['allowFreeText'] !== false,
  }
}

/**
 * 把宿主给的视图归一成题目清单：优先看 `questions`（一次挂一批），否则退回单题字段。
 *
 * 两边的字段是同一份（契约保证 `questions[0]` 与单题字段同源），所以下面这套渲染
 * 两种形态共用，不必写两份 UI。
 */
function askItems(view: AskUserView): AskItem[] {
  const many = view.questions
  const items = (Array.isArray(many) ? many : [])
    .map((raw, index) => toAskItem(raw, `${view.id}#${String(index)}`))
    .filter((item): item is AskItem => item !== null)
  if (items.length > 0) return items
  const single = toAskItem(view, `${view.id}#0`)
  return single === null ? [] : [single]
}

/**
 * 一题交回宿主的答案文本：跳过写一句实话，写了自由文本就优先用它（与旧实现同一口径）。
 */
function answerOf(draft: AskDraft): string {
  if (draft.skipped) return t('ask.skipped')
  const free = draft.free.trim()
  return free === '' ? draft.picked.join('、') : free
}

/** 模型提问卡：向导式作答——一卡只露当前这一题，全答完一次提交。 */
const AskCard = memo(function AskCard({ question }: { question: AskUserView }): ReactNode {
  const items = useMemo(() => askItems(question), [question])
  if (items.length === 0) return null
  // key 跟着题目清单走：换一批问题就整块重挂，草稿与焦点跟着归零，
  // 上一批的输入框不会把字留在下一批里（旧实现 `TaskDock.tsx:238` 同款）。
  return <AskComposer key={items.map((item) => item.key).join('|')} items={items} />
})

/** 提问卡的作答面：草稿按题存，切题回来还在，提交后连题一起清掉。 */
function AskComposer({ items }: { items: AskItem[] }): ReactNode {
  const channel = useHostChannel()
  const [drafts, setDrafts] = useState<Record<string, AskDraft>>({})
  const [focus, setFocus] = useState(0)
  const [hint, setHint] = useState('')
  const [busy, setBusy] = useState(false)
  const [fault, setFault] = useState<string | null>(null)
  /**
   * 已经交回去的题数。
   *
   * 为什么要有它：宿主的 `answerQuestion` 是**一次收一题**，一卡一批要连着调好几次。
   * 中途有一次失败（通道断了、宿主拒了），前面那几题宿主已经收下了；这时如果让用户
   * 直接重按「提交」，前面那几题会被当成后面题目的答案再交一遍，整批答案就错位了。
   * 记着交到哪一题，重试就从那一题接着交。
   */
  const sent = useRef(0)
  /**
   * 卡片是否展开。
   *
   * 收起只留卡头一行（题目标签 + 两行封顶的题干），给输入框上方让出空间；草稿、焦点、
   * 翻到第几题全都留在这个组件里，收起再展开一样不少。
   */
  const [open, setOpen] = useState(true)
  const index = Math.min(focus, items.length - 1)
  const item = items[index]
  const draft = drafts[item.key] ?? EMPTY_DRAFT
  const isLast = index === items.length - 1

  /** 这题有答案（选了选项或写了字）。 */
  const answered = (value: AskDraft): boolean => value.picked.length > 0 || value.free.trim() !== ''
  /** 这题做完了：答了，或者明确跳过。 */
  const completed = (value: AskDraft): boolean => answered(value) || value.skipped
  const draftOf = (target: AskItem, source: Record<string, AskDraft> = drafts): AskDraft =>
    source[target.key] ?? EMPTY_DRAFT

  /** 改草稿：顺手把焦点挪到 `thenIndex`，并把上一次的提示擦掉。 */
  const write = (target: AskItem, next: (current: AskDraft) => AskDraft, thenIndex = index): void => {
    setDrafts({ ...drafts, [target.key]: next(draftOf(target)) })
    setFocus(thenIndex)
    setHint('')
  }

  /** 点选项：多选勾/取消，单选换掉已选并清掉自由文本；单选还顺手推进到下一题。 */
  const choose = (label: string): void => {
    write(
      item,
      (current) => {
        if (!item.multiSelect) return { picked: [label], free: '', skipped: false }
        const picked = current.picked.includes(label)
          ? current.picked.filter((entry) => entry !== label)
          : [...current.picked, label]
        return { ...current, picked, skipped: false }
      },
      item.multiSelect || isLast ? index : index + 1,
    )
  }

  /** 写自由文本：单选下写字就顶掉已选（两处说的是同一件事，不能同时成立）。 */
  const writeFree = (value: string): void => {
    write(item, (current) => ({ picked: item.multiSelect ? current.picked : [], free: value, skipped: false }))
  }

  /**
   * 统一提交：先把缺的题补齐（缺哪题就把焦点跳过去），再按题目顺序逐题交回宿主。
   *
   * 为什么是逐题交：宿主的 `answerQuestion(answer: string)` 一次只解决一题，契约就是
   * 一次收一个字符串；模型那一侧看到的仍是同一个 `ask_user` 调用拿回全部答案——
   * 「一次交回」落在渲染层。
   *
   * 与旧实现的一处不同：旧实现是 fire-and-forget（`void proxy.answerQuestion(...)`），
   * 交失败了界面不知道也不会说。这里 await 到底并把原因显示出来，顺便记得交到第几题。
   */
  const submitAll = (values: Record<string, AskDraft>): void => {
    const missing = items.findIndex((target) => !completed(draftOf(target, values)))
    if (missing >= 0) {
      setFocus(missing)
      setHint(t('ask.missing'))
      return
    }
    void (async () => {
      setBusy(true)
      setFault(null)
      try {
        for (let at = sent.current; at < items.length; at += 1) {
          await channel.invoke('answerQuestion', [answerOf(draftOf(items[at], values))])
          sent.current = at + 1
        }
        // 提交即清草稿：这一批若还有下一次渲染，输入框里不许留着刚才那句。
        setDrafts({})
        setHint('')
      } catch (reason) {
        // 已经收下的那几题不重交（见 `sent` 的说明），按钮放开让用户能接着交。
        setBusy(false)
        setFault(reasonOf(reason))
      }
    })()
  }

  /** 主按钮：前面还有题就走下一题，最后一题才提交。 */
  const continueFlow = (): void => {
    if (isLast) {
      submitAll(drafts)
      return
    }
    setFocus(index + 1)
    setHint('')
  }

  /** 跳过这题：记一笔空答案往前走，最后一题跳过就直接提交。 */
  const skipCurrent = (): void => {
    const updated = { ...drafts, [item.key]: { picked: [], free: '', skipped: true } }
    if (isLast) {
      submitAll(updated)
      return
    }
    setDrafts(updated)
    setFocus(index + 1)
    setHint('')
  }

  /** 输入框回车＝走主按钮那一步；输入法选字时的回车不算（老引擎用 keyCode 229 报组合中）。 */
  const onFreeKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229) {
      return
    }
    event.preventDefault()
    if (answered(draft)) continueFlow()
  }

  const bodyId = 'ask-body-' + String(index)

  return (
    <div
      className="ask-card"
      data-ask-count={items.length}
      data-open={open ? 'true' : 'false'}
      data-pending-card="ask"
      role="region"
      aria-label={t('card.ask')}
      tabIndex={-1}
    >
      {/* 卡头常驻：左边题目标签（收起时换成两行封顶的题干），右边一颗折叠钮。收起后卡
          就剩这一行，用户仍看得见「有题待答」，输入框上方不再被整卡顶住。 */}
      <div className="ask-head">
        <div className="ask-head-text">
          {item.header === undefined ? null : <span className="ask-header">{item.header}</span>}
          {open ? null : <span className="ask-head-title">{item.question}</span>}
        </div>
        <button
          type="button"
          className="ask-fold"
          aria-expanded={open}
          aria-controls={bodyId}
          disabled={busy}
          title={open ? t('ask.collapse') : t('ask.expand')}
          onClick={() => {
            setOpen(!open)
          }}
        >
          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        </button>
      </div>
      {/* 一卡只露当前这一题：其余题目连 DOM 都不进，草稿与已答状态只存在 drafts 里。
          key 跟着题走，换题时整块重挂——题目没选项时输入框才能重新拿到焦点。
          收起时挂 hidden 而不是卸载：草稿、焦点、翻页位置都留在 DOM 里，展开即原样。
          注意 .ask-panel 自带 display:flex，会压过 UA 的 [hidden]，所以 views.css 里
          补了一条 .ask-panel[hidden] { display: none }。 */}
      <div
        className="ask-panel"
        id={bodyId}
        key={item.key}
        data-ask-index={index}
        data-ask-key={item.key}
        hidden={!open}
      >
        <div className="ask-question">
          <span className="ask-text">{item.question}</span>
        </div>
        {item.options.length > 0 ? (
          <div className="ask-options" role={item.multiSelect ? 'group' : 'radiogroup'}>
            {item.options.map((option) => {
              const picked = draft.picked.includes(option.label)
              return (
                <button
                  key={option.label}
                  type="button"
                  className={`ask-option${picked ? ' picked' : ''}`}
                  role={item.multiSelect ? 'checkbox' : 'radio'}
                  aria-checked={picked}
                  title={option.description ?? ''}
                  disabled={busy}
                  onClick={() => {
                    choose(option.label)
                  }}
                >
                  <span className="ask-option-label">{option.label}</span>
                  {option.description === undefined ? null : (
                    <span className="ask-option-desc">{option.description}</span>
                  )}
                </button>
              )
            })}
          </div>
        ) : null}
        {item.freeText ? (
          <div className="ask-free">
            <input
              className="ask-input"
              data-ask-input={index}
              autoFocus={item.options.length === 0}
              placeholder={item.multiSelect ? t('ask.placeholder.multi') : t('ask.placeholder.single')}
              value={draft.free}
              disabled={busy}
              onChange={(event) => {
                writeFree(event.target.value)
              }}
              onKeyDown={onFreeKeyDown}
            />
          </div>
        ) : null}
      </div>
      <div className="ask-foot" hidden={!open}>
        {items.length > 1 ? (
          <div className="ask-pager">
            <button
              type="button"
              className="ask-page"
              data-ask-page="prev"
              disabled={index === 0 || busy}
              title={t('ask.prev')}
              onClick={() => {
                setFocus(index - 1)
                setHint('')
              }}
            >
              ‹
            </button>
            <span className="ask-progress">
              {index + 1}/{items.length}
            </span>
            <button
              type="button"
              className="ask-page"
              data-ask-page="next"
              disabled={isLast || busy}
              title={t('ask.next')}
              onClick={() => {
                setFocus(index + 1)
                setHint('')
              }}
            >
              ›
            </button>
          </div>
        ) : null}
        <span className="ask-hint" role="status">
          {hint}
        </span>
        <button
          type="button"
          className="btn-ghost ask-skip"
          disabled={busy}
          onClick={skipCurrent}
          title={t('ask.skip.tip')}
        >
          {t('ask.skip')}
        </button>
        <button
          type="button"
          className="btn-primary ask-submit"
          data-ask-submit={isLast ? 'submit' : 'next'}
          disabled={!answered(draft) || busy}
          onClick={continueFlow}
        >
          {isLast ? t('ask.submit') : t('ask.next')}
        </button>
      </div>
      {fault === null ? null : <div className="shell-composer-fault">{t('fault', { message: fault })}</div>}
    </div>
  )
}
