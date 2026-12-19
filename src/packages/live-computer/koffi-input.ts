/**
 * Windows 原生输入执行器（koffi + user32/kernel32）。
 *
 * 为什么用 koffi 而不是 PowerShell：实时看屏每轮可能连着做几个动作，起一次 PowerShell
 * 要几百毫秒，按键脚本还会抢焦点；koffi 直接调 `SendInput`，动作间隔可以压到几十毫秒。
 *
 * ## 结构体口径
 *
 * `INPUT` 手工打包（不用 koffi struct，与仓库 sandbox/win 的 FFI 口径一致）：
 * x64 每项 40 字节（type 在 0，union 在 8；鼠标 extraInfo 在 32，键盘 extraInfo 在 24）；
 * ia32 每项 28 字节（union 在 4）。坐标先按虚拟桌面归一化到 0–65535，并带
 * `MOUSEEVENTF_VIRTUALDESK`，多屏负坐标也能落对位置。
 *
 * ## 边界
 *
 * - Win 键由安全层直接拒绝，这里不提供 Win 键路径（键表里也没有）；
 * - `type` 走 `KEYEVENTF_UNICODE`，中文与 Unicode 字符直接输入（不经过剪贴板）；
 * - 加载失败（非 Windows / koffi 缺失）返回 `{ ok:false, problem }`，插件照常挂载但
 *   标明 koffi 不可用，规划仍可只读观察。
 *
 * @module @pneuma/live-computer/koffi-input
 */
import { createRequire } from 'node:module'
import type { LiveAction, LiveScreenRect } from '@pneuma/runtime/contract.js'
import { physicalPoint } from './safety.js'

/** koffi 的最小形状（与 sandbox/win/ffi 同一写法）。 */
interface KoffiLibrary {
  func(convention: string, name: string, result: string, args: string[]): (...args: unknown[]) => unknown
}
interface KoffiLike {
  load(name: string): KoffiLibrary
}

/** 已绑定的 Win32 调用面。 */
export interface WinInputBindings {
  sendInput(inputs: number, buffer: Buffer, size: number): number
  vkKeyScanW(charCode: number): number
  foregroundWindow(): number
  windowText(hwnd: number, buffer: Buffer, max: number): number
  windowThreadProcessId(hwnd: number, pidBuffer: Buffer): number
  openProcess(access: number, inherit: number, pid: number): number
  queryFullProcessImageNameW(handle: number, flags: number, buffer: Buffer, sizeBuffer: Buffer): number
  closeHandle(handle: number): number
  getSystemMetrics(index: number): number
}

/** 可执行的原生输入面。 */
export interface WinInputApi {
  execute(action: LiveAction, screen: LiveScreenRect, options?: { actionDelayMs?: number }): Promise<void>
  /** 当前前台窗口的进程名与标题（白名单判定用）。 */
  foreground(): { process: string; title: string }
  /** 直接发一串按键（测试 / 工具用）。 */
  pressKeys(keys: string): void
  /** 直接输入文本（Unicode SendInput）。 */
  typeText(text: string): Promise<void>
}

/** x64 / arm64 = 40 字节；ia32 = 28 字节。 */
export const INPUT_SIZE = process.arch === 'ia32' ? 28 : 40
const IS_64 = INPUT_SIZE === 40

// SendInput 标志
const INPUT_MOUSE = 0
const INPUT_KEYBOARD = 1
const KEYEVENTF_KEYUP = 0x0002
const KEYEVENTF_UNICODE = 0x0004
const MOUSEEVENTF_MOVE = 0x0001
const MOUSEEVENTF_LEFTDOWN = 0x0002
const MOUSEEVENTF_LEFTUP = 0x0004
const MOUSEEVENTF_RIGHTDOWN = 0x0008
const MOUSEEVENTF_RIGHTUP = 0x0010
const MOUSEEVENTF_MIDDLEDOWN = 0x0020
const MOUSEEVENTF_MIDDLEUP = 0x0040
const MOUSEEVENTF_WHEEL = 0x0800
const MOUSEEVENTF_VIRTUALDESK = 0x4000
const MOUSEEVENTF_ABSOLUTE = 0x8000
const KEYEVENTF_EXTENDEDKEY = 0x0001

const SM_XVIRTUALSCREEN = 76
const SM_YVIRTUALSCREEN = 77
const SM_CXVIRTUALSCREEN = 78
const SM_CYVIRTUALSCREEN = 79

/** 一个鼠标 INPUT 项。 */
export function mouseInput(flags: number, dx = 0, dy = 0, mouseData = 0): Buffer {
  const buffer = Buffer.alloc(INPUT_SIZE)
  buffer.writeUInt32LE(INPUT_MOUSE, 0)
  if (IS_64) {
    buffer.writeInt32LE(dx | 0, 8)
    buffer.writeInt32LE(dy | 0, 12)
    buffer.writeUInt32LE(mouseData >>> 0, 16)
    buffer.writeUInt32LE(flags >>> 0, 20)
    buffer.writeUInt32LE(0, 24)
    buffer.writeBigUInt64LE(0n, 32)
  } else {
    buffer.writeInt32LE(dx | 0, 4)
    buffer.writeInt32LE(dy | 0, 8)
    buffer.writeUInt32LE(mouseData >>> 0, 12)
    buffer.writeUInt32LE(flags >>> 0, 16)
    buffer.writeUInt32LE(0, 20)
    buffer.writeUInt32LE(0, 24)
  }
  return buffer
}

/** 一个键盘 INPUT 项（vk=0 + KEYEVENTF_UNICODE 时 scan 是 UTF-16 码元）。 */
export function keyInput(vk: number, scan: number, flags: number): Buffer {
  const buffer = Buffer.alloc(INPUT_SIZE)
  buffer.writeUInt32LE(INPUT_KEYBOARD, 0)
  if (IS_64) {
    buffer.writeUInt16LE(vk & 0xffff, 8)
    buffer.writeUInt16LE(scan & 0xffff, 10)
    buffer.writeUInt32LE(flags >>> 0, 12)
    buffer.writeUInt32LE(0, 16)
    buffer.writeBigUInt64LE(0n, 24)
  } else {
    buffer.writeUInt16LE(vk & 0xffff, 4)
    buffer.writeUInt16LE(scan & 0xffff, 6)
    buffer.writeUInt32LE(flags >>> 0, 8)
    buffer.writeUInt32LE(0, 12)
    buffer.writeUInt32LE(0, 16)
  }
  return buffer
}

/** 同步睡眠。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/** 常用键名 → 虚拟键码（Win 键故意不在表里）。 */
const KEY_CODES: Readonly<Record<string, number>> = {
  enter: 0x0d,
  return: 0x0d,
  tab: 0x09,
  esc: 0x1b,
  escape: 0x1b,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  ins: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pgup: 0x21,
  pagedown: 0x22,
  pgdn: 0x22,
  up: 0x26,
  arrowup: 0x26,
  down: 0x28,
  arrowdown: 0x28,
  left: 0x25,
  arrowleft: 0x25,
  right: 0x27,
  arrowright: 0x27,
  capslock: 0x14,
  printscreen: 0x2c,
  pause: 0x13,
  plus: 0xbb,
  minus: 0xbd,
  comma: 0xbc,
  period: 0xbe,
  slash: 0xbf,
  backslash: 0xdc,
  semicolon: 0xba,
  quote: 0xde,
  backquote: 0xc0,
  bracketleft: 0xdb,
  bracketright: 0xdd,
  '`': 0xc0,
  '-': 0xbd,
  '=': 0xbb,
  '[': 0xdb,
  ']': 0xdd,
  '\\': 0xdc,
  ';': 0xba,
  "'": 0xde,
  ',': 0xbc,
  '.': 0xbe,
  '/': 0xbf,
}

/** 修饰键名 → 虚拟键码。 */
const MODIFIER_CODES: Readonly<Record<string, number>> = {
  ctrl: 0x11,
  control: 0x11,
  shift: 0x10,
  alt: 0x12,
}

/** 需要 EXTENDEDKEY 标志的键。 */
const EXTENDED_KEYS = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2c, 0x2d, 0x2e])

/** 单个键名 → 虚拟键码（认不出返回 null）。 */
export function keyNameToCode(name: string): number | null {
  const lower = name.trim().toLowerCase()
  if (lower === '') return null
  if (lower in KEY_CODES) return KEY_CODES[lower] ?? null
  const fn = /^f([1-9]|1[0-9]|2[0-4])$/.exec(lower)
  if (fn !== null) return 0x70 + Number(fn[1]) - 1
  if (lower.length === 1) {
    const code = lower.charCodeAt(0)
    if (code >= 0x61 && code <= 0x7a) return code - 0x20 // a-z → A-Z
    if (code >= 0x30 && code <= 0x39) return code // 0-9
  }
  return null
}

/** 用 koffi 绑定 Win32 API（导出给测试替换）。 */
export function bindWin32(koffi: KoffiLike): WinInputBindings {
  const user32 = koffi.load('user32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const bind = (lib: KoffiLibrary, name: string, result: string, args: string[]): ((...a: unknown[]) => unknown) =>
    lib.func('__stdcall', name, result, args)
  const sendInputFn = bind(user32, 'SendInput', 'uint32', ['uint32', 'void *', 'int'])
  const vkKeyScanW = bind(user32, 'VkKeyScanW', 'int', ['uint16'])
  const getForegroundWindow = bind(user32, 'GetForegroundWindow', 'uintptr_t', [])
  const getWindowTextW = bind(user32, 'GetWindowTextW', 'int', ['uintptr_t', 'void *', 'int'])
  const getWindowThreadProcessId = bind(user32, 'GetWindowThreadProcessId', 'uint32', ['uintptr_t', 'void *'])
  const getSystemMetrics = bind(user32, 'GetSystemMetrics', 'int', ['int'])
  const openProcess = bind(kernel32, 'OpenProcess', 'uintptr_t', ['uint32', 'int', 'uint32'])
  const queryFullProcessImageNameW = bind(kernel32, 'QueryFullProcessImageNameW', 'int', ['uintptr_t', 'uint32', 'void *', 'void *'])
  const closeHandle = bind(kernel32, 'CloseHandle', 'int', ['uintptr_t'])
  return {
    sendInput: (inputs, buffer, size) => Number(sendInputFn(inputs, buffer, size)),
    vkKeyScanW: (charCode) => Number(vkKeyScanW(charCode)),
    foregroundWindow: () => Number(getForegroundWindow()),
    windowText: (hwnd, buffer, max) => Number(getWindowTextW(hwnd, buffer, max)),
    windowThreadProcessId: (hwnd, pidBuffer) => Number(getWindowThreadProcessId(hwnd, pidBuffer)),
    openProcess: (access, inherit, pid) => Number(openProcess(access, inherit, pid)),
    queryFullProcessImageNameW: (handle, flags, buffer, sizeBuffer) =>
      Number(queryFullProcessImageNameW(handle, flags, buffer, sizeBuffer)),
    closeHandle: (handle) => Number(closeHandle(handle)),
    getSystemMetrics: (index) => Number(getSystemMetrics(index)),
  }
}

/** 基于一组绑定造执行器（测试可传假绑定）。 */
export function createWinInput(bindings: WinInputBindings): WinInputApi {
  const send = (events: Buffer[]): void => {
    if (events.length === 0) return
    // 一次 SendInput 放太多事件会被系统截断；分批 128 个一批。
    for (let offset = 0; offset < events.length; offset += 128) {
      const chunk = events.slice(offset, offset + 128)
      const buffer = Buffer.concat(chunk)
      const sent = bindings.sendInput(chunk.length, buffer, INPUT_SIZE)
      if (sent !== chunk.length) {
        throw new Error(`SendInput 只发送了 ${String(sent)}/${String(chunk.length)} 个事件（可能被 UIPI / 权限拦截）`)
      }
    }
  }

  /** 物理屏幕坐标 → 虚拟桌面归一化坐标（0–65535）。 */
  const absolute = (x: number, y: number): { nx: number; ny: number } => {
    const left = bindings.getSystemMetrics(SM_XVIRTUALSCREEN)
    const top = bindings.getSystemMetrics(SM_YVIRTUALSCREEN)
    const width = Math.max(1, bindings.getSystemMetrics(SM_CXVIRTUALSCREEN))
    const height = Math.max(1, bindings.getSystemMetrics(SM_CYVIRTUALSCREEN))
    const nx = Math.round(((x - left) * 65535) / Math.max(1, width - 1))
    const ny = Math.round(((y - top) * 65535) / Math.max(1, height - 1))
    return {
      nx: Math.min(65535, Math.max(0, nx)),
      ny: Math.min(65535, Math.max(0, ny)),
    }
  }

  const moveEvent = (x: number, y: number): Buffer => {
    const { nx, ny } = absolute(Math.round(x), Math.round(y))
    return mouseInput(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny)
  }

  const buttonFlags = (button: string | undefined): { down: number; up: number } => {
    if (button === 'right') return { down: MOUSEEVENTF_RIGHTDOWN, up: MOUSEEVENTF_RIGHTUP }
    if (button === 'middle') return { down: MOUSEEVENTF_MIDDLEDOWN, up: MOUSEEVENTF_MIDDLEUP }
    return { down: MOUSEEVENTF_LEFTDOWN, up: MOUSEEVENTF_LEFTUP }
  }

  const resolveKeyCode = (name: string): number => {
    const direct = keyNameToCode(name)
    if (direct !== null) return direct
    // 单字符符号：问系统 VK（美式键盘布局下 `?` 要 shift，这里只取基础键码——
    // 组合键里修饰键由调用方显式给；type 走 Unicode 不受影响）。
    if (name.length === 1) {
      const scanned = bindings.vkKeyScanW(name.charCodeAt(0))
      if (scanned !== -1) return scanned & 0xff
    }
    throw new Error(`不认识的键名：${name}`)
  }

  /** 按一串组合键（`ctrl+shift+esc`）发一次按下 / 抬起。 */
  const pressKeys = (keys: string): void => {
    const parts = keys
      .split('+')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part !== '')
    if (parts.length === 0) throw new Error('按键组合是空的')
    const modifiers: number[] = []
    let main: number | null = null
    for (const part of parts) {
      if (part in MODIFIER_CODES) {
        modifiers.push(MODIFIER_CODES[part] ?? 0)
      } else if (main === null) {
        main = resolveKeyCode(part)
      } else {
        throw new Error(`组合键里出现了多个主键：${keys}`)
      }
    }
    if (main === null) throw new Error(`组合键里缺主键：${keys}`)
    const events: Buffer[] = []
    for (const vk of modifiers) events.push(keyInput(vk, 0, 0))
    const extended = EXTENDED_KEYS.has(main) ? KEYEVENTF_EXTENDEDKEY : 0
    events.push(keyInput(main, 0, extended))
    events.push(keyInput(main, 0, extended | KEYEVENTF_KEYUP))
    for (const vk of [...modifiers].reverse()) events.push(keyInput(vk, 0, KEYEVENTF_KEYUP))
    send(events)
  }

  /** 逐码元发 Unicode 文本（中文可直接输入；换行 / Tab 走对应键）。 */
  const typeText = async (text: string): Promise<void> => {
    if (text === '') return
    const units: number[] = []
    for (let index = 0; index < text.length; index += 1) units.push(text.charCodeAt(index))
    let batch: Buffer[] = []
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return
      send(batch)
      batch = []
      await sleep(8)
    }
    for (let index = 0; index < units.length; index += 1) {
      const code = units[index] ?? 0
      if (code === 0x0d && units[index + 1] === 0x0a) continue // CRLF 只发一个回车
      if (code === 0x0a || code === 0x0d) {
        batch.push(keyInput(0x0d, 0, 0), keyInput(0x0d, 0, KEYEVENTF_KEYUP))
      } else if (code === 0x09) {
        batch.push(keyInput(0x09, 0, 0), keyInput(0x09, 0, KEYEVENTF_KEYUP))
      } else {
        batch.push(
          keyInput(0, code, KEYEVENTF_UNICODE),
          keyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
        )
      }
      if (batch.length >= 128) await flush()
    }
    await flush()
  }

  const foreground = (): { process: string; title: string } => {
    const hwnd = bindings.foregroundWindow()
    if (hwnd === 0) return { process: '', title: '' }
    const titleBuffer = Buffer.alloc(4096)
    const titleLength = bindings.windowText(hwnd, titleBuffer, 2048)
    const title = titleLength > 0 ? titleBuffer.subarray(0, titleLength * 2).toString('utf16le') : ''
    const pidBuffer = Buffer.alloc(4)
    bindings.windowThreadProcessId(hwnd, pidBuffer)
    const pid = pidBuffer.readUInt32LE(0)
    let process = ''
    if (pid !== 0) {
      const handle = bindings.openProcess(0x1000, 0, pid)
      if (handle !== 0) {
        try {
          const imageBuffer = Buffer.alloc(4096)
          const sizeBuffer = Buffer.alloc(4)
          sizeBuffer.writeUInt32LE(2048, 0)
          const ok = bindings.queryFullProcessImageNameW(handle, 0, imageBuffer, sizeBuffer)
          if (ok !== 0) {
            const chars = Math.min(2048, sizeBuffer.readUInt32LE(0))
            const full = imageBuffer.subarray(0, chars * 2).toString('utf16le')
            const parts = full.split(/[\\/]/)
            process = parts[parts.length - 1] ?? full
          }
        } finally {
          bindings.closeHandle(handle)
        }
      }
    }
    return { process, title }
  }

  const execute = async (action: LiveAction, screen: LiveScreenRect, options: { actionDelayMs?: number } = {}): Promise<void> => {
    const delay = options.actionDelayMs ?? 120
    const point = (): { x: number; y: number } => {
      if (action.x === undefined || action.y === undefined) throw new Error(`${action.type} 缺坐标`)
      return physicalPoint(action.x, action.y, screen)
    }
    switch (action.type) {
      case 'click':
      case 'double_click':
      case 'right_click': {
        const p = point()
        const flags = buttonFlags(action.type === 'right_click' ? 'right' : action.button)
        send([moveEvent(p.x, p.y)])
        await sleep(25)
        const clicks = action.type === 'double_click' ? 2 : 1
        for (let index = 0; index < clicks; index += 1) {
          send([mouseInput(flags.down), mouseInput(flags.up)])
          if (index + 1 < clicks) await sleep(45)
        }
        break
      }
      case 'move': {
        const p = point()
        send([moveEvent(p.x, p.y)])
        break
      }
      case 'drag': {
        if (action.toX === undefined || action.toY === undefined) throw new Error('drag 缺终点')
        const from = point()
        const to = physicalPoint(action.toX, action.toY, screen)
        send([moveEvent(from.x, from.y)])
        await sleep(25)
        send([mouseInput(MOUSEEVENTF_LEFTDOWN)])
        try {
          const steps = 14
          for (let step = 1; step <= steps; step += 1) {
            const x = from.x + ((to.x - from.x) * step) / steps
            const y = from.y + ((to.y - from.y) * step) / steps
            send([moveEvent(x, y)])
            await sleep(12)
          }
        } finally {
          send([mouseInput(MOUSEEVENTF_LEFTUP)])
        }
        break
      }
      case 'scroll': {
        const p = point()
        send([moveEvent(p.x, p.y)])
        await sleep(15)
        const amount = action.amount ?? 3
        const delta = Math.round(amount * 120)
        send([mouseInput(MOUSEEVENTF_WHEEL, 0, 0, delta)])
        break
      }
      case 'type': {
        await typeText(action.text ?? '')
        break
      }
      case 'key':
      case 'hotkey': {
        pressKeys(action.key ?? '')
        break
      }
      case 'wait': {
        await sleep(Math.min(30_000, Math.max(0, action.waitMs ?? 300)))
        break
      }
    }
    if (delay > 0) await sleep(delay)
  }

  return { execute, foreground, pressKeys, typeText }
}

/** 加载结果：失败时给一句可读原因（非 Windows / koffi 缺失）。 */
export type WinInputLoad = { ok: true; api: WinInputApi } | { ok: false; problem: string }

let cached: WinInputLoad | null = null

/** 尝试加载 koffi 并绑定 user32/kernel32（进程内缓存一次）。 */
export function tryLoadWinInput(): WinInputLoad {
  if (cached !== null) return cached
  if (process.platform !== 'win32') {
    cached = { ok: false, problem: '只支持 Windows 桌面（当前平台不是 win32）' }
    return cached
  }
  try {
    const require = createRequire(import.meta.url)
    const koffi = require('koffi') as unknown as KoffiLike
    if (typeof koffi?.load !== 'function') {
      cached = { ok: false, problem: 'koffi 模块形状不对（版本不匹配？）' }
      return cached
    }
    cached = { ok: true, api: createWinInput(bindKeys(koffi)) }
    return cached
  } catch (error) {
    cached = { ok: false, problem: error instanceof Error ? error.message : String(error) }
    return cached
  }
}

function bindKeys(koffi: KoffiLike): WinInputBindings {
  return bindWin32(koffi)
}
