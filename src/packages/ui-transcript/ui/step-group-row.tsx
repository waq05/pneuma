/**
 * 阶段组头（对照 dsh 的 ChatGroupSeat.tsx:91-128 的 ProcessGroupHeader）：一行可点的小字，
 * 「类别图标 + 标题 + 同一排的实时任务详情 + 行尾箭头」，整行可点开合。
 *
 * 为什么是聚合标题而不是工具名清单：一阶段里可能压着十几次调用（read → grep → glob → bash），
 * 逐条列出来跟没折叠一样长。dsh 的组头只说「这一阶段干了哪类事」——
 * 「已读取文件，已搜索代码，执行了命令」——次数收进 data-step-counts 给自检用，不占人眼
 * （对照 conversation-nodes/step-process.ts:11-27）。
 *
 * 三处显隐与开合细节（都对照 dsh）：
 * - **未结束的组头带实时详情**：标题后面同一排跟「pnpm build」，回答「现在卡在哪一步」。
 *   取参数的键序在 process-groups.ts 的 DETAIL_KEYS，档位开关是 liveDetail（紧凑档
 *   不带）。0.6.46 到 0.6.68 期间详情独占一行（怕直播思考把整行撑出会话），2026-12-02
 *   用户要求改回同一排并列——截断交给详情自己的 `min-width: 0` 与右缘渐隐，理由见下面
 *   `<span className="step-fold-text">` 的注释。
 * - **标题至少保留 150ms**（useStableLiveTitle + liveTitleDecision）：不然一次多步工具轮里
 *   标题一秒跳好几次，读不出来。
 * - **图标位与箭头叠放，悬停或键盘聚焦时换成箭头**（dsh 的 .leading 里叠着
 *   .activityIcon 与 .chevron，ChatGroupSeat.tsx:117-121 与 README.zh.md:168）：
 *   静息一行只看「哪类活」，要动手时才把「能点」这件事显出来。
 *
 * 为什么整行是按钮而不是只有箭头可点：跟 ThinkingBlock / ToolCard 的紧凑行同款——
 * 三者在对话流里是紧挨着的「过程」条目，命中区不一样的话，扫视时要重新认一遍哪里能点
 * （对照 dsh 的 DisclosureRow expandOnRowClick，ReasoningRow.tsx:95）。
 *
 * 行尾原来是「N 项 + 常显箭头」两格（0.6.68）：本意是把「点开能放出几项」写在明面上。
 * 2026-11-07 去掉读数，只留箭头——条数说不出这一阶段干了什么，还把读者的注意力从类别
 * 拉到计数上；dsh 的组头也只有类别与箭头。箭头保留常显：同一条流里高一层的整轮总开关
 * （`.turn-fold`）也是常显箭头，两种折叠行用同一种语言。
 *
 * 「正在… / 已…」两套文案由 group.closed 决定（见 process-groups.ts 的 stepGroupTitle）。
 *
 * 现在**每个组都画组头**（2026-11-07 撤掉 10-31 的单条放平）：组里既有思考又有工具，
 * 一条思考 + 一次调用就是一个完整阶段，放平会把这层结构重新摊回平铺。
 * 「已完成分析」因此重新可达（组里只有思考、没有工具的那些阶段）。
 *
 * @module dsc-ui-shell/plugins/transcript/step-group-row
 */
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import {
  IconActivity, IconBolt, IconChevronDown, IconCode, IconEdit, IconFolder, IconGlobe, IconInfo,
  IconQueue, IconSearch, IconSpark, IconTerminal, IconTree, createT,
} from '@dsc/ui'
import {
  liveTitleDecision, liveTitleOf, sameLiveTitle, stepGroupTitle,
  type LiveProcessTitle, type ProcessActivity, type StepGroup,
} from './process-groups'
import { QueuedRoll } from './queued-roll'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/**
 * 类别 → 图标（对照 dsh 的 PROCESS_ICONS，ChatGroupSeat.tsx:37-52）。
 *
 * 尺寸统一 12px：组头是过程区里最小的一档字，图标跟着最上面那行标题走，
 * 比思考行/工具行自己的图标不显眼——它是分组说明，不是内容本身。
 */
const ACTIVITY_ICON: Record<ProcessActivity | 'thinking', ReactNode> = {
  thinking: <IconSpark size={12} />,
  read: <IconFolder size={12} />,
  readImage: <IconFolder size={12} />,
  search: <IconSearch size={12} />,
  write: <IconEdit size={12} />,
  edit: <IconEdit size={12} />,
  commands: <IconTerminal size={12} />,
  code: <IconCode size={12} />,
  webSearch: <IconGlobe size={12} />,
  webFetch: <IconGlobe size={12} />,
  browser: <IconGlobe size={12} />,
  subagents: <IconTree size={12} />,
  plan: <IconQueue size={12} />,
  questions: <IconInfo size={12} />,
  tools: <IconBolt size={12} />,
  // 生成媒体（2026-11-22）：与工具摘要里 `generate_video` 同一枚活动脉冲，不另造图形。
  media: <IconActivity size={12} />,
  // 显示媒体（2026-11-23）：`display_media` 只是把已有文件放上屏，与生成同一枚脉冲，不另造图形。
  display: <IconActivity size={12} />,
  // 看视频画面（2026-11-23）：`view_video` 抽帧喂视觉模型，也不是生成/显示，同一枚脉冲。
  watch: <IconActivity size={12} />,
}

/**
 * 让实时标题至少显示 150ms（对照 dsh 的 useStableLiveProcessTitle，ChatGroupSeat.tsx:58-81）。
 *
 * 时钟与判定分开：判定是 process-groups.ts 的纯函数 liveTitleDecision（能脱开 React 测），
 * 这里只管三件与 React 有关的事——记住「当前显示的是哪个标题」，到点换成**最新**的那一个
 * （不是排队时那一个：中间态直接跳过），以及组件卸载时把定时器收掉。
 *
 * 组一结束（active 为假）直接返回 desired：定稿的组头用聚合文案，不参与防抖。
 *
 * @param desired 此刻该显示的标题
 * @param active 这一组是不是还在跑
 */
function useStableLiveTitle(desired: LiveProcessTitle, active: boolean): LiveProcessTitle {
  const [shown, setShown] = useState(desired)
  const shownRef = useRef(shown)
  const wantedRef = useRef(desired)
  const shownAtRef = useRef(Date.now())

  useEffect(() => {
    wantedRef.current = desired
    if (!active) return
    const commit = (next: LiveProcessTitle): void => {
      shownRef.current = next
      shownAtRef.current = Date.now()
      setShown(next)
    }
    const decision = liveTitleDecision(shownRef.current, desired, Date.now() - shownAtRef.current)
    if (!decision.keep) {
      commit(desired)
      return
    }
    if (decision.waitMs <= 0) return
    const timer = setTimeout(() => {
      const next = wantedRef.current
      if (sameLiveTitle(shownRef.current, next)) return
      commit(next)
    }, decision.waitMs)
    return () => {
      clearTimeout(timer)
    }
    // 依赖里必须带 `preparing`：准备中与派发后可能给出**一模一样**的 activity + detail
    // （同一段参数，前缀读法与完整解析往往得到同一句话），少了这一位 effect 不重跑，
    // 组头就会在整个工具执行期间停在「准备运行命令」（2026-11-18 评审抓到的）。
  }, [active, desired.activity, desired.detail, desired.preparing])

  return active ? shown : desired
}

export function StepGroupRow(props: {
  group: StepGroup
  /**
   * 这一组现在展开没有。
   *
   * 已定稿的组默认收起（一轮跑完要看的是「走过哪几个阶段」，不是每一阶段的每一条）；
   * 跑动中的组同样默认收起（对照 dsh：组是 useDisclosure 的初始收起态，
   * ChatGroupSeat.tsx:136 与 use-disclosure.ts:12-13），那一刻「现在在干什么」由组头的
   * 实时详情承载——所以这一位与跑不跑无关，只认用户手点过的存档。
   */
  open: boolean
  /** 这一档要不要在组头里显示实时详情（dsh 的 liveProcessDetail：紧凑档为假）。 */
  showDetail: boolean
  onToggle(): void
  /**
   * 会话 / 组身份（切会话时座位按轮号复用，必须靠它换 key）：变了就重挂翻滚器，
   * 清掉旧会话的离开副本、队列与定时器。
   */
  resetKey?: string
}): JSX.Element {
  const closed = props.group.closed
  const live = useStableLiveTitle(liveTitleOf(props.group), !closed)
  // 图标与标题同源（对照 ChatGroupSeat.tsx:113）：已结束的组按次数最多的那一类，
  // 未结束的组按此刻在跑的那一类——两边要是不同源，会出现「标题说在读文件、图标是终端」。
  const activity: ProcessActivity | 'thinking' = closed
    ? props.group.counts[0]?.kind ?? 'thinking'
    : live.activity
  const label = stepGroupTitle(
    props.group.counts,
    closed,
    activity === 'thinking' ? undefined : activity,
    // 「准备读取文件」与「正在读取文件」是两句不同的话：模型还在吐参数 vs 工具真的开跑了
    live.preparing,
    props.group.aborted ?? 0,
  )
  const detail = closed || !props.showDetail ? '' : live.detail
  // 切换身份：类别 / 准备中 / 标题任一变化才翻滚（准备读取文件 ↔ 正在读取文件、换下一阶段）；
  // 同一个身份里详情继续长（参数前缀）只原地替换文本，不重播动画。
  const rollKey = `${activity}|${live.preparing ? 'prep' : 'run'}|${label}`
  // 次数与实时详情不上面面，但要留在 DOM 上：截图用例与探针靠它断言「这一组收进去几条什么类别的调用」
  const counts = props.group.counts.map((item) => `${item.kind}=${String(item.count)}`).join(',')
  // 提示语带上失败数：点一下会发生什么、里面有没有坑，读提示就能答（不必先点一次试）。
  // 条数不再进提示（2026-11-07）：组头与提示都不报「几项」，读数让位给「这一阶段干了什么」。
  const failNote = props.group.failures > 0 ? t('transcript.group.failNote', { count: props.group.failures }) : ''
  const tip = props.open
    ? t('transcript.group.collapseTip', { failNote })
    : t('transcript.group.expandTip', { failNote })
  return (
    <button
      type="button"
      className="step-fold"
      // 展开态走 data-open（与 .turn-fold 同一套写法），样式里靠它转箭头
      data-open={props.open ? '1' : undefined}
      data-step-group={`${String(props.group.roundIndex)}:${String(props.group.seq)}`}
      data-step-activity={activity}
      data-step-closed={closed ? '1' : undefined}
      data-step-counts={counts}
      data-step-size={props.group.size}
      data-step-detail={detail === '' ? undefined : detail}
      aria-expanded={props.open}
      data-tip={tip}
      onClick={(event) => {
        // 先把焦点落到组头自己身上再开合（对照 ChatGroupSeat.tsx:116 的
        // `event.currentTarget.focus(); toggle()`）：收起组体时，焦点如果正落在组里某个
        // 按钮上，那个按钮会随组体一起消失，键盘用户当场丢失位置。落到组头上就没有这个问题。
        event.currentTarget.focus()
        props.onToggle()
      }}
    >
      {/* 类别图标（左边一格）+ 行尾「N 项 + 箭头」（右边一格）。
          箭头常显：组头是一行能点开的折叠条，与它上面的整轮总开关（`.turn-fold` 的
          「用时 X」+ 常显箭头）同一种语言，静息也看得出能点（见 views.css 那一段注释）。 */}
      <span className="step-fold-leading" aria-hidden="true">
        <span className="step-fold-icon" data-step-icon>
          {ACTIVITY_ICON[activity]}
        </span>
      </span>
      {/* 标题与实时详情同一排（.step-fold-text 是一行 flex）：2026-12-02 用户报障
          「正在搜索代码 和 具体执行内容 现在是上下摆放，改成同一排并列」。
          原来分两行是为了让直播思考（上限 160 字）不把整行撑出会话（0.6.46 报障）——
          改成一排后仍由详情自己 `flex: 1 1 auto` + `min-width: 0` + 右缘渐隐收口，
          截断宽度是组头剩下的宽度，照样出不了会话；标题 `flex: none` 永远读得全。 */}
      <span className="step-fold-text">
        {/* 标题与实时详情作为一个整体翻滚（ZCode QueuedSummaryContent 同款节奏）：
            运行中的组切换阶段时旧内容向上退、新内容从下方进；已定稿组与 reduced-motion /
            jsdom 直接渲染最新内容（见 queued-roll.tsx）。 */}
        <QueuedRoll
          key={`${props.resetKey ?? ''}:${String(props.group.roundIndex)}:${String(props.group.seq)}`}
          contentKey={rollKey}
          enabled={!closed}
          grow={detail !== ''}
          content={(
            <>
              {/* 标题行：只报类别（2026-11-07 起，与 dsh 一致）。
                  10-30 到 11-06 期间这里还挂一句「· 文件路径」，本意是补一句「具体干了什么」，
                  实际上把组头读成了一条操作：读者看到「已读取文件 · D:\\...\\market.ts」，
                  不会再往下找「这一组还收了什么」。收起态的组头要回答的是「这一阶段干过哪类活」，
                  具体是哪个文件，点开就看得到。 */}
              <span className="step-fold-line">
                <span
                  className="step-fold-label"
                  // 跑动中的扫光：属性值就是 ::after 要复制的那串文字（见 styles.css 里那条共用规则）。
                  // 收口的组不给——它已经不动了，扫光反而像还在干活（对照 dsh 的 active={!data.closed}）。
                  data-shimmer={closed ? undefined : label}
                >
                  {label}
                </span>
              </span>
              {detail !== '' && (
                <span className="step-fold-detail" data-shimmer={detail}>
                  {detail}
                </span>
              )}
            </>
          )}
        />
        {/* 箭头跟在整排文字之后（而不是标题与详情之间）：这一排现在读起来是
            「图标 + 类别 + 在干什么 + ∨」，箭头放末尾才是「点这一行能展开」的位置；
            没有详情时它仍紧贴标题，与 2026-11-07 的观感一致（见 .step-fold-chevron 的注释）。 */}
        <span className="step-fold-chevron" data-step-chevron>
          <IconChevronDown size={12} />
        </span>
      </span>
      {/* 失败数（对照 codex 的「· N failed」）：组体默认收起，组头是唯一看得见的一行，
          失败的调用要在这里就露出来，用户才不用逐组点开去找出错的那一段。
          颜色走语义红，但只染这一个读数，标题照旧是过程区的灰——它是告警，不是新的层级。 */}
      {props.group.failures > 0 ? (
        <span className="step-fold-fail" data-step-failures={props.group.failures}>
          {t('transcript.group.failures', { count: props.group.failures })}
        </span>
      ) : null}
      {/* 被中止的调用单独一档（F-48 B2-3）：不算「已执行」活动、也不染成失败红，
          只在组头露一个中性读数，点开能看到具体是哪条停了。 */}
      {(props.group.aborted ?? 0) > 0 ? (
        <span className="step-fold-aborted" data-step-aborted={props.group.aborted}>
          {t('transcript.group.abortedNote', { count: props.group.aborted ?? 0 })}
        </span>
      ) : null}

    </button>
  )
}
