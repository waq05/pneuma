/**
 * external-editor 测试：命令解析（引号/Windows 路径）、VISUAL/EDITOR/平台默认解析、
 * 临时文件读写清理顺序、空文件、失败信息保留、取消与超时（runner 不响应 signal 也生效）。
 *
 * @module dsc/packages/tui/app/external-editor.spec
 */
import { describe, expect, test } from 'vitest'
import {
  editorSpawnSpec,
  externalEditorOutcome,
  openInExternalEditor,
  parseEditorCommand,
  quoteWindowsShellArg,
  resolveEditor,
} from './external-editor.js'

interface FakeFs {
  readonly files: Map<string, string>
  readonly write: (path: string, content: string) => void
  readonly read: (path: string) => string
  readonly unlink: (path: string) => void
}

function createFakeFs(): FakeFs {
  const files = new Map<string, string>()
  return {
    files,
    write(path, content) {
      files.set(path, content)
    },
    read(path) {
      const value = files.get(path)
      if (value === undefined) throw new Error(`missing temp file: ${path}`)
      return value
    },
    unlink(path) {
      files.delete(path)
    },
  }
}

describe('parseEditorCommand', () => {
  test('普通命令与多个参数，连续空白折叠', () => {
    expect(parseEditorCommand('code --wait')).toEqual({ command: 'code', args: ['--wait'] })
    expect(parseEditorCommand('  vim   -u NONE  -n  ')).toEqual({
      command: 'vim',
      args: ['-u', 'NONE', '-n'],
    })
  })

  test('双引号包住带空格路径（Windows 反斜杠保留）与带空格参数', () => {
    expect(parseEditorCommand('"C:\\Program Files\\Microsoft VS Code\\code.exe" --wait')).toEqual({
      command: 'C:\\Program Files\\Microsoft VS Code\\code.exe',
      args: ['--wait'],
    })
    expect(parseEditorCommand('code --user-data-dir "/tmp/my dir" --wait')).toEqual({
      command: 'code',
      args: ['--user-data-dir', '/tmp/my dir', '--wait'],
    })
  })

  test('单引号、空引号参数、空串与未闭合引号', () => {
    expect(parseEditorCommand("'C:\\Program Files\\Editor\\ed.exe' --wait")).toEqual({
      command: 'C:\\Program Files\\Editor\\ed.exe',
      args: ['--wait'],
    })
    expect(parseEditorCommand('code ""')).toEqual({ command: 'code', args: [''] })
    expect(parseEditorCommand('')).toEqual({ command: '', args: [] })
    expect(parseEditorCommand('   ')).toEqual({ command: '', args: [] })
    expect(parseEditorCommand('"C:\\Program Files\\Editor\\ed.exe --wait')).toEqual({
      command: 'C:\\Program Files\\Editor\\ed.exe --wait',
      args: [],
    })
  })
})

describe('resolveEditor', () => {
  test('VISUAL 优先于 EDITOR，支持带引号命令，空值回退', () => {
    expect(resolveEditor({ VISUAL: 'code --wait', EDITOR: 'vim' }, 'linux')).toMatchObject({
      command: 'code',
      args: ['--wait'],
      source: 'VISUAL',
    })
    expect(
      resolveEditor({ VISUAL: '  ', EDITOR: '"C:\\Program Files\\Ed\\ed.exe" -w' }, 'win32'),
    ).toEqual({
      command: 'C:\\Program Files\\Ed\\ed.exe',
      args: ['-w'],
      source: 'EDITOR',
      raw: '"C:\\Program Files\\Ed\\ed.exe" -w',
    })
  })

  test('缺省按平台：win32 notepad、darwin open -W -t、其余 nano', () => {
    expect(resolveEditor({}, 'win32')).toMatchObject({
      command: 'notepad',
      args: [],
      source: 'default',
    })
    expect(resolveEditor({}, 'darwin')).toMatchObject({
      command: 'open',
      args: ['-W', '-t'],
      source: 'default',
    })
    expect(resolveEditor({}, 'linux')).toMatchObject({
      command: 'nano',
      args: [],
      source: 'default',
    })
    expect(resolveEditor({}, 'freebsd')).toMatchObject({ command: 'nano', args: [] })
  })
})

describe('openInExternalEditor 成功路径', () => {
  test('写 .md → 等编辑器（收到命令/参数）→ 读回 → 清理', async () => {
    const fs = createFakeFs()
    const events: string[] = []
    const seen: { command: string; args: string[]; text?: string; path?: string } = {
      command: '',
      args: [],
    }
    const original = '第一行\n第二行 😀'
    const result = await openInExternalEditor({
      text: original,
      editor: '"C:\\Program Files\\Microsoft VS Code\\code.exe" --wait',
      write: (path, content) => {
        events.push('write')
        fs.write(path, content)
      },
      read: (path) => {
        events.push('read')
        return `${fs.read(path)}\n编辑后新增`
      },
      unlink: (path) => {
        events.push('unlink')
        fs.unlink(path)
      },
      runner: (command, args, context) => {
        events.push('run')
        seen.command = command
        seen.args = args
        expect(context.signal).toBeDefined()
        expect(context.signal?.aborted).toBe(false)
        const entries = [...fs.files.entries()]
        expect(entries).toHaveLength(1)
        const [path, content] = entries[0] ?? ['', '']
        seen.path = path
        seen.text = content
        expect(content).toBe(original)
        expect(path.endsWith('.md')).toBe(true)
        return { ok: true, code: 0 }
      },
    })

    expect(result).toEqual({ ok: true, text: `${original}\n编辑后新增` })
    expect(seen.command).toBe('C:\\Program Files\\Microsoft VS Code\\code.exe')
    expect(seen.args).toEqual(['--wait'])
    expect(seen.path?.endsWith('.md')).toBe(true)
    expect(events).toEqual(['write', 'run', 'read', 'unlink'])
    expect(fs.files.size).toBe(0)
  })

  test('省略 editor 走 env / 平台默认；显式对象与空串回退', async () => {
    const fs = createFakeFs()
    const calls: Array<{ command: string; args: string[] }> = []
    const runner = (command: string, args: string[]) => {
      calls.push({ command, args })
      return true
    }
    const base = {
      text: 'draft',
      write: fs.write,
      read: () => 'edited',
      unlink: fs.unlink,
      runner,
    }

    expect(
      await openInExternalEditor({
        ...base,
        env: { VISUAL: 'code --wait', EDITOR: 'vim' },
        platform: 'linux',
      }),
    ).toEqual({ ok: true, text: 'edited' })
    expect(
      await openInExternalEditor({ ...base, env: {}, platform: 'linux' }),
    ).toEqual({ ok: true, text: 'edited' })
    expect(
      await openInExternalEditor({ ...base, editor: { command: 'ed', args: ['-w'] } }),
    ).toEqual({ ok: true, text: 'edited' })
    expect(
      await openInExternalEditor({
        ...base,
        editor: '  ',
        env: { EDITOR: 'nano' },
        platform: 'linux',
      }),
    ).toEqual({ ok: true, text: 'edited' })
    expect(calls).toEqual([
      { command: 'code', args: ['--wait'] },
      { command: 'nano', args: [] },
      { command: 'ed', args: ['-w'] },
      { command: 'nano', args: [] },
    ])
  })

  test('空文件是合法编辑结果：返回 text 空串，不悄悄保留原文', async () => {
    const fs = createFakeFs()
    const result = await openInExternalEditor({
      text: 'original',
      editor: 'nano',
      write: fs.write,
      read: () => '',
      unlink: fs.unlink,
      runner: () => true,
    })
    expect(result).toEqual({ ok: true, text: '' })
    expect(fs.files.size).toBe(0)
  })

  test('清理失败被忽略：成功结果仍返回编辑后的文本', async () => {
    const fs = createFakeFs()
    const result = await openInExternalEditor({
      text: 'draft',
      editor: 'nano',
      write: fs.write,
      read: () => 'edited',
      unlink: () => {
        throw new Error('file locked')
      },
      runner: () => true,
    })
    expect(result).toEqual({ ok: true, text: 'edited' })
  })
})

describe('openInExternalEditor 失败 / 取消 / 超时', () => {
  test('编辑器返回失败：保留错误文本与退出码，不读文件，仍清理', async () => {
    const fs = createFakeFs()
    let readCalled = false
    const result = await openInExternalEditor({
      text: 'draft',
      editor: 'code --wait',
      write: fs.write,
      read: (path) => {
        readCalled = true
        return fs.read(path)
      },
      unlink: fs.unlink,
      runner: () => ({ ok: false, code: 1, error: 'cannot open display' }),
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('cannot open display')
      expect(result.error).toContain('退出码 1')
    }
    expect(readCalled).toBe(false)
    expect(fs.files.size).toBe(0)
  })

  test('runner 抛错 / 返回 false：错误信息保留，清理照常', async () => {
    const fs = createFakeFs()
    const thrown = await openInExternalEditor({
      text: 'draft',
      editor: 'ed',
      write: fs.write,
      read: () => 'edited',
      unlink: fs.unlink,
      runner: () => {
        throw new Error('boom from runner')
      },
    })
    expect(thrown.ok).toBe(false)
    if (!thrown.ok) expect(thrown.error).toContain('boom from runner')
    expect(fs.files.size).toBe(0)

    const falseResult = await openInExternalEditor({
      text: 'draft',
      editor: 'ed',
      write: fs.write,
      read: () => 'edited',
      unlink: fs.unlink,
      runner: () => false,
    })
    expect(falseResult.ok).toBe(false)
    if (!falseResult.ok) expect(falseResult.error).toContain('runner returned false')
    expect(fs.files.size).toBe(0)
  })

  test('写临时文件失败：不启动编辑器、不调 read / unlink', async () => {
    const events: string[] = []
    const result = await openInExternalEditor({
      text: 'draft',
      editor: 'nano',
      write: () => {
        events.push('write')
        throw new Error('disk full')
      },
      read: () => {
        events.push('read')
        return ''
      },
      unlink: () => {
        events.push('unlink')
      },
      runner: () => {
        events.push('run')
        return true
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('disk full')
    expect(events).toEqual(['write'])
  })

  test('读回失败：报告错误并清理临时文件', async () => {
    const fs = createFakeFs()
    const result = await openInExternalEditor({
      text: 'draft',
      editor: 'nano',
      write: fs.write,
      read: () => {
        throw new Error('permission denied')
      },
      unlink: fs.unlink,
      runner: () => true,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('permission denied')
    expect(fs.files.size).toBe(0)
  })

  test('已取消：写临时文件前直接失败，不触碰 IO / runner', async () => {
    const events: string[] = []
    const controller = new AbortController()
    controller.abort('用户取消')
    const result = await openInExternalEditor({
      text: 'draft',
      editor: 'nano',
      signal: controller.signal,
      write: () => {
        events.push('write')
      },
      read: () => {
        events.push('read')
        return ''
      },
      unlink: () => {
        events.push('unlink')
      },
      runner: () => {
        events.push('run')
        return true
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('取消')
      expect(result.error).toContain('用户取消')
    }
    expect(events).toEqual([])
  })

  test('运行中取消：立即返回取消错误并清理（即使 runner 不响应 signal）', async () => {
    const fs = createFakeFs()
    const controller = new AbortController()
    let sawSignal: AbortSignal | undefined
    const result = await openInExternalEditor({
      text: 'draft',
      editor: 'nano',
      write: fs.write,
      read: () => 'edited',
      unlink: fs.unlink,
      signal: controller.signal,
      runner: (_command, _args, context) => {
        sawSignal = context.signal
        controller.abort()
        // 永不 resolve，也不主动响应 signal：靠调用方竞速返回。
        return new Promise<boolean>(() => {})
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('取消')
    expect(sawSignal).toBeInstanceOf(AbortSignal)
    expect(sawSignal?.aborted).toBe(true)
    expect(fs.files.size).toBe(0)
  })

  test('超时：返回超时错误并清理（runner 不响应 signal / 永不返回）', async () => {
    const fs = createFakeFs()
    let sawSignal: AbortSignal | undefined
    const result = await openInExternalEditor({
      text: 'draft',
      editor: 'nano',
      timeoutMs: 10,
      write: fs.write,
      read: () => 'edited',
      unlink: fs.unlink,
      runner: (_command, _args, context) => {
        sawSignal = context.signal
        return new Promise<boolean>(() => {})
      },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('超时')
    expect(result).not.toHaveProperty('text')
    expect(sawSignal?.aborted).toBe(true)
    expect(fs.files.size).toBe(0)
  })
})

describe('Windows 带空格路径引用与写回结果判定', () => {
  test('quoteWindowsShellArg：空格/引号加引号，普通参数原样', () => {
    expect(quoteWindowsShellArg('--wait')).toBe('--wait')
    expect(quoteWindowsShellArg('C:\\Temp\\a.md')).toBe('C:\\Temp\\a.md')
    expect(quoteWindowsShellArg('C:\\Users\\My Name\\a.md')).toBe('"C:\\Users\\My Name\\a.md"')
    expect(quoteWindowsShellArg('a "b" c')).toBe('"a \\"b\\" c"')
    expect(quoteWindowsShellArg('')).toBe('""')
  })

  test('editorSpawnSpec：.cmd shim 走 shell 且逐参数引用，.exe 直接 spawn 不引用', () => {
    const shim = editorSpawnSpec(
      'code',
      ['--wait', 'C:\\Users\\My Name\\AppData\\Local\\Temp\\pneuma x.md'],
      'win32',
    )
    expect(shim).toEqual({
      command: 'code',
      args: ['--wait', '"C:\\Users\\My Name\\AppData\\Local\\Temp\\pneuma x.md"'],
      shell: true,
    })
    const exe = editorSpawnSpec(
      'C:\\Program Files\\Microsoft VS Code\\code.exe',
      ['--wait', 'C:\\Users\\My Name\\tmp.md'],
      'win32',
    )
    expect(exe).toEqual({
      command: 'C:\\Program Files\\Microsoft VS Code\\code.exe',
      args: ['--wait', 'C:\\Users\\My Name\\tmp.md'],
      shell: false,
    })
    const linux = editorSpawnSpec('code', ['--wait', '/tmp/a b.md'], 'linux')
    expect(linux.shell).toBe(false)
    expect(linux.args).toEqual(['--wait', '/tmp/a b.md'])
  })

  test('externalEditorOutcome：退出码 0 但内容未变不提示已写回；失败保留错误', () => {
    expect(externalEditorOutcome({ ok: true, text: 'same' }, 'same')).toEqual({
      apply: false,
      notice: '外部编辑器已关闭（内容未变化）',
    })
    expect(externalEditorOutcome({ ok: true, text: 'new' }, 'old')).toEqual({
      apply: true,
      text: 'new',
      notice: '已从外部编辑器写回草稿',
    })
    expect(externalEditorOutcome({ ok: false, error: '退出码 1' }, 'old')).toMatchObject({
      apply: false,
      notice: expect.stringContaining('退出码 1'),
    })
  })
})
