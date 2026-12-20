/**
 * Composer 草稿隔离回归：切会话清掉上一个会话残留、旧文本不写进新会话 key；
 * 卸载/切会话时把最新输入同步落盘（不等 120ms 防抖）。
 *
 * @module dsc/packages/tui/app/composer-draft.spec
 */
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { createElement } from 'react'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { tempHome } from '../../../../tests/harness.js'

const home = tempHome('dsc-composer-draft-')
const originalDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
let output = ''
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
stdout.columns = 100
stdout.rows = 24
stdout.isTTY = false
stdout.on('data', (chunk: Buffer) => {
  output += String(chunk)
})

async function settle(floor = 120): Promise<void> {
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() < startedAt + 1_500) {
    await sleep(20)
    if (output.length === previous) stable += 1
    else {
      stable = 0
      previous = output.length
    }
    if (Date.now() - startedAt >= floor && stable >= 2) return
  }
}

async function press(keys: string): Promise<void> {
  output = ''
  stdin.write(keys)
  await settle()
}

const frame = (): string => output.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')

describe('Composer 会话草稿', () => {
  let instance: ReturnType<typeof import('ink').render> | null = null
  let Composer: typeof import('./Composer.js').Composer
  const renderWithKey = (draftKey: string): void => {
    output = ''
    instance?.rerender(
      createElement(Composer, {
        disabled: false,
        width: 100,
        models: [],
        draftKey,
        onSubmit: () => {},
      }),
    )
  }

  beforeAll(async () => {
    const ink = await import('ink')
    const mod = await import('./Composer.js')
    Composer = mod.Composer
    instance = ink.render(
      createElement(Composer, {
        disabled: false,
        width: 100,
        models: [],
        draftKey: 'session-a',
        onSubmit: () => {},
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )
    await settle(180)
  })

  afterAll(() => {
    instance?.unmount()
    stdin.end()
    if (originalDscHome === undefined) delete process.env.DSC_HOME
    else process.env.DSC_HOME = originalDscHome
    home.restore()
  })

  test('切到无草稿会话清空旧文本，旧文本不串写进新 key；卸载及时落盘', async () => {
    const { readDraft } = await import('./draft-store.js')
    await press('alpha draft')
    // 等防抖写盘把 session-a 的草稿存下来
    await sleep(220)
    expect(readDraft('session-a')).toBe('alpha draft')

    renderWithKey('session-b')
    await settle(180)
    expect(frame()).not.toContain('alpha draft')
    // 防抖窗口过后 session-b 仍不应被旧会话文本污染
    await sleep(220)
    expect(readDraft('session-b')).toBe('')
    expect(readDraft('session-a')).toBe('alpha draft')

    // 在 session-b 输入后立刻卸载（不等 120ms 防抖）：最新输入也要落盘
    await press('beta')
    instance?.unmount()
    instance = null
    expect(readDraft('session-b')).toBe('beta')
  })
})
