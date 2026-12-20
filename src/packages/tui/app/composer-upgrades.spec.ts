/**
 * Composer 升级的集成回归：撤销/重做 + kill/yank、Ctrl+R 历史搜索、粘贴草稿。
 * 假 stdin/stdout，隔离 DSC_HOME（history-store / draft-store 都落临时目录）。
 *
 * @module dsc/packages/tui/app/composer-upgrades.spec
 */
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { createElement } from 'react'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { tempHome } from '../../../../tests/harness.js'

const home = tempHome('dsc-composer-up')
const originalDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

const submitted: string[] = []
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
stdout.columns = 110
stdout.rows = 30
stdout.isTTY = false
let output = ''
stdout.on('data', (chunk: Buffer) => {
  output += String(chunk)
})
let instance: ReturnType<typeof import('ink').render> | null = null

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function settle(floor = 180): Promise<void> {
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() < startedAt + 2_000) {
    await sleep(25)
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

beforeAll(async () => {
  const ink = await import('ink')
  const { Composer } = await import('./Composer.js')
  instance = ink.render(
    createElement(Composer, {
      disabled: false,
      width: 110,
      models: [],
      onSubmit: (text: string) => submitted.push(text),
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  await settle(200)
})

afterAll(() => {
  instance?.unmount()
  stdin.end()
  if (originalDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = originalDscHome
  home.restore()
})

describe('Composer 升级', () => {
  test('输入 → Ctrl+U kill → Ctrl+Y yank → Ctrl+Z undo', async () => {
    await press('abc')
    await press('\x15')
    expect(frame()).not.toContain('abc')
    await press('\x19')
    expect(frame()).toContain('abc')
    await press('\x1a')
    expect(frame()).not.toContain('abc')
  })

  test('提交两次后 Ctrl+R 反向搜索并 Enter 回填', async () => {
    await press('\x15')
    await press('first message')
    await press('\r')
    await press('second message')
    await press('\r')
    expect(submitted).toEqual(['first message', 'second message'])
    await press('\x12')
    await press('fir')
    expect(frame()).toContain('1 匹配')
    await press('\r')
    expect(frame()).toContain('first message')
  })
})
