/**
 * 把终端临时交还给外部编辑器（vim / nano 等）：退出备用屏、关掉鼠标 / 括弧粘贴 /
 * 焦点上报 / Kitty 键盘增强、恢复光标；摘掉 Ink 的 stdin `readable` 监听并关闭
 * raw mode，避免父进程抢读编辑器的按键。编辑器退出后调用返回的 restore 函数恢复
 * 进入 TUI 前的终端状态。
 *
 * 纯副作用集中在这里、可注入假流测试；非 TTY 时两者都是空操作。
 *
 * @module dsc-tui/app/terminal-handoff
 */
import {
  bracketedPasteDisable,
  bracketedPasteEnable,
  focusDisable,
  focusEnable,
  mouseDisable,
  mouseEnable,
} from './capabilities.js'

const ENTER_ALT = '\x1b[?1049h\x1b[2J\x1b[H'
const LEAVE_ALT = '\x1b[?1049l'
const CURSOR_SHOW = '\x1b[?25h'
const CURSOR_RESET = '\x1b[0 q'
const POINTER_RESET = '\x1b]22;default\x07'

export interface TerminalHandoffStdin {
  listeners?: (event: string) => Function[]
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown
  setRawMode?: (mode: boolean) => void
  isRaw?: boolean
  isTTY?: boolean
  resume?: () => void
}

export interface TerminalHandoffStdout {
  write?: (data: string) => unknown
  isTTY?: boolean
}

export interface TerminalHandoffOptions {
  stdin?: TerminalHandoffStdin
  stdout?: TerminalHandoffStdout
  /** raw/inline 模式（不进备用屏、不开鼠标上报）。 */
  rawMode?: boolean
  supportsBracketedPaste?: boolean
  supportsFocusEvents?: boolean
  supportsKittyKeyboard?: boolean
}

/** 交还终端给子进程编辑器；返回恢复函数（幂等）。非 TTY 返回空操作。 */
export function suspendTerminalForEditor(options: TerminalHandoffOptions): () => void {
  const stdout = options.stdout
  const stdin = options.stdin
  if (stdout?.isTTY !== true) return () => {}
  const write = (data: string): void => {
    if (data === '') return
    try {
      stdout.write?.(data)
    } catch {
      // 终端已关闭：忽略
    }
  }
  const rawMode = options.rawMode === true
  const bracketed = options.supportsBracketedPaste === true
  const focus = options.supportsFocusEvents === true
  const kitty = options.supportsKittyKeyboard === true

  const leave =
    (rawMode ? '' : LEAVE_ALT + mouseDisable()) +
    (rawMode ? '' : (bracketed ? bracketedPasteDisable() : '') + (focus ? focusDisable() : '')) +
    (kitty ? '\x1b[<u' : '') +
    CURSOR_RESET +
    CURSOR_SHOW +
    POINTER_RESET
  write(leave)

  // 摘掉 Ink 挂在 stdin 上的 readable 监听（App 的 useInput 就是从这读的），
  // 否则编辑器运行期间父进程会跟编辑器抢读同一个终端 fd。
  const readableListeners: Array<(...args: unknown[]) => void> = []
  if (typeof stdin?.listeners === 'function' && typeof stdin.removeListener === 'function') {
    for (const listener of stdin.listeners('readable')) {
      if (typeof listener === 'function') {
        readableListeners.push(listener as (...args: unknown[]) => void)
        stdin.removeListener('readable', listener as (...args: unknown[]) => void)
      }
    }
  }
  let rawDisabled = false
  if (
    typeof stdin?.setRawMode === 'function' &&
    (stdin.isTTY === true || stdin.isRaw === true)
  ) {
    try {
      stdin.setRawMode(false)
      rawDisabled = true
    } catch {
      rawDisabled = false
    }
  }

  let restored = false
  return () => {
    if (restored) return
    restored = true
    if (rawDisabled) {
      try {
        stdin?.setRawMode?.(true)
      } catch {
        // 终端已关闭
      }
    }
    if (typeof stdin?.on === 'function') {
      for (const listener of readableListeners) {
        try {
          stdin.on('readable', listener)
        } catch {
          // ignore
        }
      }
    }
    const enter =
      (rawMode ? '' : ENTER_ALT + mouseEnable('all')) +
      (rawMode ? '' : (bracketed ? bracketedPasteEnable() : '') + (focus ? focusEnable() : '')) +
      (kitty ? '\x1b[>1u' : '') +
      CURSOR_SHOW
    write(enter)
    try {
      stdin?.resume?.()
    } catch {
      // ignore
    }
  }
}
