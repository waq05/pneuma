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
  /** `GetAsyncKeyState(vk)`：高字节表示当前是否按下。 */
  asyncKeyState(vk: number): number
}

/** 可执行的原生输入面。 */
export interface WinInputApi {
  execute(
    action: LiveAction,
    screen: LiveScreenRect,
    options?: { actionDelayMs?: number; signal?: AbortSignal },
  ): Promise<void>
  /** 当前前台窗口的进程名与标题（白名单判定用）。 */
  foreground(): { process: string; title: string }
  /** 直接发一串按键（测试 / 工具用）。 */
  pressKeys(keys: string): void
  /** 直接输入文本（Unicode SendInput）。 */
  typeText(text: string): Promise<void>
  /** 释放所有挂起的修饰键 / 鼠标键（release 动作、停止清理共用）。 */
  releaseHeld(): void
  /** 当前仍按着的修饰键名（回执 / 调试用）。 */
  heldModifiers(): string[]
  /** 只读检查：前台窗口、屏幕矩形与虚拟桌面尺寸。 */
  inspect(screen: LiveScreenRect): { foreground: { process: string; title: string }; screen: LiveScreenRect; virtualScreen: LiveScreenRect }
  /** 开始监测物理键鼠（记录当前按下的键作为基线，忽略模型自己注入的按键与拖拽中的鼠标键）。 */
  beginPhysicalMonitor(): void
  /** 结束物理键鼠监测。 */
  endPhysicalMonitor(): void
  /** 是否检测到用户新按下的物理键/鼠标键（基线期间已按住的键释放后再按也算）。 */
  probePhysicalInput(): boolean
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
const MOUSEEVENTF_HWHEEL = 0x01000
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

/** 同步睡眠（可被 AbortSignal 打断）。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const wait = Math.max(0, ms)
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, wait))
  if (signal.aborted) return Promise.reject(new Error('操作已取消'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('操作已取消'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, wait)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw new Error('操作已取消')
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
  numlock: 0x90,
  scrolllock: 0x91,
  printscreen: 0x2c,
  pause: 0x13,
  apps: 0x5d,
  contextmenu: 0x5d,
  multiply: 0x6a,
  add: 0x6b,
  subtract: 0x6d,
  decimal: 0x6e,
  divide: 0x6f,
  numpad0: 0x60,
  numpad1: 0x61,
  numpad2: 0x62,
  numpad3: 0x63,
  numpad4: 0x64,
  numpad5: 0x65,
  numpad6: 0x66,
  numpad7: 0x67,
  numpad8: 0x68,
  numpad9: 0x69,
  lctrl: 0xa2,
  rctrl: 0xa3,
  lshift: 0xa0,
  rshift: 0xa1,
  lalt: 0xa4,
  ralt: 0xa5,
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
  lctrl: 0xa2,
  rctrl: 0xa3,
  shift: 0x10,
  lshift: 0xa0,
  rshift: 0xa1,
  alt: 0x12,
  lalt: 0xa4,
  ralt: 0xa5,
}

/** 需要 EXTENDEDKEY 标志的键。 */
const EXTENDED_KEYS = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2c, 0x2d, 0x2e, 0x5d])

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
  const getAsyncKeyState = bind(user32, 'GetAsyncKeyState', 'int16', ['int'])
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
    asyncKeyState: (vk) => Number(getAsyncKeyState(vk)),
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

  /** 键名 → 虚拟键码 + 是否需要隐式 Shift（例如 `?`、`plus` 在美式布局上要 Shift）。 */
  const resolveKey = (name: string): { vk: number; shift: boolean } => {
    const direct = keyNameToCode(name)
    if (direct !== null) {
      const lower = name.trim().toLowerCase()
      // `plus` 别名在 KEY_CODES 里是基础键 0xbb（=），实际要按 Shift 才是 `+`
      return { vk: direct, shift: lower === 'plus' }
    }
    if (name.length === 1) {
      const scanned = bindings.vkKeyScanW(name.charCodeAt(0))
      if (scanned !== -1) {
        return { vk: scanned & 0xff, shift: (scanned & 0x0100) !== 0 }
      }
    }
    throw new Error(`不认识的键名：${name}`)
  }

  /** 挂起输入追踪：已按下的键与鼠标键（release / 停止清理时统一放开）。 */
  const heldKeys = new Map<string, { vk: number; extended: number }>()
  const heldButtons = new Set<'left' | 'right' | 'middle'>()

  /** 释放所有挂起键鼠（显式 release、停止收尾与执行失败共用）。 */
  const releaseHeld = (): void => {
    const events: Buffer[] = []
    for (const entry of heldKeys.values()) {
      events.push(keyInput(entry.vk, 0, entry.extended | KEYEVENTF_KEYUP))
    }
    heldKeys.clear()
    // 兜底：常见修饰键与三颗鼠标键各补一个抬起，防止中断后系统里残留按下态
    for (const vk of [0x11, 0x10, 0x12]) events.push(keyInput(vk, 0, KEYEVENTF_KEYUP))
    for (const button of heldButtons) events.push(mouseInput(buttonFlags(button).up))
    heldButtons.clear()
    for (const button of ['left', 'right', 'middle'] as const) events.push(mouseInput(buttonFlags(button).up))
    try {
      if (events.length > 0) send(events)
    } catch {
      // 释放失败不抛，避免掩盖原始错误
    }
  }

  /** 当前仍按着的修饰键名。 */
  const heldModifiers = (): string[] => {
    const names: string[] = []
    for (const name of heldKeys.keys()) {
      if (name in MODIFIER_CODES) names.push(name)
    }
    return names
  }

  // 物理键鼠监测：模型执行动作时，用户碰键鼠就视为接管（宿主据此进入 Planner Hold）。
  // 只认「高字节按下」；开始监测时已按住的键进基线，模型自己注入的键与拖拽中的鼠标键忽略。
  let physicalMonitoring = false
  const physicalBaseline = new Set<number>()
  const buttonVk = (button: 'left' | 'right' | 'middle'): number =>
    button === 'right' ? 0x02 : button === 'middle' ? 0x04 : 0x01
  const currentDownKeys = (): Set<number> => {
    const down = new Set<number>()
    for (let vk = 1; vk <= 0xfe; vk += 1) {
      try {
        if ((bindings.asyncKeyState(vk) & 0x8000) !== 0) down.add(vk)
      } catch {
        // 探测单个键失败忽略
      }
    }
    return down
  }
  const ownInjectedVk = (vk: number): boolean => {
    if (vk === 0x01 || vk === 0x02 || vk === 0x04) {
      for (const button of heldButtons) if (buttonVk(button) === vk) return true
    }
    for (const entry of heldKeys.values()) if (entry.vk === vk) return true
    // 通用修饰键在 pressKeys / releaseHeld 中短暂使用，不作为外部输入
    return false
  }
  const beginPhysicalMonitor = (): void => {
    try {
      physicalBaseline.clear()
      for (const vk of currentDownKeys()) physicalBaseline.add(vk)
      physicalMonitoring = true
    } catch {
      physicalMonitoring = false
    }
  }
  const endPhysicalMonitor = (): void => {
    physicalMonitoring = false
    physicalBaseline.clear()
  }
  const probePhysicalInput = (): boolean => {
    if (!physicalMonitoring) return false
    const down = currentDownKeys()
    for (const vk of [...physicalBaseline]) {
      if (!down.has(vk)) physicalBaseline.delete(vk)
    }
    for (const vk of down) {
      if (physicalBaseline.has(vk) || ownInjectedVk(vk)) continue
      return true
    }
    return false
  }

  /** 按一串组合键（`ctrl+shift+esc`）发一次按下 / 抬起；失败时释放挂起键。 */
  const pressKeys = (keys: string): void => {
    const trimmedKeys = keys.trim()
    const singleChar = trimmedKeys.toLowerCase() === 'plus' ? '+' : trimmedKeys
    if (singleChar.length === 1) {
      // 单字符键（`+`、`?`、空格等）直接走 Unicode，避免按 `+` 切分或丢掉 Shift 标志
      const code = singleChar.charCodeAt(0)
      send([keyInput(0, code, KEYEVENTF_UNICODE), keyInput(0, code, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)])
      return
    }
    const parts = keys
      .split('+')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part !== '')
    if (parts.length === 0) throw new Error('按键组合是空的')
    const modifierParts: { name: string; vk: number }[] = []
    let mainName = ''
    let main: number | null = null
    let mainShift = false
    for (const part of parts) {
      if (part in MODIFIER_CODES) {
        modifierParts.push({ name: part, vk: MODIFIER_CODES[part] ?? 0 })
      } else if (main === null) {
        const resolved = resolveKey(part)
        main = resolved.vk
        mainShift = resolved.shift
        mainName = part
      } else {
        throw new Error(`组合键里出现了多个主键：${keys}`)
      }
    }
    if (main === null) throw new Error(`组合键里缺主键：${keys}`)
    const hasShiftModifier = modifierParts.some((item) => item.name === 'shift' || item.name === 'lshift' || item.name === 'rshift')
    if (mainShift && !hasShiftModifier) {
      modifierParts.push({ name: 'shift', vk: MODIFIER_CODES['shift'] ?? 0x10 })
    }
    const extended = EXTENDED_KEYS.has(main) ? KEYEVENTF_EXTENDEDKEY : 0
    const events: Buffer[] = []
    const tracked: string[] = []
    for (const item of modifierParts) {
      events.push(keyInput(item.vk, 0, 0))
      heldKeys.set(item.name, { vk: item.vk, extended: 0 })
      tracked.push(item.name)
    }
    events.push(keyInput(main, 0, extended))
    heldKeys.set(mainName, { vk: main, extended })
    tracked.push(mainName)
    events.push(keyInput(main, 0, extended | KEYEVENTF_KEYUP))
    for (const item of [...modifierParts].reverse()) events.push(keyInput(item.vk, 0, KEYEVENTF_KEYUP))
    try {
      send(events)
    } catch (error) {
      try {
        releaseHeld()
      } catch {
        // 忽略
      }
      throw error
    } finally {
      for (const name of tracked) heldKeys.delete(name)
    }
  }

  /** 逐码元发 Unicode 文本（中文可直接输入；换行 / Tab 走对应键）。 */
  const typeText = async (text: string, signal?: AbortSignal): Promise<void> => {
    if (text === '') return
    const units: number[] = []
    for (let index = 0; index < text.length; index += 1) units.push(text.charCodeAt(index))
    let batch: Buffer[] = []
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return
      throwIfAborted(signal)
      try {
        send(batch)
      } catch (error) {
        try {
          releaseHeld()
        } catch {
          // 忽略
        }
        throw error
      }
      batch = []
      await sleep(8, signal)
    }
    for (let index = 0; index < units.length; index += 1) {
      throwIfAborted(signal)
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

  const virtualScreen = (): LiveScreenRect => ({
    x: bindings.getSystemMetrics(SM_XVIRTUALSCREEN),
    y: bindings.getSystemMetrics(SM_YVIRTUALSCREEN),
    width: Math.max(1, bindings.getSystemMetrics(SM_CXVIRTUALSCREEN)),
    height: Math.max(1, bindings.getSystemMetrics(SM_CYVIRTUALSCREEN)),
  })

  /** 只读检查（inspect 动作）：前台窗口 + 屏幕矩形 + 虚拟桌面，不点击不输入。 */
  const inspect = (screen: LiveScreenRect): { foreground: { process: string; title: string }; screen: LiveScreenRect; virtualScreen: LiveScreenRect } => ({
    foreground: foreground(),
    screen,
    virtualScreen: virtualScreen(),
  })

  const execute = async (
    action: LiveAction,
    screen: LiveScreenRect,
    options: { actionDelayMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> => {
    const delay = options.actionDelayMs ?? 120
    const signal = options.signal
    const point = (): { x: number; y: number } => {
      if (action.x === undefined || action.y === undefined) throw new Error(`${action.type} 缺坐标`)
      return physicalPoint(action.x, action.y, screen)
    }
    try {
      throwIfAborted(signal)
      switch (action.type) {
        case 'click':
        case 'double_click':
        case 'right_click':
        case 'middle_click': {
          const p = point()
          const button =
            action.type === 'right_click' ? 'right' : action.type === 'middle_click' ? 'middle' : action.button ?? 'left'
          const flags = buttonFlags(button)
          send([moveEvent(p.x, p.y)])
          await sleep(25, signal)
          const clicks = action.type === 'double_click' ? 2 : 1
          for (let index = 0; index < clicks; index += 1) {
            heldButtons.add(button)
            send([mouseInput(flags.down), mouseInput(flags.up)])
            heldButtons.delete(button)
            if (index + 1 < clicks) await sleep(45, signal)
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
          const button = action.button ?? 'left'
          const flags = buttonFlags(button)
          const from = point()
          const to = physicalPoint(action.toX, action.toY, screen)
          send([moveEvent(from.x, from.y)])
          await sleep(25, signal)
          const steps = 14
          const duration = Math.min(5000, Math.max(60, action.durationMs ?? 180))
          const stepDelay = duration / steps
          heldButtons.add(button)
          send([mouseInput(flags.down)])
          try {
            for (let step = 1; step <= steps; step += 1) {
              throwIfAborted(signal)
              const x = from.x + ((to.x - from.x) * step) / steps
              const y = from.y + ((to.y - from.y) * step) / steps
              send([moveEvent(x, y)])
              await sleep(stepDelay, signal)
            }
          } finally {
            heldButtons.delete(button)
            try {
              send([mouseInput(flags.up)])
            } catch {
              // 抬起失败交给外层 releaseHeld 兜底
            }
          }
          break
        }
        case 'scroll': {
          const p = point()
          send([moveEvent(p.x, p.y)])
          await sleep(15, signal)
          const amount = action.amount ?? 3
          const delta = Math.round(amount * 120)
          const flags = action.axis === 'horizontal' ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL
          send([mouseInput(flags, 0, 0, delta)])
          break
        }
        case 'type': {
          await typeText(action.text ?? '', signal)
          break
        }
        case 'key':
        case 'hotkey': {
          const rawKey = action.key ?? ''
          if (rawKey.length === 1) {
            // 单字符键（`?`、`+`、空格、Unicode）走 Unicode 输入，避免丢 Shift 标志或按 `+` 切分出错
            await typeText(rawKey, signal)
            break
          }
          const trimmed = rawKey.trim()
          if (trimmed.toLowerCase() === 'plus') {
            await typeText('+', signal)
            break
          }
          if (Array.from(trimmed).length === 1) {
            await typeText(trimmed, signal)
            break
          }
          pressKeys(rawKey)
          break
        }
        case 'wait': {
          await sleep(Math.min(30_000, Math.max(0, action.waitMs ?? 300)), signal)
          break
        }
        case 'release': {
          releaseHeld()
          break
        }
        case 'inspect':
        case 'stop':
        case 'hangup': {
          // 只读检查 / 会话控制由宿主处理，这里不产生输入事件
          break
        }
        default: {
          const unknown: never = action.type
          throw new Error(`不认识的桌面动作：${String(unknown)}`)
        }
      }
      if (delay > 0) await sleep(delay, signal)
    } catch (error) {
      try {
        releaseHeld()
      } catch {
        // 释放失败不掩盖原始错误
      }
      throw error
    }
  }

  return {
    execute,
    foreground,
    pressKeys,
    typeText,
    releaseHeld,
    heldModifiers,
    inspect,
    beginPhysicalMonitor,
    endPhysicalMonitor,
    probePhysicalInput,
  }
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
