/**
 * 剪贴板图片读取：多平台命令构造、带标签输出解析、大小上限、超时与失败降级。
 *
 * @module dsc-tui/app/clipboard-image.spec
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  CLIPBOARD_IMAGE_MAX_BYTES,
  CLIPBOARD_TIMEOUT_MS,
  cleanupClipboardTempFile,
  clipboardCommandFor,
  clipboardCommandsFor,
  detectClipboardPlatform,
  hasImageExtension,
  isClipboardTempFilePath,
  parseClipboardTaggedOutput,
  readClipboardImage,
  readClipboardImageWith,
  windowsPathToWslPath,
  type ClipboardExecOptions,
  type ClipboardFs,
  type ClipboardResult,
  type ClipboardRunResult,
  type ClipboardRunner,
} from './clipboard-image.js'

const TEST_TEMP_DIR = join(tmpdir(), 'numa-clipboard-spec')

interface RecordedCall {
  command: string
  args: string[]
  options: ClipboardExecOptions
}

type Handler = (
  command: string,
  args: string[],
  options: ClipboardExecOptions,
) => ClipboardRunResult | Error | Promise<ClipboardRunResult>

function recordingRunner(handler: Handler): { calls: RecordedCall[]; runner: ClipboardRunner } {
  const calls: RecordedCall[] = []
  const runner: ClipboardRunner = async (command, args, options) => {
    calls.push({ command, args, options })
    const result = await handler(command, args, options)
    if (result instanceof Error) throw result
    return result
  }
  return { calls, runner }
}

function virtualFs(options: { sizes?: Record<string, number>; failWrite?: boolean } = {}): {
  fs: Partial<ClipboardFs>
  writes: { path: string; data: Uint8Array }[]
  mkdtempCalls: string[]
} {
  const writes: { path: string; data: Uint8Array }[] = []
  const mkdtempCalls: string[] = []
  const sizes = { ...(options.sizes ?? {}) }
  const fs: Partial<ClipboardFs> = {
    mkdtemp: (prefix) => {
      mkdtempCalls.push(prefix)
      return join(prefix, 'virtual-temp')
    },
    writeFile: (path, data) => {
      if (options.failWrite === true) throw new Error('disk full')
      writes.push({ path, data: new Uint8Array(data) })
    },
    statSize: (path) => (Object.prototype.hasOwnProperty.call(sizes, path) ? sizes[path]! : null),
  }
  return { fs, writes, mkdtempCalls }
}

describe('detectClipboardPlatform', () => {
  test('按平台与 WSL 环境变量分类', () => {
    expect(detectClipboardPlatform({}, 'win32')).toBe('win32')
    expect(detectClipboardPlatform({}, 'darwin')).toBe('darwin')
    expect(detectClipboardPlatform({}, 'linux')).toBe('linux')
    expect(detectClipboardPlatform({}, 'freebsd')).toBe('unknown')

    expect(detectClipboardPlatform({ WSL_DISTRO_NAME: 'Ubuntu' }, 'linux')).toBe('wsl')
    expect(detectClipboardPlatform({ WSL_INTEROP: '/run/WSL/1' }, 'linux')).toBe('wsl')
    expect(detectClipboardPlatform({ WSLENV: 'PATH/l' }, 'linux')).toBe('wsl')
    expect(detectClipboardPlatform({ WSL_DISTRO_NAME: '' }, 'linux')).toBe('linux')
    expect(detectClipboardPlatform({ WSL_DISTRO_NAME: 'Ubuntu' }, 'LINUX')).toBe('wsl')
    expect(detectClipboardPlatform({}, 'wsl')).toBe('wsl')
  })
})

describe('clipboardCommandsFor / clipboardCommandFor', () => {
  test('win32 与 WSL 构造 PowerShell 脚本命令', () => {
    const win = clipboardCommandsFor('win32', {})
    expect(win).toHaveLength(1)
    expect(win[0]).toMatchObject({
      id: 'win32-powershell',
      command: 'powershell.exe',
      output: 'tagged',
    })
    expect(win[0]!.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
    const script = win[0]!.args[3]!
    expect(script).toContain('System.Windows.Forms')
    expect(script).toContain('GetImage()')
    expect(script).toContain('NUMA_CLIPBOARD_TEMP')
    expect(script).toContain('"FILE"')
    expect(script).toContain('"IMAGE"')
    expect(script).toContain('"TEXT"')
    expect(script).toContain('"NONE"')

    const wsl = clipboardCommandFor('linux', { WSL_DISTRO_NAME: 'Ubuntu' })
    expect(wsl).toMatchObject({
      id: 'wsl-powershell',
      command: 'powershell.exe',
      output: 'tagged',
    })
    expect(wsl?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
    expect(clipboardCommandFor('wsl', {})?.id).toBe('wsl-powershell')
  })

  test('darwin 优先 pngpaste，osascript 读 PNGf/文本兜底', () => {
    const commands = clipboardCommandsFor('darwin', {})
    expect(commands.map((item) => item.id)).toEqual(['darwin-pngpaste', 'darwin-osascript'])
    expect(commands[0]).toEqual({
      id: 'darwin-pngpaste',
      command: 'pngpaste',
      args: ['-'],
      output: 'png',
    })
    expect(commands[1]).toMatchObject({
      id: 'darwin-osascript',
      command: 'osascript',
      output: 'tagged',
    })
    expect(commands[1]!.args[0]).toBe('-e')
    const script = commands[1]!.args[1]!
    expect(script).toContain('PNGf')
    expect(script).toContain('the clipboard as text')
    expect(script).toContain('NUMA_CLIPBOARD_TEMP')
    expect(clipboardCommandFor('darwin', {})?.id).toBe('darwin-pngpaste')
  })

  test('linux：wl-paste 优先，xclip/xsel 兜底，读 image/png 与文本', () => {
    const commands = clipboardCommandsFor('linux', {})
    expect(commands.map((item) => item.id)).toEqual([
      'linux-wl-paste-image',
      'linux-wl-paste-text',
      'linux-xclip-image',
      'linux-xclip-text',
      'linux-xsel-text',
    ])
    expect(commands[0]).toMatchObject({
      command: 'wl-paste',
      args: ['--no-newline', '--type', 'image/png'],
      output: 'png',
    })
    expect(commands[1]).toMatchObject({
      command: 'wl-paste',
      args: ['--no-newline', '--type', 'text/plain;charset=utf-8'],
      output: 'text',
    })
    expect(commands[2]).toMatchObject({
      command: 'xclip',
      args: ['-selection', 'clipboard', '-t', 'image/png', '-o'],
      output: 'png',
    })
    expect(commands[3]).toMatchObject({
      command: 'xclip',
      args: ['-selection', 'clipboard', '-t', 'UTF8_STRING', '-o'],
      output: 'text',
    })
    expect(commands[4]).toMatchObject({
      command: 'xsel',
      args: ['--clipboard', '--output'],
      output: 'text',
    })
    expect(clipboardCommandFor('linux', {})?.id).toBe('linux-wl-paste-image')
  })

  test('未知平台没有命令', () => {
    expect(clipboardCommandsFor('freebsd', {})).toEqual([])
    expect(clipboardCommandFor('freebsd', {})).toBeNull()
  })
})

describe('hasImageExtension / windowsPathToWslPath', () => {
  test('图片扩展名大小写不敏感，拒绝伪装后缀', () => {
    for (const name of ['a.png', 'a.PNG', 'a.jpg', 'a.JPEG', 'a.webp', 'a.gif', 'a.bmp']) {
      expect(hasImageExtension(name)).toBe(true)
    }
    for (const name of ['a', 'a.txt', 'a.png.exe', 'dir.png/file']) {
      expect(hasImageExtension(name)).toBe(false)
    }
  })

  test('Windows 盘符路径转 WSL 挂载路径', () => {
    expect(windowsPathToWslPath('C:\\Users\\a\\x.png')).toBe('/mnt/c/Users/a/x.png')
    expect(windowsPathToWslPath('D:/tmp/x.png')).toBe('/mnt/d/tmp/x.png')
    expect(windowsPathToWslPath('C:', { NUMA_WSL_MOUNT_ROOT: '/custom/' })).toBe('/custom/c')
    expect(windowsPathToWslPath('/tmp/x.png')).toBe('/tmp/x.png')
    expect(windowsPathToWslPath('\\\\server\\share\\x.png')).toBe('\\\\server\\share\\x.png')
    expect(windowsPathToWslPath('\\\\wsl$\\Ubuntu\\tmp\\numa-clipboard-a\\x.png')).toBe(
      '/tmp/numa-clipboard-a/x.png',
    )
    expect(windowsPathToWslPath('\\\\wsl.localhost\\Ubuntu\\home\\a\\x.png')).toBe('/home/a/x.png')
  })
})

describe('parseClipboardTaggedOutput', () => {
  test('解析 IMAGE / FILE / TEXT / NONE，FILE 过滤图片扩展名', () => {
    expect(parseClipboardTaggedOutput('IMAGE\tC:\\tmp\\a.png\n')).toEqual({
      kind: 'image',
      path: 'C:\\tmp\\a.png',
      temp: true,
    })
    expect(parseClipboardTaggedOutput('FILE\tC:\\tmp\\SHOT.PNG\r\n')).toEqual({
      kind: 'image',
      path: 'C:\\tmp\\SHOT.PNG',
      temp: false,
    })
    expect(parseClipboardTaggedOutput('FILE\tC:\\tmp\\notes.txt')).toEqual({
      kind: 'text',
      text: 'C:\\tmp\\notes.txt',
    })
    expect(parseClipboardTaggedOutput('FILE\tC:\\tmp\\a.png.exe')).toEqual({
      kind: 'text',
      text: 'C:\\tmp\\a.png.exe',
    })
    expect(parseClipboardTaggedOutput('TEXT\thello')).toEqual({ kind: 'text', text: 'hello' })
    expect(parseClipboardTaggedOutput('TEXT\thello\nworld\n')).toEqual({
      kind: 'text',
      text: 'hello\nworld',
    })
    expect(parseClipboardTaggedOutput('NONE')).toEqual({ kind: 'none' })
    expect(parseClipboardTaggedOutput('')).toEqual({ kind: 'none' })
    expect(parseClipboardTaggedOutput('WHAT\tabc')).toEqual({ kind: 'none' })
    expect(parseClipboardTaggedOutput('IMAGE\t')).toEqual({ kind: 'none' })
    expect(parseClipboardTaggedOutput('IMAGE\tC:\\tmp\\a.txt')).toEqual({ kind: 'none' })
    expect(parseClipboardTaggedOutput('FILE\t')).toEqual({ kind: 'none' })
  })

  test('忽略 BOM / 前导空行，WSL 转换盘符路径', () => {
    expect(parseClipboardTaggedOutput('\uFEFFIMAGE\tD:\\a\\b.png', 'win32')).toEqual({
      kind: 'image',
      path: 'D:\\a\\b.png',
      temp: true,
    })
    expect(parseClipboardTaggedOutput('\nIMAGE\tD:\\a\\b.png', 'win32')).toEqual({
      kind: 'image',
      path: 'D:\\a\\b.png',
      temp: true,
    })
    expect(parseClipboardTaggedOutput('IMAGE\tC:\\Users\\a\\Temp\\x.png', 'wsl')).toEqual({
      kind: 'image',
      path: '/mnt/c/Users/a/Temp/x.png',
      temp: true,
    })
    expect(parseClipboardTaggedOutput('FILE\tC:\\data\\notes.txt', 'wsl')).toEqual({
      kind: 'text',
      text: '/mnt/c/data/notes.txt',
    })
  })
})

describe('readClipboardImageWith', () => {
  test('上限与超时常量', () => {
    expect(CLIPBOARD_IMAGE_MAX_BYTES).toBe(1024 * 1024 * 1024)
    expect(CLIPBOARD_TIMEOUT_MS).toBe(8000)
  })

  test('win32：IMAGE 校验大小，传超时、临时目录与 1 GiB 封顶', async () => {
    const { calls, runner } = recordingRunner(() => ({
      ok: true,
      stdout: 'IMAGE\tC:\\tmp\\photo.png\n',
    }))
    const vf = virtualFs({ sizes: { 'C:\\tmp\\photo.png': 2048 } })
    const result = await readClipboardImageWith({
      platform: 'win32',
      env: {},
      runner,
      fs: vf.fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result).toEqual({ kind: 'image', path: 'C:\\tmp\\photo.png', temp: true })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('powershell.exe')
    expect(calls[0]!.options).toMatchObject({
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      maxBytes: CLIPBOARD_IMAGE_MAX_BYTES,
      binary: false,
      env: { NUMA_CLIPBOARD_TEMP: TEST_TEMP_DIR },
    })
    expect(vf.mkdtempCalls).toEqual([])
  })

  test('win32：超过 1 GiB 的图片直接丢弃，自定义上限与超时生效', async () => {
    const hugePath = 'C:\\tmp\\huge.png'
    const over = recordingRunner(() => ({ ok: true, stdout: `IMAGE\t${hugePath}` }))
    const vf = virtualFs({ sizes: { [hugePath]: CLIPBOARD_IMAGE_MAX_BYTES + 1 } })
    expect(
      await readClipboardImageWith({
        platform: 'win32',
        env: {},
        runner: over.runner,
        fs: vf.fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'none' })

    const exact = recordingRunner(() => ({ ok: true, stdout: `IMAGE\t${hugePath}` }))
    const vfExact = virtualFs({ sizes: { [hugePath]: CLIPBOARD_IMAGE_MAX_BYTES } })
    expect(
      await readClipboardImageWith({
        platform: 'win32',
        env: {},
        runner: exact.runner,
        fs: vfExact.fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'image', path: hugePath, temp: true })

    const bounded = recordingRunner(() => ({ ok: true, stdout: 'NONE' }))
    await readClipboardImageWith({
      platform: 'win32',
      env: {},
      runner: bounded.runner,
      fs: virtualFs().fs,
      tempDir: TEST_TEMP_DIR,
      maxBytes: CLIPBOARD_IMAGE_MAX_BYTES * 4,
      timeoutMs: 99,
    })
    expect(bounded.calls[0]!.options.maxBytes).toBe(CLIPBOARD_IMAGE_MAX_BYTES)
    expect(bounded.calls[0]!.options.timeoutMs).toBe(99)

    const invalid = recordingRunner(() => ({ ok: true, stdout: 'NONE' }))
    await readClipboardImageWith({
      platform: 'win32',
      env: {},
      runner: invalid.runner,
      fs: virtualFs().fs,
      tempDir: TEST_TEMP_DIR,
      maxBytes: 12,
      timeoutMs: 0,
    })
    expect(invalid.calls[0]!.options.maxBytes).toBe(12)
    expect(invalid.calls[0]!.options.timeoutMs).toBe(CLIPBOARD_TIMEOUT_MS)
  })

  test('win32：runner 失败、超时、抛错都折叠成 none', async () => {
    const failed = recordingRunner(() => ({ ok: false, error: 'Access denied', timedOut: true }))
    expect(
      await readClipboardImageWith({
        platform: 'win32',
        env: {},
        runner: failed.runner,
        fs: virtualFs().fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'none' })

    const thrown = recordingRunner(() => new Error('spawn failed'))
    expect(
      await readClipboardImageWith({
        platform: 'win32',
        env: {},
        runner: thrown.runner,
        fs: virtualFs().fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'none' })

    const rejected = recordingRunner(async () => {
      throw new Error('async boom')
    })
    expect(
      await readClipboardImageWith({
        platform: 'win32',
        env: {},
        runner: rejected.runner,
        fs: virtualFs().fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'none' })
  })

  test('win32 FILE 输出：图片扩展名走 image，非图片走 text', async () => {
    const imageRunner = recordingRunner(() => ({ ok: true, stdout: 'FILE\tC:\\tmp\\pic.JPEG' }))
    const vf = virtualFs({ sizes: { 'C:\\tmp\\pic.JPEG': 10 } })
    expect(
      await readClipboardImageWith({
        platform: 'win32',
        env: {},
        runner: imageRunner.runner,
        fs: vf.fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'image', path: 'C:\\tmp\\pic.JPEG', temp: false })

    const textRunner = recordingRunner(() => ({ ok: true, stdout: 'FILE\tC:\\tmp\\notes.txt' }))
    expect(
      await readClipboardImageWith({
        platform: 'win32',
        env: {},
        runner: textRunner.runner,
        fs: virtualFs().fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'text', text: 'C:\\tmp\\notes.txt' })
  })

  test('WSL：走 powershell.exe 并把盘符路径转成 /mnt/c/...', async () => {
    const windowsPath = 'C:\\Users\\a\\Temp\\shot.png'
    const translated = '/mnt/c/Users/a/Temp/shot.png'
    const { calls, runner } = recordingRunner(() => ({
      ok: true,
      stdout: `IMAGE\t${windowsPath}\n`,
    }))
    const vf = virtualFs({ sizes: { [translated]: 4096 } })
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
      runner,
      fs: vf.fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result).toEqual({ kind: 'image', path: translated, temp: true })
    expect(calls[0]!.command).toBe('powershell.exe')
  })

  test('WSL：/mnt/c 临时目录转盘符路径传 PowerShell，返回路径再转回 /mnt/c', async () => {
    const tempDir = '/mnt/c/Users/a/Temp/numa-clipboard-wsl'
    const windowsFile = 'C:\\Users\\a\\Temp\\numa-clipboard-wsl\\muse-paste-1.png'
    const translated = '/mnt/c/Users/a/Temp/numa-clipboard-wsl/muse-paste-1.png'
    const { calls, runner } = recordingRunner(() => ({
      ok: true,
      stdout: `IMAGE\t${windowsFile}\n`,
    }))
    const vf = virtualFs({ sizes: { [translated]: 128 } })
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
      runner,
      fs: vf.fs,
      tempDir,
    })
    expect(calls[0]!.options.env.NUMA_CLIPBOARD_TEMP).toBe('C:\\Users\\a\\Temp\\numa-clipboard-wsl')
    expect(result).toEqual({ kind: 'image', path: translated, temp: true })
  })

  test('WSL：挂载根外 Linux 临时目录转 \\\\wsl$ 路径，不被盘符正则拒绝', async () => {
    const tempDir = '/tmp/numa-clipboard-abc'
    const windowsFile = '\\\\wsl$\\Ubuntu\\tmp\\numa-clipboard-abc\\muse-paste-1.png'
    const translated = '/tmp/numa-clipboard-abc/muse-paste-1.png'
    const { calls, runner } = recordingRunner(() => ({
      ok: true,
      stdout: `IMAGE\t${windowsFile}\n`,
    }))
    const vf = virtualFs({ sizes: { [translated]: 64 } })
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu' },
      runner,
      fs: vf.fs,
      tempDir,
    })
    expect(calls[0]!.options.env.NUMA_CLIPBOARD_TEMP).toBe('\\\\wsl$\\Ubuntu\\tmp\\numa-clipboard-abc')
    expect(result).toEqual({ kind: 'image', path: translated, temp: true })
    const script = calls[0]!.args[3]!
    expect(script).toContain(`'^[A-Za-z]:|^${'\\'.repeat(4)}'`)
  })

  test('darwin：pngpaste 成功时落临时 PNG 文件且不调 osascript', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const { calls, runner } = recordingRunner(() => ({ ok: true, bytes: png }))
    const vf = virtualFs()
    const result = await readClipboardImageWith({
      platform: 'darwin',
      env: {},
      runner,
      fs: vf.fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result.kind).toBe('image')
    if (result.kind !== 'image') return
    expect(result.temp).toBe(true)
    expect(result.path.startsWith(TEST_TEMP_DIR)).toBe(true)
    expect(result.path.endsWith('.png')).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('pngpaste')
    expect(calls[0]!.options.binary).toBe(true)
    expect(calls[0]!.options.env.NUMA_CLIPBOARD_TEMP).toBe(TEST_TEMP_DIR)
    expect(vf.writes).toHaveLength(1)
    expect(vf.writes[0]!.path).toBe(result.path)
    expect(Array.from(vf.writes[0]!.data)).toEqual(Array.from(png))
  })

  test('darwin：pngpaste 失败回退 osascript 文本', async () => {
    const { calls, runner } = recordingRunner((command) => {
      if (command === 'pngpaste') return { ok: false, error: 'pngpaste: no image' }
      return { ok: true, stdout: 'TEXT\t来自 macOS\r\n' }
    })
    const result = await readClipboardImageWith({
      platform: 'darwin',
      env: {},
      runner,
      fs: virtualFs().fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result).toEqual({ kind: 'text', text: '来自 macOS' })
    expect(calls.map((call) => call.command)).toEqual(['pngpaste', 'osascript'])
    expect(calls[0]!.args).toEqual(['-'])
    expect(calls[0]!.options.binary).toBe(true)
    expect(calls[1]!.options.binary).toBe(false)
    expect(calls[1]!.options.env.NUMA_CLIPBOARD_TEMP).toBe(TEST_TEMP_DIR)
  })

  test('darwin：pngpaste 空输出回退 osascript 的 IMAGE', async () => {
    const { calls, runner } = recordingRunner((command) => {
      if (command === 'pngpaste') return { ok: true, bytes: new Uint8Array(0) }
      return { ok: true, stdout: 'IMAGE\t/tmp/osascript-shot.png' }
    })
    const vf = virtualFs({ sizes: { '/tmp/osascript-shot.png': 128 } })
    const result = await readClipboardImageWith({
      platform: 'darwin',
      env: {},
      runner,
      fs: vf.fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result).toEqual({ kind: 'image', path: '/tmp/osascript-shot.png', temp: true })
    expect(calls.map((call) => call.command)).toEqual(['pngpaste', 'osascript'])
  })

  test('linux：wl-paste 图片成功直接落盘，不再尝试后续命令', async () => {
    const png = new Uint8Array([1, 2, 3, 0xb0])
    const { calls, runner } = recordingRunner((command, args) =>
      args.includes('image/png') ? { ok: true, bytes: png } : { ok: false, error: 'no text' },
    )
    const vf = virtualFs()
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: {},
      runner,
      fs: vf.fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result.kind).toBe('image')
    if (result.kind !== 'image') return
    expect(result.temp).toBe(true)
    expect(result.path.startsWith(TEST_TEMP_DIR)).toBe(true)
    expect(result.path.endsWith('.png')).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('wl-paste')
    expect(calls[0]!.options.binary).toBe(true)
    expect(Array.from(vf.writes[0]!.data)).toEqual(Array.from(png))
  })

  test('linux：wl-paste 失败后按 xclip/xsel 顺序兜底，读到文本即停', async () => {
    const { calls, runner } = recordingRunner((command) => {
      if (command === 'xsel') return { ok: true, stdout: 'from xsel' }
      return { ok: false, error: 'empty' }
    })
    const vf = virtualFs()
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: {},
      runner,
      fs: vf.fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result).toEqual({ kind: 'text', text: 'from xsel' })
    expect(calls.map((call) => call.command)).toEqual([
      'wl-paste',
      'wl-paste',
      'xclip',
      'xclip',
      'xsel',
    ])
    expect(calls[4]!.options.binary).toBe(false)
    expect(vf.writes).toEqual([])
  })

  test('linux：wl-paste 图片/文本都失败后 xclip 图片成功', async () => {
    const { calls, runner } = recordingRunner((command, args) => {
      if (command === 'xclip' && args.includes('image/png')) {
        return { ok: true, bytes: new Uint8Array([9, 8, 7]) }
      }
      return { ok: false, error: 'empty' }
    })
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: {},
      runner,
      fs: virtualFs().fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result.kind).toBe('image')
    expect(calls.map((call) => call.command)).toEqual(['wl-paste', 'wl-paste', 'xclip'])
  })

  test('linux：超过上限的图片直接丢弃且不落盘；写盘失败继续兜底', async () => {
    const over = recordingRunner(() => ({ ok: true, bytes: new Uint8Array([1, 2, 3, 4, 5]) }))
    const vfOver = virtualFs()
    expect(
      await readClipboardImageWith({
        platform: 'linux',
        env: {},
        runner: over.runner,
        fs: vfOver.fs,
        tempDir: TEST_TEMP_DIR,
        maxBytes: 4,
      }),
    ).toEqual({ kind: 'none' })
    expect(vfOver.writes).toEqual([])

    const writeFail = recordingRunner((_command, args) => {
      if (args.includes('image/png')) return { ok: true, bytes: new Uint8Array([1]) }
      return { ok: true, stdout: 'fallback text' }
    })
    const vfFail = virtualFs({ failWrite: true })
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: {},
      runner: writeFail.runner,
      fs: vfFail.fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result).toEqual({ kind: 'text', text: 'fallback text' })
    expect(writeFail.calls).toHaveLength(2)
  })

  test('linux：全部命令失败折叠成 none', async () => {
    const { calls, runner } = recordingRunner(() => ({ ok: false, error: 'nothing' }))
    const result = await readClipboardImageWith({
      platform: 'linux',
      env: {},
      runner,
      fs: virtualFs().fs,
      tempDir: TEST_TEMP_DIR,
    })
    expect(result).toEqual({ kind: 'none' })
    expect(calls).toHaveLength(5)
  })

  test('省略 tempDir 时用注入 fs.mkdtemp 创建目录并传给子进程', async () => {
    const { calls, runner } = recordingRunner(() => ({ ok: true, stdout: 'TEXT\thi' }))
    const mkdtempCalls: string[] = []
    const vf = virtualFs()
    const fs: Partial<ClipboardFs> = {
      ...vf.fs,
      mkdtemp: (prefix) => {
        mkdtempCalls.push(prefix)
        return '/virtual/numa-clipboard-abc'
      },
    }
    const result = await readClipboardImageWith({ platform: 'win32', env: {}, runner, fs })
    expect(result).toEqual({ kind: 'text', text: 'hi' })
    expect(mkdtempCalls).toHaveLength(1)
    expect(mkdtempCalls[0]).toContain('numa-clipboard-')
    expect(calls[0]!.options.env.NUMA_CLIPBOARD_TEMP).toBe('/virtual/numa-clipboard-abc')
  })

  test('readClipboardImage 保持无参兼容并折叠异常', async () => {
    const compatible: () => Promise<ClipboardResult> = readClipboardImage
    expect(typeof compatible).toBe('function')

    const { runner } = recordingRunner(() => new Error('boom'))
    expect(
      await readClipboardImage({
        platform: 'win32',
        env: {},
        runner,
        fs: virtualFs().fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'none' })

    const okRunner = recordingRunner(() => ({ ok: true, stdout: 'TEXT\tok' }))
    expect(
      await readClipboardImage({
        platform: 'win32',
        env: {},
        runner: okRunner.runner,
        fs: virtualFs().fs,
        tempDir: TEST_TEMP_DIR,
      }),
    ).toEqual({ kind: 'text', text: 'ok' })
  })
})

describe('cleanupClipboardTempFile', () => {
  test('删除临时文件并回收空的 numa-clipboard- 父目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'numa-spec-clipboard-'))
    try {
      const tempDir = mkdtempSync(join(root, 'numa-clipboard-'))
      const file = join(tempDir, 'numa-paste-1.png')
      writeFileSync(file, new Uint8Array([1, 2, 3]))
      expect(existsSync(file)).toBe(true)
      expect(isClipboardTempFilePath(file)).toBe(true)
      cleanupClipboardTempFile(file)
      expect(existsSync(file)).toBe(false)
      expect(existsSync(tempDir)).toBe(false)
      expect(() => cleanupClipboardTempFile(file)).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('用户原图（FileDrop）绝不被删：非临时父目录 / 非进程前缀 / tmpdir 外都保留', () => {
    const root = mkdtempSync(join(tmpdir(), 'numa-spec-clipboard-'))
    try {
      const keepDir = join(root, 'keep-dir')
      mkdirSync(keepDir)
      const file = join(keepDir, 'shot.png')
      writeFileSync(file, new Uint8Array([1]))
      expect(isClipboardTempFilePath(file)).toBe(false)
      cleanupClipboardTempFile(file)
      expect(existsSync(file)).toBe(true)
      expect(existsSync(keepDir)).toBe(true)

      // 即使在 numa-clipboard- 目录里，不是本进程生成的临时文件名也不能删。
      const sharedTemp = mkdtempSync(join(root, 'numa-clipboard-'))
      const userFile = join(sharedTemp, 'shot.png')
      writeFileSync(userFile, new Uint8Array([1]))
      expect(isClipboardTempFilePath(userFile)).toBe(false)
      cleanupClipboardTempFile(userFile)
      expect(existsSync(userFile)).toBe(true)
      expect(existsSync(sharedTemp)).toBe(true)

      // 临时目录外的同名文件（例如桌面上的截图）同样保留。
      const outside = mkdtempSync(join(root, 'desktop-'))
      const desktopFile = join(outside, 'numa-paste-1.png')
      writeFileSync(desktopFile, new Uint8Array([1]))
      expect(isClipboardTempFilePath(desktopFile)).toBe(false)
      cleanupClipboardTempFile(desktopFile)
      expect(existsSync(desktopFile)).toBe(true)

      expect(() => cleanupClipboardTempFile('')).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('目录非空时保留目录；两个临时文件各自删除后回收空目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'numa-spec-clipboard-'))
    try {
      const sharedTemp = mkdtempSync(join(root, 'numa-clipboard-'))
      const first = join(sharedTemp, 'numa-paste-a.png')
      const second = join(sharedTemp, 'muse-paste-b.png')
      writeFileSync(first, new Uint8Array([1]))
      writeFileSync(second, new Uint8Array([2]))
      cleanupClipboardTempFile(first)
      expect(existsSync(first)).toBe(false)
      expect(existsSync(sharedTemp)).toBe(true)
      cleanupClipboardTempFile(second)
      expect(existsSync(second)).toBe(false)
      expect(existsSync(sharedTemp)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
