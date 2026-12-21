/**
 * TUI 设置页 secret 字段适配（F-24 契约）：只显示已配置/未配置、编辑态蒙版、
 * 留空不修改、非空提交、Delete 显式清除提交空串。
 *
 * @module dsc-tui/app/settings-secret.spec
 */
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { createElement } from 'react'
import { render } from 'ink'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { DscRuntime, RuntimeSnapshot } from '@pneuma/runtime/contract.js'
import type { CommandContext } from '@pneuma/runtime/services/types.js'
import { tempHome } from '../../../../tests/harness.js'

const home = tempHome('dsc-settings-secret-')
const originalDscHome = process.env.DSC_HOME
process.env.DSC_HOME = join(home.home, '.dsc')

const SECTIONS = [
  {
    id: 'voice',
    title: '语音输入',
    subtitle: '密钥测试',
    order: 0,
    builtin: true,
    custom: false,
    fields: [{ type: 'secret', key: 'apiKey', label: '接口密钥', placeholder: '输入密钥' }],
  },
]

let values: Record<string, Record<string, unknown>> = {
  voice: { apiKeyConfigured: true },
}
const saveCalls: Array<[string, string, unknown]> = []

const snapshot = {
  entries: [],
  sessions: [],
  sessionsLoading: false,
  sessionStates: {},
  status: { turnState: 'idle', model: 'test-model', effort: 'medium', usage: null, contextWindow: 1_000_000, sessionId: '/w/s.jsonl', cwd: '/w' },
  surfaces: {
    pendingApproval: null,
    pendingQuestion: null,
    pendingPlan: null,
    goal: null,
    todos: { total: 0, done: 0, active: null },
    mode: { options: [{ id: 'build', label: '执行' }], current: 'build' },
    policy: { options: [{ id: 'default', label: '标准' }], current: 'default' },
  },
} as unknown as RuntimeSnapshot

const runtime: Record<string, unknown> = {
  subscribe: () => () => {},
  getSnapshot: () => snapshot,
  listModels: () => [],
  dock: () => Promise.resolve({ entries: [] }),
  submit() {},
  openSession() {},
  refreshSessions: () => Promise.resolve(),
  listArchivedSessions: () => Promise.resolve({ items: [] }),
  renameSession: () => Promise.resolve({ ok: true }),
  archiveSessions: () => Promise.resolve({ ok: true }),
  restoreSessions: () => Promise.resolve({ ok: true }),
  purgeSessions: () => Promise.resolve({ ok: true }),
  listUserMessages: () => Promise.resolve([]),
  forkSession: () => Promise.resolve({ ok: true, path: '/w/fork.jsonl' }),
  listTeammates: () => [],
  peekTranscript: () => Promise.resolve([]),
  setModel() {},
  interrupt() {},
  exit() {},
  answerApproval() {},
  answerQuestion() {},
  answerPlan() {},
  getSettingsSections: () => SECTIONS,
  getSectionValues: (id: string) => Promise.resolve(values[id] ?? {}),
  setSettingValue(id: string, key: string, value: unknown) {
    saveCalls.push([id, key, value])
    if (key === 'apiKey') {
      values = { ...values, [id]: { ...values[id], apiKeyConfigured: value !== '' } }
    } else {
      values = { ...values, [id]: { ...values[id], [key]: value } }
    }
    return Promise.resolve({ ok: true, notice: '已保存测试' })
  },
  runSettingAction: () => Promise.resolve({ ok: true, notice: 'ok' }),
  getUiPrefs: () => ({}),
}

const dispatchCommand = (input: string, _runtime: DscRuntime, ui: CommandContext): boolean => {
  if (input === '/settings') {
    ui.openSettings?.()
    return true
  }
  return false
}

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
stdout.rows = 40
stdout.isTTY = false
let output = ''
stdout.on('data', (chunk: Buffer) => {
  output += String(chunk)
})

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
let instance: ReturnType<typeof render> | null = null

async function press(keys: string): Promise<string> {
  output = ''
  stdin.write(keys)
  await sleep(160)
  const idx = output.lastIndexOf('\x1b[2K')
  const tail = idx >= 0 ? output.slice(idx) : output
  return tail.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')
}

beforeAll(async () => {
  const { App } = await import('./App.js')
  instance = render(
    createElement(App as React.ComponentType<Record<string, unknown>>, { runtime, dispatchCommand }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  await sleep(140)
})

afterAll(() => {
  instance?.unmount()
  stdin.end()
  if (originalDscHome === undefined) delete process.env.DSC_HOME
  else process.env.DSC_HOME = originalDscHome
  home.restore()
})

describe('TUI secret 字段', () => {
  test('显示已配置蒙版、编辑蒙版、非空提交、留空不修改、Delete 清除', async () => {
    await press('/settings')
    await press('\r')
    let frame = await press('\r') // 进「语音输入」分区

    expect(frame).toContain('接口密钥')
    expect(frame).toContain('已设置（••••）')
    expect(frame).not.toContain('sk-')

    // Enter 进编辑：草稿从空开始（不显示旧值）。
    frame = await press('\r')
    expect(frame).toContain('输入密钥')
    // 空草稿 Enter 不修改：不调用保存，提示保持原配置。
    frame = await press('\r')
    expect(saveCalls).toEqual([])
    expect(frame).toContain('保持原配置')

    // 再次 Enter 进编辑，非空输入：帧里只有圆点，不显示明文；提交写入新值。
    await press('\r')
    frame = await press('new-secret')
    expect(frame).toContain('••••••••••')
    expect(frame).not.toContain('new-secret')
    frame = await press('\r')
    expect(saveCalls).toEqual([['voice', 'apiKey', 'new-secret']])
    expect(frame).toContain('已设置（••••）')

    // Delete 显式清除：提交空串。
    frame = await press('\x1b[3~')
    expect(saveCalls.at(-1)).toEqual(['voice', 'apiKey', ''])
    expect(frame).toContain('（未设置）')
  })
})
