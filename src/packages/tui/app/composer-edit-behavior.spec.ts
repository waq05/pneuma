/**
 * Composer 交互回归（F-49 / E-07 / E-08 / E-09）：
 * - 选区存在时方向 / Home / End 清选区，下一次输入/退格不误改旧选区；
 * - 键盘选区（Shift+方向 / Shift+Home / Ctrl+Shift+方向）用 expandSelection；
 * - 撤销组：光标移动打断合并、退格与 kill 分步撤销；
 * - draftKey 切换重置撤销栈 / kill buffer / Vim 状态；preset 替换清选区。
 *
 * @module dsc/packages/tui/app/composer-edit-behavior.spec
 */
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { createElement } from 'react'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { tempHome } from '../../../../tests/harness.js'
import type { ComposerProps } from './Composer.js'

const home = tempHome('dsc-composer-edit-')
const originalDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const ANSI = /\x1b\[[0-9;?<]*[A-Za-z]/g
const LEFT = '\x1b[D'
const RIGHT = '\x1b[C'
const HOME = '\x1b[H'
const END = '\x1b[F'
const SHIFT_LEFT = '\x1b[1;2D'
const SHIFT_RIGHT = '\x1b[1;2C'
const SHIFT_HOME = '\x1b[1;2H'
const CTRL_SHIFT_LEFT = '\x1b[1;6D'

let Composer: typeof import('./Composer.js').Composer
let ink: typeof import('ink')

beforeAll(async () => {
  ink = await import('ink')
  const mod = await import('./Composer.js')
  Composer = mod.Composer
})

afterAll(() => {
  if (originalDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = originalDscHome
  home.restore()
})

interface Harness {
  press: (keys: string) => Promise<void>
  frame: () => string
  rerender: (patch: Partial<ComposerProps>) => Promise<void>
  lastSelection: () => string
  selections: string[]
  unmount: () => void
}

async function settle(floor = 70): Promise<void> {
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() < startedAt + 2_000) {
    await sleep(15)
    if (previous === -1) {
      previous = outputRef.length
      continue
    }
    if (outputRef.length === previous) stable += 1
    else {
      stable = 0
      previous = outputRef.length
    }
    if (Date.now() - startedAt >= floor && stable >= 2) return
  }
}

let outputRef = ''

async function mountComposer(props: Partial<ComposerProps> = {}): Promise<Harness> {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = 80
  stdout.rows = 24
  stdout.isTTY = false
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += String(chunk)
    outputRef = output
  })
  const selections: string[] = []
  let current: ComposerProps = {
    disabled: false,
    width: 60,
    models: [],
    onSubmit: () => {},
    onSelectionChange: (text) => {
      selections.push(text)
    },
    ...props,
  }
  const instance = ink.render(createElement(Composer, current), {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  outputRef = output
  await settle(120)
  return {
    press: async (keys) => {
      output = ''
      outputRef = ''
      stdin.write(keys)
      await settle(70)
      outputRef = output
    },
    frame: () => output.replace(ANSI, ''),
    rerender: async (patch) => {
      output = ''
      outputRef = ''
      current = { ...current, ...patch }
      instance.rerender(createElement(Composer, current))
      await settle(110)
      outputRef = output
    },
    lastSelection: () => selections[selections.length - 1] ?? '',
    selections,
    unmount: () => {
      instance.unmount()
      stdin.end()
    },
  }
}

describe('F-49 选区 + 方向 / Home / End 清选区', () => {
  test('Shift+Left 选出选区 → End 清选区 → 输入 ! 追加在行尾而不是替换旧选区', async () => {
    const h = await mountComposer()
    try {
      await h.press('alpha beta')
      await h.press(SHIFT_LEFT.repeat(5))
      expect(h.lastSelection()).toBe(' beta')
      await h.press(END)
      expect(h.lastSelection()).toBe('')
      await h.press('!')
      expect(h.frame()).toContain('alpha beta!')
      expect(h.frame()).not.toContain('alpha !')
    } finally {
      h.unmount()
    }
  })

  test('方向键移动先把 caret 折叠到选区端点再清选区', async () => {
    const h = await mountComposer()
    try {
      await h.press('alpha beta')
      await h.press(SHIFT_LEFT.repeat(4))
      expect(h.lastSelection()).toBe('beta')
      await h.press(LEFT)
      expect(h.lastSelection()).toBe('')
      await h.press('X')
      expect(h.frame()).toContain('alpha Xbeta')
    } finally {
      h.unmount()
    }
  })

  test('清除选区后退格只删当前字符，不删旧选区', async () => {
    const h = await mountComposer()
    try {
      await h.press('alpha beta')
      await h.press(SHIFT_LEFT.repeat(5))
      expect(h.lastSelection()).toBe(' beta')
      await h.press(END)
      await h.press('\b')
      expect(h.frame()).toContain('alpha bet')
    } finally {
      h.unmount()
    }
  })
})

describe('E-09 键盘选区', () => {
  test('Shift+Left / Shift+Right / Shift+Home / Ctrl+Shift+Left 扩选与回缩', async () => {
    const h = await mountComposer()
    try {
      await h.press('hello world')
      await h.press(SHIFT_LEFT.repeat(5))
      expect(h.lastSelection()).toBe('world')
      await h.press(CTRL_SHIFT_LEFT)
      expect(h.lastSelection()).toBe('hello world')
      await h.press(SHIFT_RIGHT)
      expect(h.lastSelection()).toBe('ello world')
    } finally {
      h.unmount()
    }
  })

  test('Shift+Home 选到行首', async () => {
    const h = await mountComposer()
    try {
      await h.press('hello world')
      await h.press(SHIFT_HOME)
      expect(h.lastSelection()).toBe('hello world')
    } finally {
      h.unmount()
    }
  })
})

describe('E-07 撤销组：光标移动 / 退格 / kill', () => {
  test('输入 abc → Home → X，Ctrl+Z 回到 abc 而不是空串', async () => {
    const h = await mountComposer()
    try {
      await h.press('abc')
      await h.press(HOME)
      await h.press('X')
      expect(h.frame()).toContain('Xabc')
      await h.press('\x1a')
      expect(h.frame()).toContain('abc')
      expect(h.frame()).not.toContain('Xabc')
      await h.press('\x1a')
      expect(h.frame()).not.toContain('abc')
    } finally {
      h.unmount()
    }
  })

  test('退格后 Ctrl+K 分步撤销（不并成一步）', async () => {
    const h = await mountComposer()
    try {
      await h.press('abcde')
      await h.press(LEFT)
      await h.press('\b')
      await h.press('\x0b')
      expect(h.frame()).toContain('abc')
      await h.press('\x1a')
      expect(h.frame()).toContain('abce')
      await h.press('\x1a')
      expect(h.frame()).toContain('abcde')
    } finally {
      h.unmount()
    }
  })
})

describe('E-08 draftKey / preset', () => {
  test('draftKey 切换重置撤销栈与 kill buffer', async () => {
    const h = await mountComposer({ draftKey: 'session-a' })
    try {
      await h.press('abc')
      await h.press('\x15') // Ctrl+U kill `abc`
      expect(h.frame()).not.toContain('abc')
      await h.rerender({ draftKey: 'session-b' })
      await h.press('\x19') // Ctrl+Y：旧 kill buffer 不应残留
      expect(h.frame()).not.toContain('abc')
      await h.press('\x1a') // Ctrl+Z：旧撤销栈不应残留
      expect(h.frame()).not.toContain('abc')
    } finally {
      h.unmount()
    }
  })

  test('draftKey 切换重置 Vim 状态（normal → insert）', async () => {
    const { saveDraft } = await import('./draft-store.js')
    saveDraft('session-b', 'yz')
    const h = await mountComposer({ draftKey: 'session-a', vimMode: true })
    try {
      await h.press('abc')
      await h.press('\x1b') // insert → normal
      await h.rerender({ draftKey: 'session-b' })
      expect(h.frame()).toContain('yz')
      await h.press('x')
      // 若 Vim 状态没重置，normal 下 x 会删掉 y（只剩 z）；重置为 insert 应追加 x。
      expect(h.frame()).toContain('yzx')
    } finally {
      h.unmount()
    }
  })

  test('preset 替换草稿清掉旧选区，下一键按新草稿末尾插入', async () => {
    const h = await mountComposer()
    try {
      await h.press('abc')
      await h.press(SHIFT_LEFT.repeat(2))
      expect(h.lastSelection()).toBe('bc')
      await h.rerender({ preset: { text: 'xyz', token: 1 } })
      expect(h.lastSelection()).toBe('')
      expect(h.frame()).toContain('xyz')
      await h.press('Q')
      expect(h.frame()).toContain('xyzQ')
    } finally {
      h.unmount()
    }
  })
})

describe('Ink 原始序列下的 Backspace / Delete 区分', () => {
  test('DEL（0x7f）在行尾删除前一个字（不是 deleteForward 空操作）', async () => {
    const h = await mountComposer()
    try {
      await h.press('abc')
      await h.press('\x7f')
      expect(h.frame()).toContain('ab')
      expect(h.frame()).not.toContain('abc')
    } finally {
      h.unmount()
    }
  })

  test('DEL（0x7f）在光标位于中间时仍删左边', async () => {
    const h = await mountComposer()
    try {
      await h.press('xyz')
      await h.press(LEFT) // xy|z
      await h.press('\x7f')
      expect(h.frame()).toContain('xz')
      expect(h.frame()).not.toContain('xyz')
    } finally {
      h.unmount()
    }
  })

  test('ESC[3~ 只删光标右边；在行尾是无操作', async () => {
    const h = await mountComposer()
    try {
      await h.press('xyz')
      await h.press(END)
      await h.press('\x1b[3~') // 行尾：不能误删左边的 z
      await h.press('w')
      expect(h.frame()).toContain('xyzw')
      await h.press(LEFT)
      await h.press('\x1b[3~') // 现在光标在 w 前：删右边 w
      expect(h.frame()).toContain('xyz')
      expect(h.frame()).not.toContain('xyzw')
    } finally {
      h.unmount()
    }
  })

  test('Kitty 协议 ESC[127u 也按退格删左边', async () => {
    const h = await mountComposer()
    try {
      await h.press('abc')
      await h.press('\x1b[127u')
      expect(h.frame()).toContain('ab')
      expect(h.frame()).not.toContain('abc')
    } finally {
      h.unmount()
    }
  })
})
