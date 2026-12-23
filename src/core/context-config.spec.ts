/**
 * 上下文门控 / 思考重放配置读取（`config.yaml` 的 `context:` 与 `llm.reasoningReplay`）。
 *
 * 环境隔离：`DSC_HOME` 必须在模块加载前指向临时目录，因此先换环境再动态 import。
 *
 * @module dsc/core/context-config.spec
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest'

const previousEnv = {
  DSC_HOME: process.env.DSC_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
}
const home = mkdtempSync(join(tmpdir(), 'dsc-context-config-'))
const dscHome = join(home, '.dsc')
mkdirSync(dscHome, { recursive: true })
process.env.DSC_HOME = dscHome
process.env.HOME = home
process.env.USERPROFILE = home
const configPath = join(dscHome, 'config.yaml')
let stamp = 1_700_000_000

function writeConfig(body: string): void {
  writeFileSync(configPath, body, 'utf8')
  stamp += 1
  utimesSync(configPath, stamp, stamp)
}

const ORIGINAL = {
  gate: process.env.DSC_CONTEXT_GATE,
  replay: process.env.DSC_REASONING_REPLAY,
}
afterEach(() => {
  if (ORIGINAL.gate === undefined) delete process.env.DSC_CONTEXT_GATE
  else process.env.DSC_CONTEXT_GATE = ORIGINAL.gate
  if (ORIGINAL.replay === undefined) delete process.env.DSC_REASONING_REPLAY
  else process.env.DSC_REASONING_REPLAY = ORIGINAL.replay
})
afterAll(() => {
  for (const key of ['DSC_CONTEXT_GATE', 'DSC_REASONING_REPLAY'] as const) {
    if (ORIGINAL[key === 'DSC_CONTEXT_GATE' ? 'gate' : 'replay'] === undefined) delete process.env[key]
    else process.env[key] = ORIGINAL[key === 'DSC_CONTEXT_GATE' ? 'gate' : 'replay']
  }
  for (const key of ['DSC_HOME', 'HOME', 'USERPROFILE'] as const) {
    const value = previousEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true })
})

let config: typeof import('./config.js')
/** 默认值也在换完 DSC_HOME 之后再取：`reasoning-replay` 静态链会先加载 config/path-policy。 */
let DEFAULT_CONTEXT_TUNING: (typeof import('./context-meter.js'))['DEFAULT_CONTEXT_TUNING']
let DEFAULT_REASONING_REPLAY: (typeof import('./reasoning-replay.js'))['DEFAULT_REASONING_REPLAY']
beforeAll(async () => {
  ;({ DEFAULT_CONTEXT_TUNING } = await import('./context-meter.js'))
  ;({ DEFAULT_REASONING_REPLAY } = await import('./reasoning-replay.js'))
  config = await import('./config.js')
})

test('缺 config.yaml：门控与思考重放都用推荐默认值', () => {
  writeConfig('default:\n  provider: p\n  model: m\nproviders: {}\n')
  expect(config.readContextTuning()).toEqual(DEFAULT_CONTEXT_TUNING)
  expect(config.readReasoningReplay()).toBe(DEFAULT_REASONING_REPLAY)
})

test('context 段读得出，越界值夹回区间', () => {
  writeConfig(
    'context:\n  pressureRatio: 0.3\n  idleMinutes: 15\n  pressureAdvanceChars: 65536\nproviders: {}\n',
  )
  expect(config.readContextTuning()).toEqual({
    enabled: true,
    pressureRatio: 0.3,
    idleMinutes: 15,
    pressureAdvanceChars: 65_536,
  })
  writeConfig(
    'context:\n  pressureRatio: 9\n  idleMinutes: -3\n  pressureAdvanceChars: 99999999\nproviders: {}\n',
  )
  expect(config.readContextTuning()).toEqual({
    enabled: true,
    pressureRatio: 0.95,
    idleMinutes: 0,
    pressureAdvanceChars: 1_000_000,
  })
})

test('DSC_CONTEXT_GATE=0 临时关闭门控（优先于配置）', () => {
  writeConfig('context:\n  enabled: true\nproviders: {}\n')
  process.env.DSC_CONTEXT_GATE = '0'
  expect(config.readContextTuning().enabled).toBe(false)
})

test('llm.reasoningReplay 读得出，写坏回落缺省；环境变量优先于配置', () => {
  writeConfig('llm:\n  reasoningReplay: none\nproviders: {}\n')
  expect(config.readLlmTuning().reasoningReplay).toBe('none')
  expect(config.readReasoningReplay()).toBe('none')

  writeConfig('llm:\n  reasoningReplay: nonsense\nproviders: {}\n')
  expect(config.readLlmTuning().reasoningReplay).toBeUndefined()
  expect(config.readReasoningReplay()).toBe('last-turn')

  process.env.DSC_REASONING_REPLAY = 'all'
  expect(config.readReasoningReplay()).toBe('all')
})
