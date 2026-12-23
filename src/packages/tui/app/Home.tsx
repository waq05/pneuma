/**
 * 首页（空会话）的落地页：对齐 dsh-TUI 的 Launchpad（2026-11 用户实机截图口径）。
 *
 * 版面（内容区 = 帧高扣掉底部双角铭牌那一行）：
 *
 *   - 品牌块水平居中：5 行点阵 `PNEUMA` + 一行 tagline；
 *   - 空两行后是**定宽输入框**（`min(内容列-4, 72)`，宽屏封顶 72 列，dsh Launchpad 同款），
 *     左右居中；
 *   - 框下一行参数：`模型 · effort · 模式 · 权限`，左对齐输入框内文（缺哪段省哪段）；
 *   - 再空一行是 Tips（`● …`，键位与 `/help` 那类常驻提示）；
 *   - 最后一行双角铭牌：左工作目录、右版本号——这一行是整块版面的锚，永远在底边。
 *
 * 整块在可用高度里**竖直居中**，且以底部留白锚定（`justifyContent="flex-end"` +
 * 算好的 `paddingBottom`）：输入框自身的高度变化（命令面板弹出、多行草稿、附件芯片）
 * 让整块往上长，输入框位置不动。ink 6 上游的 Box 没有 absolute 偏移，照抄 dsh 的
 * `OverlayAbove`（bottom: '100%'）画不出来——只能靠这条底部锚定换同样的观感。
 *
 * 矮屏/窄屏阶梯整块撤，顺序对齐 dsh：「先撤最占地方的」——Tips → 点阵大字 → tagline
 * （大字撤掉后 tagline 退化成 `✦ Pneuma` 词标）。输入框永远最后走。
 *
 * 点阵字形与渐变算法从旧的 `Welcome.tsx` 搬过来（0.6.58 批一的资产），品牌块现在
 * 只活在首页：对话页从第一条消息开始（dsh 的 launchpad → chat 同构）。
 *
 * @module dsc-tui/app/Home
 */
import { Box, Text, useStdout } from 'ink'
import { useEffect, useState, type JSX, type ReactNode } from 'react'
import type { RuntimeSurfaces } from '@pneuma/runtime/contract.js'
import { DSC_VERSION } from '@pneuma/runtime/core/version.js'
import { shortCwd } from '@pneuma/runtime/core/text-format.js'
import { displayWidth } from './display-width.js'
import { shimmerColor, StarfieldSpaces, StarTagline } from './motion.js'
import { modelSetupHint, type ModelSetupKind } from './model-setup.js'
import { PAD, PALETTE, STATUS_COLOR, TEXT } from './theme.js'
import { useTick } from './ticker.js'

/** 参数段之间的分隔符（两侧各两格，对齐 dsh 的 PARAM_SEPARATOR）。 */
const PARAM_SEPARATOR = '  ·  '

/** 5 行 × 5 列点阵字形（方块字，参照 dsh splashFonts 的 bold 款）。 */
const GLYPHS: Record<string, string[]> = {
  M: ['█   █', '██ ██', '█ █ █', '█   █', '█   █'],
  U: ['█   █', '█   █', '█   █', '█   █', '▀▀▀▀▀'],
  S: ['▀▀▀▀█', '█    ', '▀▀▀▀ ', '    █', '▀▀▀▀▀'],
  E: ['█████', '█    ', '████ ', '█    ', '█████'],
  C: ['█████', '█    ', '█    ', '█    ', '█████'],
  O: ['█████', '█   █', '█   █', '█   █', '█████'],
  D: ['████ ', '█   █', '█   █', '█   █', '████ '],
  P: ['█████', '█   █', '█████', '█    ', '█    '],
  N: ['█   █', '██  █', '█ █ █', '█  ██', '█   █'],
  A: ['█████', '█   █', '█████', '█   █', '█   █'],
  ' ': ['   ', '   ', '   ', '   ', '   '],
}

/** 一个词的 5 行点阵（字形间 1 列空隙）。 */
const wordRows = (word: string): string[] => {
  const rows = ['', '', '', '', '']
  for (const char of word) {
    const glyph = GLYPHS[char] ?? GLYPHS[' ']
    for (let r = 0; r < 5; r += 1) rows[r] += `${glyph[r]} `
  }
  return rows.map((row) => row.trimEnd())
}

/** hex → rgb → 线性插值 → hex（大字的行渐变）。 */
const lerpColor = (from: string, to: string, t: number): string => {
  const channel = (text: string, offset: number): number =>
    Number.parseInt(text.slice(offset, offset + 2), 16)
  const mix = (a: number, b: number): number => Math.round(a + (b - a) * t)
  const r = mix(channel(from, 1), channel(to, 1))
  const g = mix(channel(from, 3), channel(to, 3))
  const b = mix(channel(from, 5), channel(to, 5))
  return `#${[r, g, b].map((part) => part.toString(16).padStart(2, '0')).join('')}`
}

/**
 * 一行点阵按渐变色渲染；开场 300ms 后扫一趟光（~2s），播完即停。
 * 首帧（tick=0 且延迟未到）与静态版逐字节相同，整屏快照不受动效影响。
 */
function BigWord({ rows, animations }: { rows: string[]; animations: boolean }): JSX.Element {
  const [active, setActive] = useState(false)
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!animations) return undefined
    const timer = setTimeout(() => {
      setActive(true)
    }, 300)
    return () => clearTimeout(timer)
  }, [animations])
  const frame = useTick(90, active && !done)
  useEffect(() => {
    if (active && frame >= 24) setDone(true)
  }, [active, frame])
  const progress = active && !done && frame > 0 ? Math.min(1, frame / 22) : 0
  return (
    <Box flexDirection="column">
      {rows.map((row, index) => {
        const base = lerpColor(PALETTE.brand, PALETTE.pale, index / 4)
        const color = progress > 0 ? shimmerColor(base, index / 4, progress) : base
        return (
          <Text key={index} bold color={color}>
            {row}
          </Text>
        )
      })}
    </Box>
  )
}

/** 参数行的一段：模型段带主题紫且加粗（对齐 dsh 的 autoAccept 着色），其余暗淡。 */
interface ParamPart {
  key: string
  text: string
  colored: boolean
}

/** 面值取显示名：找不到当前 id 就退回 id 本身（与状态栏同一口径）。 */
const labelOf = (options: readonly { id: string; label: string }[], current: string): string =>
  options.find((option) => option.id === current)?.label ?? current

/** 按显示宽度截尾（CJK 双宽安全），给 Tips 那一行用。 */
const clip = (text: string, max: number): string => {
  if (max <= 0) return ''
  if (displayWidth(text) <= max) return text
  let width = 0
  let out = ''
  for (const char of text) {
    const next = width + displayWidth(char)
    if (next > max - 1) break
    width = next
    out += char
  }
  return `${out}…`
}

/**
 * 首页落地页。
 *
 * @param model - 当前模型名（只显示名字，不带端点前缀）。
 * @param effort - 思考强度。
 * @param surfaces - 模式 / 权限两个轴（参数行取它们的显示名）。
 * @param cwd - 工作目录（左下角铭牌，长路径按 `shortCwd` 收尾）。
 * @param tips - Tips 行文字（键位与 `/help` 这类常驻提示）；空串 = 不画。
 * @param reserveRows - 输入框在「单行 3 行盒」之外还占几行（补全面板 8 行、多行草稿每行 1、
 *   附件芯片 1…）。整块版面按它留位置；少了这一项，面板一开整块超出可用高度，
 *   ink 的 flex 会把带边框的输入盒压扁（边框与文字挤到同一行）。
 * @param children - 输入框渲染函数：本组件把自己的定宽算好传进去，保证输入框与
 *   参数行、补全卡片同宽（调用方不用重复一遍公式）。
 */
export function Home({
  model,
  effort,
  surfaces,
  cwd,
  tips,
  setup = null,
  reserveRows = 0,
  animations = true,
  starfield = true,
  children,
}: {
  model: string
  effort: string
  surfaces: RuntimeSurfaces
  cwd?: string
  tips?: string
  /** 首启模型引导（无端点 / 缺 Key）；null = 已配好或旧宿主不支持，不占版面。 */
  setup?: ModelSetupKind | null
  reserveRows?: number
  /** 界面动效总开关（缺省开启；关掉后大字/标语静态）。 */
  animations?: boolean
  /** 新会话星光（首页标语明灭；与 animations 是「且」关系）。 */
  starfield?: boolean
  children: (width: number) => ReactNode
}): JSX.Element {
  const { stdout } = useStdout()
  // 非 TTY（快照/管道）不动：整屏快照要逐字节稳定，重定向输出也不该有空转定时器。
  const interactiveAnimations = animations && stdout?.isTTY === true
  const columns = stdout?.columns ?? 100
  const rows = stdout?.rows ?? 24
  /** 内容区列数：App 根盒左右各 2 列页边距。 */
  const contentColumns = Math.max(20, columns - PAD.page * 2)
  /** 输入框宽度（dsh Launchpad 同款公式）：窄屏按内容收，宽屏封顶 72。 */
  const cardWidth = Math.max(8, Math.min(contentColumns - 4, 72))
  /** 可用行数：帧高（终端行数 − 1）扣掉双角铭牌那一行。 */
  const available = Math.max(1, rows - 2)

  // 参数行：缺哪段省哪段（模型 → 思考强度 → 模式 → 权限，对齐 dsh 的显示顺序）。
  const params: ParamPart[] = []
  if (model !== '') params.push({ key: 'model', text: model, colored: true })
  if (effort !== '') params.push({ key: 'effort', text: effort, colored: false })
  params.push({ key: 'mode', text: labelOf(surfaces.mode.options, surfaces.mode.current), colored: false })
  params.push({ key: 'policy', text: labelOf(surfaces.policy.options, surfaces.policy.current), colored: false })
  const paramWidth = params.reduce(
    (sum, part, index) => sum + displayWidth(part.text) + (index === 0 ? 0 : displayWidth(PARAM_SEPARATOR)),
    0,
  )
  const showParams = cardWidth - 4 >= paramWidth

  // 阶梯：块内除输入框外的静态行数；放不下就按「Tips → 大字 → tagline → 呼吸留白」撤
  // （dsh 同款顺序：先撤最占地方的立绘，再撤词标，最后才收呼吸留白；输入框永远最后走）。
  let showLogo = contentColumns >= 40
  let showTagline = true
  let showTips = tips !== undefined && tips !== ''
  let showSetup = setup !== null
  let heroGap = 2
  /** 输入框本体（单行）固定 3 行：上边框 + 内容 + 下边框；面板/多行草稿由 `reserveRows` 补。 */
  const composerRows = 3 + Math.max(0, reserveRows)
  const blockRows = (): number =>
    (showLogo ? 5 : 0) +
    (showTagline ? 1 : 0) +
    heroGap +
    composerRows +
    (showParams ? 1 : 0) +
    (showSetup ? 2 : 0) +
    (showTips ? 2 : 0)
  while (blockRows() > available) {
    if (showTips) {
      showTips = false
      continue
    }
    if (showLogo) {
      showLogo = false
      continue
    }
    if (showTagline) {
      showTagline = false
      continue
    }
    if (showSetup) {
      showSetup = false
      continue
    }
    if (heroGap > 1) {
      heroGap = 1
      continue
    }
    break
  }
  const padBottom = Math.max(0, Math.floor((available - blockRows()) / 2))
  // Tips 一行放得下才显示：`● ` 前缀占 2 列，正文按剩下的列数尾部截断（不折行、不顶出去）。
  const tipText = tips === undefined ? '' : clip(tips, contentColumns - 2)
  /** Tips 行的左缩进：按内容宽居中（`● ` 前缀 2 列一起算）。 */
  const tipIndent = Math.max(0, Math.floor((contentColumns - 2 - displayWidth(tipText)) / 2))
  /** 首启引导一行（超出截断，不折行顶出卡片）：按卡片内部可用宽度算，窄终端不截掉 /doctor。 */
  const setupText = showSetup && setup !== null ? clip(modelSetupHint(setup), Math.max(0, cardWidth - 4)) : ''
  // 左下角铭牌：路径短就用全路径（dsh 同款 `C:\Windows\System32`），太长才只留末两段。
  const cornerCwd = cwd === undefined || cwd === '' ? '' : displayWidth(cwd) <= Math.floor(contentColumns / 2) ? cwd : shortCwd(cwd)

  return (
    <Box flexDirection="column" width="100%" height="100%">
      <Box
        flexDirection="column"
        justifyContent="flex-end"
        flexGrow={1}
        minHeight={0}
        paddingBottom={padBottom}
        // 阶梯算准之前（面板刚开的那一帧）宁可把上面裁掉，也不让 ink 去压扁带边框的
        // 输入盒——裁掉的是大字顶部，压扁的是用户正在打字的框。
        overflow="hidden"
      >
        <Box flexDirection="column" alignItems="center" flexShrink={0}>
          {showLogo ? <BigWord rows={wordRows('PNEUMA')} animations={interactiveAnimations} /> : null}
          {showTagline ? (
            <StarTagline
              text={showLogo ? '✦ 把想法变成代码' : '✦ Pneuma'}
              animations={interactiveAnimations}
              starfield={starfield}
            />
          ) : null}
          <Box flexDirection="column" width={cardWidth} marginTop={heroGap} flexShrink={0}>
            {children(cardWidth)}
            {showParams ? (
              <Box flexDirection="row" paddingLeft={2} height={1}>
                {params.map((part, index) => (
                  <Text key={part.key}>
                    {index > 0 ? <Text {...TEXT.secondary}>{PARAM_SEPARATOR}</Text> : null}
                    <Text
                      color={part.colored ? PALETTE.merged : undefined}
                      bold={part.colored}
                      dimColor={!part.colored}
                    >
                      {part.text}
                    </Text>
                  </Text>
                ))}
              </Box>
            ) : null}
            {showSetup ? (
              <Box flexDirection="row" paddingLeft={2} marginTop={1} height={1}>
                <Text wrap="truncate">
                  <Text color={STATUS_COLOR.waiting}>●</Text>
                  <Text {...TEXT.secondary}> {setupText}</Text>
                </Text>
              </Box>
            ) : null}
          </Box>
          {showTips ? (
            // 不用「定宽 Box + 居中」：终端列数拿不到时（非 TTY 管道）ink 按 80 列排版，
            // 定宽盒子比它宽就会被 flex 从左边裁掉，`●` 和半句提示凭空消失。改成自己算
            // 左缩进、整行一个 Text——盒子比实际宽时最多右缘被裁，提示开头一定在。
            <Box width="100%" height={1} marginTop={1} flexShrink={0}>
              <Text wrap="truncate">
                <StarfieldSpaces
                  count={tipIndent}
                  animations={interactiveAnimations}
                  starfield={starfield}
                />
                <Text color={STATUS_COLOR.waiting}>●</Text>
                <Text {...TEXT.secondary}> {tipText}</Text>
              </Text>
            </Box>
          ) : null}
        </Box>
      </Box>
      <Box flexShrink={0} flexDirection="row" justifyContent="space-between">
        <Text {...TEXT.secondary}>{cornerCwd}</Text>
        <Text {...TEXT.secondary}>{`Pneuma v${DSC_VERSION}`}</Text>
      </Box>
    </Box>
  )
}
