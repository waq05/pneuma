/**
 * 插件作者看到的那个模块：`import { defineUiPlugin, useHostSnapshot } from '@dsc/ui'`。
 *
 * 加载器把这一份**原样**交给插件（`require('@dsc/ui')` 拿到它），
 * 所以插件 bundle 里不要内联它——只能当外部模块引用，这样壳与插件共用同一套类型与
 * 同一份实现（按类型写代码，按依赖换实现）。
 *
 * 刻意只放"写插件需要的东西"：槽位类型、组件 props 契约、宿主身份、运行时 hook、
 * defineUiPlugin。React 与 react-dom 也从白名单里拿（插件 bundle 里是 `require('react')`），
 * 不另开端口——否则 React 会有两份，hooks 立刻崩。
 *
 * @module dsc-ui-shell/plugin-api
 */
import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type {
  FactoryChildrenOf as FactoryChildrenOfMap,
  FactoryInputPropsOf as FactoryInputPropsOfMap,
  FactoryLocalInputPropsOf as FactoryLocalInputPropsOfMap,
  FactoryLocalNameOf as FactoryLocalNameOfMap,
  FactoryStoreOf as FactoryStoreOfMap,
  HostSnapshot,
  PropsStoreOf,
  SlotEntry,
  SlotKind,
  SlotKindOf as SlotKindOfMap,
  SlotMatchedOf as SlotMatchedOfMap,
  SlotOwnerOf as SlotOwnerOfMap,
  SlotRegistry,
  ThemeMode,
  UiHostInfo,
  UiPluginApi as CoreUiPluginApi,
  UiPluginModule,
  UiRuntimeApi,
  UiSlotApi,
} from '@dsc/ui-core'
import {
  subscribeDock,
  type DockReview,
} from '@dsc/ui-dockkit'
import { shellPage, subscribePage } from '@dsc/ui-runtime'

// 载体基元与槽名契约：终端壳的对应物在 `src/packages/ui-core/tui-plugin-api.ts`。
// 槽名两边导出同名常量——插件 import 它写注册目标，字符串字面量不散落。
export { Text } from '@dsc/ui-primitives'
export const TUI_SLOTS = {
  /** 通知盒下方的插件扩展行（list）：插件在这里放一行状态说明。 */
  noticeExtensions: 'tui.notice.extensions',
} as const

/**
 * ── 槽位契约表（D1）────────────────────────────────────────────────────────────
 *
 * 槽名 → `{ kind; owner?; matched? }`。壳与插件都用 `declare module '@dsc/ui'` 往上并键。
 * 为什么表声明在这个模块（而不是 @dsc/ui-core 再转出）：`declare module` 的合并只认
 * **词法相邻**的声明，re-export 不参与——声明必须落在插件 import 的那个模块里。
 * 壳在 `@dsc/ui-slots` 的 `slots.ts` 并进 9 个壳槽（E4 起那个包独立，相对路径退一层），
 * 插件就近并自己开出来的子槽（例：transcript 的 `transcript.toolview`）。
 */
export interface SlotMap {}

/** Factory 契约表（D2）：Factory 名 → `{ props; children?; slots?; store? }`。 */
export interface SlotFactoryMap {}

/** 表里的槽名（联合类型）；写错槽名在调用点就编不过。 */
export type SlotName = keyof SlotMap & string
/** 某个槽的形态。 */
export type SlotKindOf<K extends SlotName> = SlotKindOfMap<SlotMap, K>
/** 某个槽的 owner 份额（父在渲染调用点传的 props）。 */
export type SlotOwnerOf<K extends SlotName> = SlotOwnerOfMap<SlotMap, K>
/** 某个 chain 槽的 matched 类型（选择器返回值，组件 `matched` prop 从它推）。 */
export type SlotMatchedOf<K extends SlotName> = SlotMatchedOfMap<SlotMap, K>

/** Factory 名（表里的键）。 */
export type FactoryName = keyof SlotFactoryMap & string
/** Factory occurrence 的输入 props（父在 renderFactorySlot 调用点传的）。 */
export type FactoryInputProps<F extends FactoryName> = FactoryInputPropsOfMap<SlotFactoryMap, F>
/** 局部位置名。 */
export type FactoryLocalName<F extends FactoryName> = FactoryLocalNameOfMap<SlotFactoryMap, F>
/** 某个局部位置的输入 props。 */
export type FactoryLocalInputProps<F extends FactoryName, N extends FactoryLocalName<F>> =
  FactoryLocalInputPropsOfMap<SlotFactoryMap, F, N>
/** Factory 声明的普通子槽表。 */
export type FactoryChildren<F extends FactoryName> = FactoryChildrenOfMap<SlotFactoryMap, F>
/** Factory 声明的席位句柄（没声明是 undefined）。 */
export type FactoryStore<F extends FactoryName> = FactoryStoreOfMap<SlotFactoryMap, F>

/**
 * 壳交给插件组件的渲染能力（每个条目、每个 Factory occurrence 都有）。
 *
 * 为什么要交给组件而不是从 `ui.slots` 里直接渲染：槽是**位置**，位置归渲染它的人管。
 * 一个工具卡要在自己尾巴上留个洞，得由它说明「这个洞叫什么」，别人再往里放东西；
 * 这样 `renderSlot` 只能渲染本条目自己声明过的名字，拼错当场报装配错误。
 */
export interface SlotRenderApi<ChildKeys extends string = never> {
  /**
   * 渲染本条目声明过的子槽（没声明过的名字调用会抛装配错误）。
   *
   * 第三个参数是 chain 子槽**全体弃权**时的兜底：链上没人认领就画它（不给就画空）。
   * 为什么不写成 `renderSlot(...) ?? <兜底>`：返回值是渲染出口的元素、不是 null，调用点
   * 判不出「链上没人」。ChainOutlet 直接渲染这份兜底（不套 `.slot-entry`），所以内置内容
   * 的 DOM 位置不变；与 dsh 的 `RenderOpts.fallback` 同一件事。
   */
  renderSlot: <K extends ChildKeys & SlotName>(name: K, props?: SlotOwnerOf<K>, fallback?: ReactNode) => ReactNode
  /** 本条目声明出来的子槽名（诊断用）。 */
  childSlots: readonly string[]
  /** 渲染一次 Factory occurrence（定义缺席画 fallback）——D2 的复用面。 */
  renderFactorySlot: RenderFactorySlot
}

/**
 * Factory 定义与局部组件共享的注册面（定义声明的 children 渲染 + Factory 渲染 + 席位）。
 * 局部组件与定义组件收到的是**同一份**，所以局部位置也能开自己的子槽、读同一个席位。
 */
export type FactoryRegistrationShare<F extends FactoryName> = SlotRenderApi<keyof FactoryChildren<F> & string> & PropsStoreOf<FactoryStore<F>>

/** 父按 occurrence 选的局部组件（或定义自己给的 fallback）。 */
export type FactoryLocalProps<F extends FactoryName, N extends FactoryLocalName<F>> = FactoryLocalInputProps<F, N> & FactoryRegistrationShare<F>

export type FactoryLocalComponent<F extends FactoryName, N extends FactoryLocalName<F>> = (
  props: FactoryLocalProps<F, N>,
) => ReactNode

/** 定义内部选局部组件的 hook（返回组件；父没选就用 fallback）。 */
export type UseFactorySlot<F extends FactoryName> = <N extends FactoryLocalName<F>>(
  name: N,
  fallback: FactoryLocalComponent<F, N>,
) => (props: FactoryLocalInputProps<F, N>) => ReactNode

/** Factory 定义组件收到的完整 props：occurrence 输入 + 注册面 + useFactorySlot。 */
export type FactoryComponentProps<F extends FactoryName> = FactoryInputProps<F>
  & FactoryRegistrationShare<F>
  & { useFactorySlot: UseFactorySlot<F> }

/**
 * 渲染一次 Factory occurrence：父传 occurrence 输入，`options.slots` 按本次 occurrence
 * 选局部组件（没选的位置由定义自己的 fallback 顶上）；定义缺席画 `options.fallback`。
 */
export type RenderFactorySlot = <F extends FactoryName>(
  name: F,
  props?: FactoryInputProps<F>,
  options?: {
    slots?: Partial<{ [N in FactoryLocalName<F>]: FactoryLocalComponent<F, N> }>
    fallback?: ReactNode
  },
) => ReactNode

/**
 * 槽条目组件收到的 props：owner 份额 + （chain 的）matched 份额 + 渲染能力 + 席位份额。
 *
 * 写组件时按这个别名声明 props，`register` 的约束就按它校验（拼错槽名、拿错 owner、
 * 漏声明子槽都会在调用点报错）。三个可选参数的缺省就是「无 owner / 无子槽 / 非 chain」。
 */
export type SlotComponentProps<
  Owner = Record<never, never>,
  ChildKeys extends string = never,
  Matched = never,
  Store = undefined,
> = Owner
  & ([Matched] extends [never] ? object : { matched: Matched })
  & SlotRenderApi<ChildKeys>
  & PropsStoreOf<Store>

/**
 * 浏览器壳里「组件」就是 React 组件。
 *
 * 写成 `(props: never) => ReactNode` 是刻意的（D1）：注册位的约束靠参数逆变做起——
 * 任何声明了具体 props 的组件都天然满足「props=never」这个宽形状，而真正的 props
 * 检查发生在 `register` 调用点（约束要求组件装得下组装出来的 props）。写 `any` 会把
 * 那层检查整个挡掉（这正是收窄前的问题）。
 */
export type UiComponent = (props: never) => ReactNode

/** 壳内部的槽位注册表：渲染与诊断都要用到壳的那几个能力（订阅、退位、故障表）。 */
export type UiSlots = SlotRegistry<UiComponent, SlotMap, SlotFactoryMap>

/** 插件 `apply(ui)` 拿到的那一份（核心定义 + 组件类型特化，不再手抄一遍）。 */
export type UiPluginApi = CoreUiPluginApi<UiComponent, SlotMap, SlotFactoryMap>

/** 插件 bundle 要导出的形状。 */
export type UiPlugin = UiPluginModule<UiComponent, SlotMap, SlotFactoryMap>

/**
 * 标识函数：`export default defineUiPlugin({ apply })`。
 * 作用只是让类型检查提前发现「apply 写错了」「组件类型不对」这类笔误。
 */
export function defineUiPlugin(module: UiPlugin): UiPlugin {
  return module
}

/** 宿主状态的那几个字段（快照里的 status）；宿主换形状时这里是唯一要改的地方。 */
export interface HostStatusView {
  sessionId: string | null
  model: string
  effort: string | null
  turnState: string
  usage: { inputTokens: number; outputTokens: number } | null
  contextWindow?: number
}

/**
 * 从快照里取状态字段。取不到就给 null——插件不必自己写一遍防御式解构。
 * @param snapshot - `useHostSnapshot()` 的返回值
 */
export function hostStatus(snapshot: HostSnapshot | null): HostStatusView | null {
  if (snapshot === null) return null
  const status = snapshot['status']
  if (status === null || typeof status !== 'object') return null
  const record = status as Record<string, unknown>
  const usage = record['usage']
  return {
    sessionId: typeof record['sessionId'] === 'string' ? record['sessionId'] : null,
    model: typeof record['model'] === 'string' ? record['model'] : '',
    effort: typeof record['effort'] === 'string' ? record['effort'] : null,
    turnState: typeof record['turnState'] === 'string' ? record['turnState'] : 'unknown',
    usage:
      usage !== null && typeof usage === 'object'
        ? {
            inputTokens: Number((usage as Record<string, unknown>)['inputTokens'] ?? 0),
            outputTokens: Number((usage as Record<string, unknown>)['outputTokens'] ?? 0),
          }
        : null,
    ...(typeof record['contextWindow'] === 'number' ? { contextWindow: record['contextWindow'] } : {}),
  }
}


/**
 * ── 原生桥与读色 ───────────────────────────────────────────────────────────────
 *
 * `getHostNative` / `useHostNative` / `HostNative` / `readCssColor` / `readCssValue` /
 * `toHexColor` 的实现住 `@dsc/ui-primitives`（`native.ts` / `css.ts`），由文件尾
 * 那句整包转出交给插件。为什么挪下去：壳自己（`ui-runtime` 的 appearance、`ui-layout` 的 app）
 * 也要用它们，实现留在这一层就得让下层反过来引 `@dsc/ui`——包间成环（E4 收尾剪掉的）。
 * 两条路（插件与壳）取到的仍是**同一份实现**（同一个模块实例）。
 */

/**
 * ── 外观改动的请求口（插件写、壳落地）────────────────────────────────────────────
 *
 * 为什么不让插件直接调 `applyAppearance`：那份实现的模块级状态（最近一次报出去的控件条
 * 颜色、跟随系统的监听）**只能有一份**——插件 bundle 里内联一份就会出现两个 applier
 * 各记各的状态。所以插件只说"改成这样"，落地由壳里那一份做。
 *
 * 用法与写入顺序（照旧界面的口径）：先 `requestAppearance(patch)` 让界面立刻跟手，
 * 再 `setUiPrefs(patch)` 落盘；写失败就再 `requestAppearance(原值)` 回滚。
 */
export type AppearancePatch = {
  themeMode?: ThemeMode
  /**
   * 字号缩放倍数。
   *
   * @deprecated 由 {@link AppearancePatch.textSizePx} 取代；旧插件仍可能发，壳会忽略它。
   *   两者同时出现时以 `textSizePx` 为准（倍率只是 `textSizePx ÷ 14` 的派生值）。
   */
  fontSize?: number
  /** 正文 px（10–22，默认 14）：字号的真源。 */
  textSizePx?: number
  /** 正文字体列表；空串 = 用内置栈。壳按 `normalizeFontList` 归一后再写 CSS 变量。 */
  textFontFamily?: string
  /** 代码字体列表；空串 = 用内置栈。 */
  codeFontFamily?: string
  density?: 'compact' | 'standard' | 'roomy'
  /** 动效开关（与 `ui.motion` 同形）；改完即时落到 `data-motion` / `data-starfield`。 */
  motion?: { animations: boolean; starfield: boolean }
}

const appearanceListeners = new Set<(patch: AppearancePatch) => void>()

/** 请求壳把外观改成这样（没有监听者时是空操作——插件单独跑时不该崩）。 */
export function requestAppearance(patch: AppearancePatch): void {
  for (const listener of appearanceListeners) listener(patch)
}

/** 壳注册外观落地函数；返回退订。 */
export function onAppearanceRequest(listener: (patch: AppearancePatch) => void): () => void {
  appearanceListeners.add(listener)
  return () => {
    appearanceListeners.delete(listener)
  }
}

/**
 * ── 右侧栏（dock：多页签面板）─────────────────────────────────────────────────
 *
 * 插件这样用：`registerDockTab` 报名自己那种页签（kind → 图标 / 标题 / 渲染组件，
 * 见 `DockTabKindMeta`），壳的页签条与页签体照它画；开合、分栏、全屏、拖拽都归壳。
 * 布局按会话走（`useDockSurface`）；打开动作走 `dockActions` / `openDockTab`。
 */
export {
  setDockPreview,
  /** 开预览页签并顺手挂上这道改动的差异快照（页签头部可切「改动」视图）。 */
  setDockFileView,
  setDockReview,
  /** 把某个子智能体的运行记录开到右侧栏（队友行、状态面板点一行都走它）。 */
  setDockSubagent,
  /** 把某个后台活（作业 / 终端会话）的只读输出面开到右侧栏（状态面板「终端」区点一行走它）。 */
  setDockWorkOutput,
  /** 展开右侧栏并开一张新的浏览器页签（Ctrl+T、网页自己 `window.open` 都走它）。 */
  openDockBrowserTab,
  registerDockTab,
  dockActions,
  openDockTab,
  useActivePreviewPath,
  useDockPatchSource,
  useDockReview,
  useDockSurface,
} from '@dsc/ui-dockkit'
export { subscribeDock, dockSurface } from '@dsc/ui-dockkit'
export type { DockReview, DockTabBodyProps, DockTabKindMeta } from '@dsc/ui-dockkit'

/**
 * ── 主区整页（插件中心这类「顶上来的整页」）────────────────────────────────────
 *
 * 页条目注册在 `shell.page` 槽里，自己读 `useShellPage()` 比对自己的 id：
 * 不是自己就返回 null。侧栏入口（或页自己的返回钮）写 `setShellPage`。
 *
 * 三个读 hook（页 / 正文脸 / 聚焦步骤）都**实现**在 `@dsc/ui-runtime`（那份状态的
 * 同一个模块里），这里只转出——壳自己也要读它们，实现放这一层就会让下层反过来引
 * `@dsc/ui`（包间成环，E4 收尾时沉下去的）。
 */
export { setShellPage, useShellPage } from '@dsc/ui-runtime'

/** 槽名常量表也从这里转出去：插件写 `SLOT.header` 比手打字符串不容易错。 */
export { SIDEBAR_USER_ACTION_SLOT, SLOT, type ShellSlot } from '@dsc/ui-slots'
export { subscribePage, shellPage } from '@dsc/ui-runtime'

/**
 * ── 正文区的两张脸（对话 / 轨迹）──────────────────────────────────────────────
 *
 * 顶栏页签、会话右键的「查看轨迹」、工具行的「在轨迹中查看」药丸都往这里写；
 * 轨迹插件读 `useThreadView()` 决定画不画、读 `useTraceFocus()` 拿一次性聚焦目标。
 */
import { clearTraceFocus, openTrace, setThreadView, shellThreadView, subscribeThreadView, traceFocusStep } from '@dsc/ui-runtime'
export { clearTraceFocus, openTrace, setThreadView, subscribeThreadView, traceFocusStep, shellThreadView }
export { useThreadView, useTraceFocus } from '@dsc/ui-runtime'
export type { ThreadView } from '@dsc/ui-runtime'


export { useChannelStatus, useHostChannel, useHostError, useHostSelector, useHostSnapshot } from '@dsc/ui-runtime'
export { useTodayUsage, type TodayUsage } from '@dsc/ui-runtime'
// 旁问的流式增量（`event: ask`）：插件只要一个回调，不必认识 SSE。
export { useAskStream } from '@dsc/ui-runtime'
export type { AskChunk } from '@dsc/ui-runtime'
// 等人的宿主方法（写类 dock op = 过审批卡）要用的长超时：30 秒的默认档会把「等你点卡」
// 报成「宿主超时」。插件里凡是会弹审批卡的调用都该带上它。
export { HUMAN_WAIT_TIMEOUT_MS, type InvokeOptions } from '@dsc/ui-runtime'
/**
 * 服务表的 React 订阅面（A1）：插件用它读别的插件提供的服务，并跟着服务的出现/消失
 * 换数据源（D3 的 status 面板靠它从本地轮询切到 team 的共享席位，无需刷新页面）。
 */
import { useService } from '@dsc/ui-core'
export { useService }

/**
 * ── 界面文案（每个包自带中英对照）─────────────────────────────────────────────
 *
 * 语言从启动图的 `host.language` 读一次（`config.yaml` 的 `language:`，内核经启动图带下来），
 * 每个包在 `locale/ui.zh.json` / `ui.en.json` 里放自己的键值，入口建一个取词器：
 *
 * ```ts
 * import { createT } from '@dsc/ui'
 * import zh from '../locale/ui.zh.json'
 * import en from '../locale/ui.en.json'
 * const t = createT({ zh, en })
 * ```
 *
 * 中文是语义真源：英文缺某条回落中文，不会显示键名或空白。
 */
export { createT, normalizeLanguage, uiLanguage } from '@dsc/ui-core'
export type { UiLanguage, UiMessages } from '@dsc/ui-core'

/**
 * ── 动作表（A1）────────────────────────────────────────────────────────────────
 *
 * 全局、无参的动作只有一份登记处：命令面板、首屏能力卡、设置导航都从这里读。
 * 为什么要这张表：同一件事（打开设置某页、往输入框写一段提示词）原先在命令面板、
 * 首屏卡片、侧栏三处各写一份，加一条要改三处，改漏了就会出现「面板里有、卡片里没有」。
 *
 * 边界：只放**不需要参数**的动作。针对某一条会话的（归档这一条、分叉这一条）参数各不
 * 相同，留在会话自己的右键菜单里——硬塞进来会让每个调用点都得先造一份假参数。
 *
 * 表归 `actions` 插件实现（`ui.provide('actions', …)`）；这里只有契约与读 hook，
 * 所以插件即使没装动作表也编得过，只是读到空表。
 */
export interface UiAction {
  /** 稳定 id：去重与排序都按它，同一个 id 重复登记时后一条被忽略并告警。 */
  id: string
  /** 动词短语（面板一行、菜单一行都用这一条文案）。 */
  label: string
  /** 一行说明：命令面板右侧的灰字、能力卡的副标题。 */
  hint?: string
  /** 分组标题（「会话」「页面」「设置」「提示词」…）；命令面板按它分段。 */
  group?: string
  /** 额外的搜索词：标签里没出现、但用户可能打出来的字（例如「归档 archive」）。 */
  keywords?: readonly string[]
  /** 键位显示串（例如 `Ctrl+K`）。只用于展示，真实按键归各处监听。 */
  shortcut?: string
  /** 是否进命令面板，默认进。只给首屏用、不适合全局搜的可以关掉。 */
  palette?: boolean
  run(): void
}

/** 动作表的读写面（`actions` 插件 provide 的那份）。 */
export interface ActionsHandle {
  /** 登记一组动作（同一个 owner 再登记就是整组替换）；返回注销函数。 */
  register(owner: string, actions: readonly UiAction[]): () => void
  /** 当前全部动作（引用稳定：没变过就是同一个数组）。 */
  list(): readonly UiAction[]
  /** 订阅变化（命令面板用它与 `useActions` 跟上后登记进来的条目）。 */
  subscribe(listener: () => void): () => void
}

/** 动作表在服务表里的名字。 */
export const ACTIONS_SERVICE = 'actions'

const NO_ACTIONS: readonly UiAction[] = Object.freeze([])
const noSubscribe = (): (() => void) => () => undefined
const noActions = (): readonly UiAction[] => NO_ACTIONS

/**
 * 读动作表。动作表插件没装时返回空表（调用方不必写防御分支）。
 *
 * @returns 当前全部动作，按登记顺序；变了会重渲染
 */
export function useActions(): readonly UiAction[] {
  const handle = useService<ActionsHandle>(ACTIONS_SERVICE)
  return useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.list ?? noActions, noActions)
}

/**
 * 席位的读 hook（D3）：拿到实例后按 selector 读（实例缺席给 undefined，调用方自行回落）。
 * 席位契约类型同址转出——插件写 handle 类型、action 表都从这里拿。
 */
export { useSeat } from '@dsc/ui-core'
export { defineStore } from '@dsc/ui-core'
export type { ActionsDecl, BakedActions, PropsStoreOf, SeatInstance, SnapshotSelectorHook, StoreHandle } from '@dsc/ui-core'
export type { ChannelStatus, HostHello } from '@dsc/ui-runtime'
export type { SlotEntry, SlotKind, UiHostInfo, UiRuntimeApi, UiSlotApi, HostSnapshot }
export type { MotionPrefsView } from '@dsc/ui-core'
// 基元库整包转出（E2 拆包后原来是经 `./icons` 转发壳整包转出的，导出面与那时**逐名相同**）：
// 插件 bundle 里 `import { IconPin } from '@dsc/ui'` 即可，不必各自内联一份 SVG。
// E6 起插件也可以直接按包名 `@dsc/ui-primitives` 取（平台种子，同一份实例）。
export * from '@dsc/ui-primitives'
// 彩色文件图标（vscode-icons 常用子集 + FileIcon 组件）与正文 token 粗估：
// 前者轮尾「文件已更改」卡 / 悬停预览 / 审查面板 / 文件树共用一份，
// 后者与宿主自动压缩同源（见 src/packages/ui-core/index.ts 的说明）——都在壳里只有一份实现。
export { FileIcon, fileIconName } from '@dsc/ui-primitives'
export { estimateTextTokens } from '@dsc/ui-core'
// 文本差异算法也转出去（工具卡的「将做的改动」要用；与宿主算轮尾差异同一份实现）。
export { diffLines, type DiffResult } from '@dsc/ui-core'
/**
 * 字体与字号的归一（`contract/fonts.ts`）也进插件面：设置页要画字号滑杆（px）与
 * 正文 / 代码两套字体列表，写回时得先归一成存得下的形状。
 *
 * 为什么必须转这一份而不是让设置页自己夹：夹取范围与归一规则在宿主、壳、设置页三处
 * 各写一遍就会漂——「设置页显示 16px、界面画 14px」这种偏差只在特定路径出现，编译期看不见。
 */
export {
  FONT_LIST_MAX_CHARS,
  FONT_SIZE_PX_DEFAULT,
  FONT_SIZE_PX_MAX,
  FONT_SIZE_PX_MIN,
  normalizeFontList,
  normalizeTextSizePx,
  textSizePxFromLegacy,
} from '@dsc/ui-core'
export { DEFAULT_MOTION_PREFS, normalizeMotionPrefs } from '@dsc/ui-core'
/**
 * 主题注册表与纯函数（设置页列主题选项、壳归一化与首帧校验共用契约里那一份）。
 * 加一套主题要改 `contract/theme.ts`、`tokens.css` 与 `ui-shell/public/theme.js`（并按契约补
 * `labelKey` 对应的界面字典条目），这里不再列白名单。
 */
export {
  DEFAULT_THEME_MODE,
  SYSTEM_DARK_THEME,
  SYSTEM_LIGHT_THEME,
  THEME_DEFINITIONS,
  THEME_IDS,
  THEME_MODES,
  isThemeId,
  isThemeMode,
  normalizeThemeMode,
  resolveThemeId,
  resolveThemeKind,
  themeDefinitionOf,
  themeKindOf,
} from '@dsc/ui-core'
export type { ThemeBootPaint, ThemeDefinition, ThemeId, ThemeKind } from '@dsc/ui-core'
/**
 * 模型能力枚举与中文标签（设置 → 模型页的思考档位 / 档位字段 / 输入模态三组勾选读它）：
 * 与宿主发请求时用的 `core/model-caps.ts` 是**同一份文件**（见 src/packages/ui-core/index.ts 的说明），
 * 界面上勾的四档与线上真发的字段不会各说各话。
 */
export {
  THINKING_LEVELS,
  THINKING_LEVEL_LABELS,
  THINKING_PARAMS,
  THINKING_PARAM_LABELS,
  MODALITIES,
  MODALITY_LABELS,
  EFFORT_WIRE_HINT,
  DEFAULT_CAPS,
} from '@dsc/ui-core'
// 壳内置平台层转出（web 值面独有；终端壳的 @dsc/ui 不导出 DOM 组件）：
// shiki / react-markdown / pdfjs 这些重依赖只在壳 vendor 里有一份（平台模块表里
// 没有它们，插件 bundle 不许自带），插件经这里用壳的实现，实现只有一份。
export { highlightLines, langForPath, type HighlightedLine } from '@dsc/ui-primitives'
export { DiffRows } from '@dsc/ui-primitives'
export { CodeView } from '@dsc/ui-primitives'
export { MarkdownView, type FsRead } from '@dsc/ui-primitives'
export { PdfView } from '@dsc/ui-primitives'
// Word / PowerPoint：与 PDF 同一条平台层（重依赖懒加载，插件 bundle 不自带）。
export { DocxView } from '@dsc/ui-primitives'
export { PptxView } from '@dsc/ui-primitives'
export { CsvView, XlsxView } from '@dsc/ui-primitives'
// 一次性反馈与确认框（桌面端 components/toast.ts / confirm.ts 的同构移植）：
// 插件的失败不能再「静默什么都没发生」，破坏性动作动手前先过确认框。
export { toastOk, toastErr } from '@dsc/ui-primitives'
export { confirmAction, type ConfirmSpec } from '@dsc/ui-primitives'
// 语音输入的判断函数：页面与宿主必须用同一套阈值（见 ui-core 里那段注释）。
export {
  VOICE_MIN_DURATION_MS,
  VOICE_SILENCE_PEAK,
  VOICE_WORKLET_PATH,
  classifyCapture,
  classifyGetUserMediaError,
  voiceWaveLevel,
} from '@dsc/ui-core'
// 宿主视图类型原样转出去：插件按它们写渲染，宿主改字段时插件这边编不过（而不是线上画空）。
export type {
  ApprovalAnswer,
  ArchivedPage,
  ArchivedSessionView,
  ApprovalDiffView,
  ApprovalPolicy,
  ApprovalReviewer,
  PermissionPresetSurface,
  PermissionPresetView,
  ApprovalRequestView,
  AskOptionView,
  AskUserView,
  BackgroundOutputView,
  BackgroundWorkView,
  ChangedFileView,
  CollaborationMode,
  ConnectionTestView,
  ContextSegmentsView,
  CreateWorktreeSessionInput,
  DiffHunkView,
  DiffLineView,
  EffortLevel,
  EffortMap,
  ForkSessionOptions,
  GitSurface,
  GoalView,
  LinkShareData,
  ManagedWorktreeView,
  ModeSurface,
  ModelChoiceView,
  ModelConfigView,
  Modality,
  NoticeMessageView,
  PairShareData,
  PlanDecision,
  PlanEntryView,
  PlanView,
  PolicySurface,
  PresetDraft,
  PresetFileView,
  PresetSurface,
  PresetView,
  ProviderDraft,
  ProviderModelView,
  ProviderView,
  QueuedMessageView,
  ScheduledTaskView,
  SessionRunState,
  SessionSummary,
  SettingsField,
  SettingsGroupView,
  SettingsMutation,
  SettingsSectionView,
  SettingsValue,
  SettingsValues,
  StatusView,
  SubagentCardView,
  TeammateView,
  TeamBoardView,
  ThemeMode,
  ThinkingLevel,
  ThinkingParam,
  TierOption,
  TodoItemView,
  TodoStatus,
  TodoView,
  TokenUsageView,
  ToolCallView,
  ToolEntryView,
  ToolStatus,
  TranscriptEntry,
  TurnEndReason,
  UiCommandView,
  UiDensity,
  UiFontSize,
  UiPrefsView,
  UsageDayView,
  UsageModelView,
  UsageStatsView,
  UserFileAttachment,
  VizCardView,
  LocalAsrLanguage,
  LocalAsrPhase,
  LocalAsrPrepareInput,
  LocalAsrStatusView,
  LocalAsrStep,
  VoiceSurface,
  VoiceStreamEvent,
  VoiceTranscribeInput,
  VoiceTranscribeView,
  WorktreeCreationView,
  WorktreeSurface,
  WorktreeUsageView,
} from '@dsc/ui-core'
