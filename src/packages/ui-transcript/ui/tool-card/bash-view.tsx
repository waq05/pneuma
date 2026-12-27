/**
 * `bash` 工具卡的专用渲染体：`$ 命令` / 输出 / 退出码徽章（差距清单 S4 的第一张专用卡）。
 *
 * 为什么单开一张：参考实现给命令行工具一张「命令 + 回显 + 退出码」的卡，而本仓所有工具
 * 共用一张通用卡——参数表里一行 `{"command":"…"}`、结果缩在「输出」那一格，读起来像参数
 * 而不是一次命令的执行记录。这里只换掉通用卡的「参数表 + 结果尾巴」两块，头部与页脚照旧
 * （见 `factory.tsx` 的 bash 分支）。
 *
 * **不做黑底终端**：本仓的版式与配色以旧桌面端为准、会话区行内风格参考 codex
 * （`docs/ui-design.md` §6.1），黑底是参考实现自己的视觉语言。外观直接沿用仓里已有的代码块
 * 那一档（等宽 + `--dsc-fill-quaternary` 底 + 1px `--dsc-stroke-3` 描边 + `--dsc-r-block`
 * 圆角，见 `views.css` 的 `.file-md pre`），只在它上面加一行 `$ 命令` 和一枚退出码徽章。
 *
 * 退出码从哪来：2026-12-21 起 `tools-default/bash.ts` 统一写四段式结果头
 * （`Exit code: N|unknown` / `Wall time` / `Total output lines` / `Output:`）；
 * 老会话日志里仍是「退出码 N」写在前两行。这里两种都解析，并把头从正文摘掉——
 * 正文里再出现一次就是同一句话两遍。`Exit code: unknown` 与「没有退出码行」分开：
 * 前者是命令被终止没拿到退出码，不能按成功退出码 0 画。
 *
 * 纯函数（{@link bashCommandOf} / {@link bashOutcomeOf}）不碰 React，调试与回归探针
 * （`scripts/ui-tool-bash-test.mjs`）在 Node 里复刻同一套正则核对分支。
 *
 * @module dsc-ui-shell/plugins/transcript/tool-card/bash-view
 */
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { IconChevronDown, createT, type ToolCallView } from '@dsc/ui'
import { formatDuration } from '@dsc/ui-primitives'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../../locale/ui.zh.json'
import en from '../../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/**
 * 宿主写在结果文本里的退出码那一行（旧格式）。
 *
 * 只看前两行：命令被终止时结果的第一行是终止原因（超时 / 用户取消），退出码那行因此
 * 可能落到第二行；再往后就是命令自己的输出，那里出现的「退出码 3」是输出内容，不是状态。
 */
const EXIT_LINE = /退出码 (\d+)/

/** 新四段式（2026-12-21 起）的头部行：Exit code / Wall time / Total output lines / Output。 */
const STRUCTURED_EXIT_LINE = /^Exit code: (\d+|unknown)$/
const STRUCTURED_WALL_LINE = /^Wall time: [\d.]+ seconds$/
const STRUCTURED_LINES_LINE = /^Total output lines: \d+$/
const STRUCTURED_OUTPUT_LINE = /^Output:$/

/** 一次 bash 结果解析出的退出信息。 */
export interface BashOutcome {
  /** 退出码；unknown 与老日志里没写退出码时都是 null */
  code: number | null
  /** 摘掉头部元信息后的正文 */
  body: string
  /** 四段式明确写了 `Exit code: unknown`（被终止没拿到退出码），与「没有退出码行」区分 */
  unknown?: true
}

/** 从参数 JSON 里取命令；不是 bash 形态（没有 command 字段）就返回 null。 */
export function bashCommandOf(argsText: string): string | null {
  if (typeof argsText !== 'string' || argsText === '') return null
  try {
    const parsed: unknown = JSON.parse(argsText)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const command = (parsed as Record<string, unknown>)['command']
    return typeof command === 'string' && command.trim() !== '' ? command : null
  } catch {
    // 参数还在流式吐出来的半截 JSON：取不到命令就当不是终端形态（回落通用卡）。
    return null
  }
}

/** 从结果文本里取退出码，并把头部元信息从正文里摘掉（兼容旧格式 `退出码 N`）。 */
export function bashOutcomeOf(resultText: string | undefined): BashOutcome {
  const text = (typeof resultText === 'string' ? resultText : '').replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  // 旧格式：前两行里的 `退出码 N`（老会话日志兼容；新格式头两行不会出现「退出码」）。
  const head = lines.slice(0, 2)
  for (let at = 0; at < head.length; at += 1) {
    const hit = EXIT_LINE.exec(head[at] ?? '')
    if (hit === null) continue
    // 整行摘掉（含它自己那一个换行）：其余正文原样保留，连输出自己的缩进都不 trim。
    const rest = [...lines.slice(0, at), ...lines.slice(at + 1)]
    return { code: Number(hit[1]), body: rest.join('\n') }
  }
  // 新四段式：四行头必须连续齐全（允许前面有网络抓取围栏那种一行前缀），
  // 避免命令输出里恰好出现一行 `Exit code: 7` 被误当成结果头。
  const headEnd = Math.max(0, Math.min(lines.length - 3, 4))
  for (let at = 0; at < headEnd; at += 1) {
    const hit = STRUCTURED_EXIT_LINE.exec(lines[at] ?? '')
    if (hit === null) continue
    if (!STRUCTURED_WALL_LINE.test(lines[at + 1] ?? '')) continue
    if (!STRUCTURED_LINES_LINE.test(lines[at + 2] ?? '')) continue
    if (!STRUCTURED_OUTPUT_LINE.test(lines[at + 3] ?? '')) continue
    const code = hit[1] === 'unknown' ? null : Number(hit[1])
    const body = lines.slice(at + 4).join('\n')
    return hit[1] === 'unknown' ? { code, body, unknown: true } : { code, body }
  }
  return { code: null, body: text }
}

/** 终端块的状态档：与 `data-bash-state` 的取值一一对应。 */
type BashState = 'running' | 'done' | 'failed' | 'rejected'

/**
 * 展示状态 → 终端块的状态档。
 *
 * `preparing`（参数还没到齐）与 `running` 同档：这一格只在展开体里渲染，而参数没到齐的卡
 * 本来就不可展开，到不了这里。`aborted`（用户按了停止）归到 `rejected` 那一档：
 * 两者都是「没跑出退出码」，只是下面那枚徽章的文案不同。
 */
function bashStateOf(status: ToolCallView['status']): BashState {
  if (status === 'running' || status === 'preparing') return 'running'
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  return 'rejected'
}

/** 退出码徽章的三档色：正常 / 非 0 / 没有数字（运行中、被拒、中止、跑挂）。 */
type ExitTone = 'ok' | 'bad' | 'none'

/** 徽章文案与色档：跑动中不写「退出码 0」（还没跑完就说 0 是错的）。 */
function exitViewOf(status: ToolCallView['status'], outcome: BashOutcome): { text: string; tone: ExitTone } {
  if (status === 'running' || status === 'preparing') return { text: t('transcript.tool.bashRunning'), tone: 'none' }
  if (outcome.code !== null) {
    return {
      text: t('transcript.tool.bashExit', { code: outcome.code }),
      tone: outcome.code === 0 ? 'ok' : 'bad',
    }
  }
  // 四段式明确写了 unknown：命令被终止没拿到退出码，不能按成功 0 画。
  if (outcome.unknown === true && (status === 'done' || status === 'failed')) {
    return { text: t('transcript.tool.bashExitUnknown'), tone: 'none' }
  }
  // 老格式里没写退出码行：工具算成功就是 0（宿主成功时本来就不写这一行）。
  if (status === 'done') return { text: t('transcript.tool.bashExit', { code: 0 }), tone: 'ok' }
  if (status === 'rejected') return { text: t('transcript.tool.bashRejected'), tone: 'none' }
  if (status === 'aborted') return { text: t('transcript.tool.bashAborted'), tone: 'none' }
  return { text: t('transcript.tool.bashFailed'), tone: 'none' }
}

/** 终端块：$ 命令（3 行预览 + 展开命令）/ 输出（5 行内滚）/ 退出码徽章。 */
export function BashBody({ call }: { call: ToolCallView }): ReactNode {
  // 命令取不到就画空串：调用方（factory）用 bashCommandOf 判过一道，到这里的 bash 卡必有命令。
  const command = bashCommandOf(call.argsText) ?? ''
  const outcome = bashOutcomeOf(call.resultText)
  const exit = exitViewOf(call.status, outcome)
  const duration = formatDuration(call.durationMs ?? null)
  /**
   * 输出原样交给 `<pre>`（保留自己的换行与缩进）。
   *
   * 两档空：
   * - **跑完了（`done`）真的一行都没有** → 画一句「（无输出）」，这是「命令执行过、它什么都
   *   没打印」；
   * - **还在跑** → 什么都不画。这一格的语义是「跑完了、没有输出」，跑动中写这句等于断言
   *   一件还没发生的事；徽章那格已经写着「运行中」，够读者判断了。没输出时连 `<pre>` 都
   *   不挂，这一格不白占高度。
   */
  const finished = call.status === 'done'
  const empty = outcome.body.trim() === ''
  const output = empty && finished ? t('transcript.tool.bashNoOutput') : outcome.body

  /**
   * 命令预览（对齐 ZCode 的 ExecuteCommand）：默认 3 行，超出才出现「展开命令」，
   * 展开到 10 行内滚。是否超出按真实换行测量（窄屏 / 字号变化都算数），降级环境没有
   * ResizeObserver 就只在首次量一次。
   */
  const cmdId = useId()
  const cmdRef = useRef<HTMLDivElement | null>(null)
  const [cmdExpanded, setCmdExpanded] = useState(false)
  const [cmdOverflowing, setCmdOverflowing] = useState(false)
  useLayoutEffect(() => {
    const element = cmdRef.current
    if (element === null || cmdExpanded) return undefined
    const measure = (): void => {
      setCmdOverflowing(element.scrollHeight > element.clientHeight + 1)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [command, cmdExpanded])

  return (
    <div className="tc-bash" data-bash-state={bashStateOf(call.status)}>
      <div className="tc-bash-command">
        <div
          id={cmdId}
          ref={cmdRef}
          className="tc-bash-cmd"
          data-expanded={cmdExpanded ? '1' : undefined}
          tabIndex={cmdExpanded ? 0 : undefined}
        >
          <span className="tc-bash-prompt" aria-hidden="true">
            $
          </span>
          <code>{command}</code>
        </div>
        {cmdOverflowing || cmdExpanded ? (
          <button
            type="button"
            className="tc-bash-cmd-toggle"
            aria-expanded={cmdExpanded}
            aria-controls={cmdId}
            onClick={() => {
              if (cmdRef.current !== null) cmdRef.current.scrollTop = 0
              setCmdExpanded(!cmdExpanded)
            }}
          >
            {cmdExpanded ? t('transcript.tool.collapseCommand') : t('transcript.tool.expandCommand')}
            <IconChevronDown size={11} className="tc-bash-cmd-toggle-chevron" />
          </button>
        ) : null}
      </div>
      {output === '' ? null : <pre className="tc-bash-out">{output}</pre>}
      <div className="tc-bash-meta">
        <span className="tc-bash-exit" data-exit={exit.tone}>
          {exit.text}
        </span>
        {duration === null ? null : <span className="tc-bash-time">{duration}</span>}
      </div>
    </div>
  )
}
