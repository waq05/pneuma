/**
 * 终端能力纯探测（只读入参 env/options，不做 I/O 或主动查询）。
 *
 * 覆盖：TTY/尺寸、TERM、颜色级别 0..3、OSC 8/52/9/777/22、bracketed paste、focus、
 * Kitty 键盘/图形、同步输出、Sixel、iTerm2 图片，以及 tmux/screen/WSL/SSH、屏幕阅读器
 * 与 reduced motion。终端协议支持基于 `TERM` / `TERM_PROGRAM` / 常见终端环境变量启发式
 * 判定；非 TTY、`TERM=dumb`、Linux console 下一律关闭交互协议。
 *
 * 同时导出终端序列辅助（鼠标/粘贴/focus 开关）、文本净化与 tmux DCS 透传包装。
 *
 * @module dsc-tui/app/capabilities
 */

export type ColorLevel = 0 | 1 | 2 | 3

export type CapabilityEnv = Record<string, string | undefined>

export interface DetectCapabilitiesOptions {
  /** 不传时以 `TERM` 存在且不是 `dumb` 推断为 TTY。 */
  isTTY?: boolean
  /** 不传时读 `COLUMNS`，再退回 80。 */
  columns?: number
  /** 不传时读 `LINES`，再退回 24。 */
  rows?: number
  platform?: string
  screenReader?: boolean
  reducedMotion?: boolean
}

export interface TerminalCapabilities {
  isTTY: boolean
  term: string
  columns: number
  rows: number
  colorLevel: ColorLevel
  supportsOsc8: boolean
  supportsOsc52: boolean
  supportsOsc9: boolean
  supportsOsc777: boolean
  supportsOsc22: boolean
  supportsBracketedPaste: boolean
  supportsFocusEvents: boolean
  supportsKittyKeyboard: boolean
  supportsSynchronizedOutput: boolean
  supportsKittyGraphics: boolean
  supportsSixel: boolean
  supportsITerm2Images: boolean
  isTmux: boolean
  isScreen: boolean
  isWsl: boolean
  isSsh: boolean
  screenReader: boolean
  reducedMotion: boolean
}

export type MouseTrackingMode = 'off' | 'click' | 'drag' | 'move' | 'all'

const ANSI_SEQUENCE_PATTERN =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|P[^\x9c]*(?:\x1b\\|\x9c)|[()][0-9A-Za-z]|[ -/]*[@-~])/g
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
const BIDI_PATTERN = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

function envValue(env: CapabilityEnv, key: string): string {
  const value = env[key]
  return typeof value === 'string' ? value : ''
}

function hasNonEmpty(env: CapabilityEnv, ...keys: string[]): boolean {
  return keys.some((key) => envValue(env, key) !== '')
}

function readBooleanEnv(env: CapabilityEnv, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const raw = env[key]
    if (raw === undefined) continue
    const value = raw.trim().toLowerCase()
    if (value === '') continue
    if (value === '1' || value === 'true' || value === 'yes' || value === 'on' || value === 'y' || value === 'enabled') {
      return true
    }
    if (value === '0' || value === 'false' || value === 'no' || value === 'off' || value === 'n' || value === 'disabled') {
      return false
    }
    return true
  }
  return undefined
}

function parseDimension(value: number | string | undefined, fallback: number): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value.trim(), 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return fallback
}

function detectColorLevel(
  env: CapabilityEnv,
  isTTY: boolean,
  termLower: string,
  colorTerm: string,
): ColorLevel {
  const forceRaw = env.FORCE_COLOR
  if (forceRaw !== undefined) {
    const force = forceRaw.trim().toLowerCase()
    if (force === '0' || force === 'false') return 0
    if (force === '' || force === 'true' || force === '1') return 1
    if (force === '2') return 2
    if (force === '3') return 3
    const numeric = Number(force)
    if (Number.isFinite(numeric)) {
      if (numeric <= 0) return 0
      if (numeric >= 3) return 3
      return numeric < 2 ? 1 : 2
    }
    return 1
  }
  const noColor = env.NO_COLOR
  if (noColor !== undefined && noColor !== '') return 0
  if (!isTTY || termLower === 'dumb') return 0
  if (colorTerm === 'truecolor' || colorTerm === '24bit') return 3
  if (termLower.includes('truecolor') || termLower.includes('24bit') || termLower.includes('direct')) {
    return 3
  }
  if (colorTerm === '256' || colorTerm === '256color' || termLower.includes('256color') || termLower.includes('256')) {
    return 2
  }
  return 1
}

/**
 * 从环境变量与入参探测终端能力。
 *
 * 颜色优先级：`FORCE_COLOR` > `NO_COLOR` > 非 TTY/dumb → 0 > `COLORTERM`/`TERM` 的
 * truecolor/256 判断 > 1。协议支持在非 TTY、`TERM=dumb`、Linux console 下全部为 false。
 */
export function detectCapabilities(
  env: CapabilityEnv = {},
  options: DetectCapabilitiesOptions = {},
): TerminalCapabilities {
  const term = envValue(env, 'TERM')
  const termLower = term.toLowerCase()
  const termProgram = envValue(env, 'TERM_PROGRAM')
  const termProgramLower = termProgram.toLowerCase()
  const colorTerm = envValue(env, 'COLORTERM').toLowerCase()

  const isTTY = options.isTTY ?? (term !== '' && termLower !== 'dumb')
  const termDumb = termLower === 'dumb'
  const columns = parseDimension(options.columns ?? envValue(env, 'COLUMNS'), 80)
  const rows = parseDimension(options.rows ?? envValue(env, 'LINES'), 24)
  const colorLevel = detectColorLevel(env, isTTY, termLower, colorTerm)

  const isTmux =
    hasNonEmpty(env, 'TMUX') ||
    termLower === 'tmux' ||
    termLower.startsWith('tmux-') ||
    termProgramLower === 'tmux'
  const isScreen =
    !isTmux &&
    (hasNonEmpty(env, 'STY') ||
      termLower === 'screen' ||
      termLower.startsWith('screen-') ||
      termLower.startsWith('screen.'))
  const isWsl = hasNonEmpty(env, 'WSL_DISTRO_NAME', 'WSL_INTEROP', 'WSLENV')
  const isSsh = hasNonEmpty(env, 'SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY')

  const screenReader =
    options.screenReader ??
    (readBooleanEnv(env, ['NUMA_SCREEN_READER', 'SCREEN_READER', 'ACCESSIBILITY', 'A11Y']) === true)
  const reducedMotion =
    options.reducedMotion ??
    (readBooleanEnv(env, [
      'NO_MOTION',
      'NUMA_NO_MOTION',
      'REDUCED_MOTION',
      'PREFERS_REDUCED_MOTION',
      'NUMA_REDUCED_MOTION',
    ]) === true ||
      screenReader)

  const appleTerminal = termProgramLower === 'apple_terminal'
  const linuxConsole = termLower === 'linux' || termProgramLower === 'linux'
  const xterm = termLower.startsWith('xterm')
  const kitty =
    hasNonEmpty(env, 'KITTY_WINDOW_ID') || termLower.includes('kitty') || termProgramLower === 'kitty'
  const wezterm =
    hasNonEmpty(env, 'WEZTERM_EXECUTABLE', 'WEZTERM_PANE', 'WEZTERM_PANE_ID') ||
    termProgramLower.includes('wezterm') ||
    termLower.includes('wezterm')
  const ghostty =
    hasNonEmpty(env, 'GHOSTTY_RESOURCES_DIR', 'GHOSTTY_BIN_DIR') ||
    termProgramLower.includes('ghostty') ||
    termLower.includes('ghostty')
  const iterm =
    hasNonEmpty(env, 'ITERM_SESSION_ID') ||
    termProgramLower === 'iterm.app' ||
    termProgramLower.includes('iterm')
  const windowsTerminal =
    hasNonEmpty(env, 'WT_SESSION', 'WT_PROFILE_ID') || termProgramLower.includes('windows terminal')
  const vscode =
    termProgramLower === 'vscode' || hasNonEmpty(env, 'VSCODE_INJECTION') || termLower.includes('vscode')
  const alacritty =
    hasNonEmpty(env, 'ALACRITTY_SOCKET', 'ALACRITTY_LOG', 'ALACRITTY_WINDOW_ID') ||
    termLower.includes('alacritty') ||
    termProgramLower.includes('alacritty')
  const foot =
    termLower === 'foot' || termLower.startsWith('foot-') || termProgramLower.includes('foot')
  const konsole =
    hasNonEmpty(env, 'KONSOLE_VERSION') ||
    termProgramLower.includes('konsole') ||
    termLower.includes('konsole')
  const vte =
    hasNonEmpty(env, 'VTE_VERSION') ||
    termProgramLower.includes('gnome terminal') ||
    termProgramLower.includes('xfce4-terminal') ||
    termProgramLower.includes('terminator') ||
    termProgramLower.includes('tilix')
  const rxvt = termLower.includes('rxvt')
  const mlterm = termLower.includes('mlterm')
  const conEmu =
    hasNonEmpty(env, 'ConEmuANSI', 'ConEmuBuild') || termProgramLower.includes('conemu')
  // 很多具体终端（Windows Terminal / iTerm2 / VTE…）都会把 TERM 设成 xterm-*；
  // 识别出具体家族后不再把泛 xterm 能力叠加进去，避免多报 OSC 22 等扩展。
  const specificFamily =
    appleTerminal ||
    kitty ||
    wezterm ||
    ghostty ||
    iterm ||
    windowsTerminal ||
    vscode ||
    alacritty ||
    foot ||
    konsole ||
    vte ||
    rxvt ||
    mlterm
  const xtermNative = xterm && !specificFamily

  const modern =
    !appleTerminal &&
    (xtermNative ||
      kitty ||
      wezterm ||
      ghostty ||
      iterm ||
      windowsTerminal ||
      vscode ||
      alacritty ||
      foot ||
      konsole ||
      vte ||
      rxvt ||
      mlterm)

  const interactive = isTTY && !termDumb && !linuxConsole
  const xtermFamily =
    xterm ||
    appleTerminal ||
    kitty ||
    wezterm ||
    ghostty ||
    iterm ||
    windowsTerminal ||
    vscode ||
    alacritty ||
    foot ||
    konsole ||
    vte ||
    rxvt ||
    isTmux

  const supportsOsc8 = interactive && !isScreen && (modern || isTmux)
  const supportsOsc52 = interactive && !isScreen && (modern || isTmux)
  const supportsOsc9 =
    interactive &&
    !isScreen &&
    (iterm || wezterm || ghostty || windowsTerminal || kitty || conEmu || isTmux)
  const supportsOsc777 = interactive && !isScreen && (wezterm || ghostty || rxvt || isTmux)
  const supportsOsc22 =
    interactive &&
    !isScreen &&
    (xtermNative || iterm || wezterm || kitty || ghostty || vte || konsole)
  const supportsBracketedPaste = interactive && xtermFamily
  const supportsFocusEvents = interactive && xtermFamily
  const supportsKittyKeyboard =
    interactive && !isScreen && !isTmux && (kitty || wezterm || ghostty || foot)
  const supportsSynchronizedOutput =
    interactive &&
    !isScreen &&
    (kitty || wezterm || ghostty || iterm || alacritty || foot || vte || windowsTerminal || konsole || isTmux)
  const supportsKittyGraphics =
    interactive && !isScreen && !isTmux && (kitty || wezterm || ghostty)
  const supportsSixel =
    interactive &&
    !isScreen &&
    !isTmux &&
    (foot || wezterm || konsole || mlterm || termLower.includes('sixel'))
  const supportsITerm2Images = interactive && !isScreen && !isTmux && (iterm || wezterm)

  return {
    isTTY,
    term,
    columns,
    rows,
    colorLevel,
    supportsOsc8,
    supportsOsc52,
    supportsOsc9,
    supportsOsc777,
    supportsOsc22,
    supportsBracketedPaste,
    supportsFocusEvents,
    supportsKittyKeyboard,
    supportsSynchronizedOutput,
    supportsKittyGraphics,
    supportsSixel,
    supportsITerm2Images,
    isTmux,
    isScreen,
    isWsl,
    isSsh,
    screenReader,
    reducedMotion,
  }
}

/**
 * 开启 SGR 鼠标跟踪。
 *
 * 按表面策略只开需要的模式：
 * - `click`：点击/滚轮 `1000` + SGR 编码 `1006`；
 * - `drag`：按住拖动 `1002` + `1006`；
 * - `move`：全运动 `1003` + `1006`；
 * - `all`：`1000;1002;1003;1006`（与现有 App 行为一致）；
 * - `off`：空串。
 */
export function mouseEnable(mode: MouseTrackingMode = 'all'): string {
  switch (mode) {
    case 'off':
      return ''
    case 'click':
      return '\x1b[?1000;1006h'
    case 'drag':
      return '\x1b[?1002;1006h'
    case 'move':
      return '\x1b[?1003;1006h'
    case 'all':
    default:
      return '\x1b[?1000;1002;1003;1006h'
  }
}

/** 关闭 SGR 鼠标跟踪（清掉所有常用模式）。 */
export function mouseDisable(): string {
  return '\x1b[?1000;1002;1003;1006l'
}

export function bracketedPasteEnable(): string {
  return '\x1b[?2004h'
}

export function bracketedPasteDisable(): string {
  return '\x1b[?2004l'
}

export function focusEnable(): string {
  return '\x1b[?1004h'
}

export function focusDisable(): string {
  return '\x1b[?1004l'
}

/**
 * 净化要写入终端的不可信文本：剥掉 ANSI 转义序列、C0/C1 控制字符（保留 `\t`/`\n`）
 * 与 BiDi 控制符。
 */
export function sanitizeTerminalText(text: string): string {
  if (typeof text !== 'string' || text === '') return ''
  return text
    .replace(ANSI_SEQUENCE_PATTERN, '')
    .replace(CONTROL_PATTERN, '')
    .replace(BIDI_PATTERN, '')
}

/** 把序列包进 tmux DCS 透传：`ESC P tmux; <ESC 加倍后的序列> ESC \`。 */
export function tmuxPassthrough(sequence: string): string {
  return `\x1bPtmux;${sequence.replace(/\x1b/g, '\x1b\x1b')}\x1b\\`
}
