/**
 * TUI 首启模型引导：判据（无端点 / 缺 Key / 可用）与首页渲染。
 *
 * 与桌面 `ui-transcript` 首屏同口径：没有端点 → `no-provider`；有端点但没有任何
 * 「有 Key 且有模型」的可用项 → `no-key`；至少一个可用项 → null（不显示）。
 *
 * @module dsc-tui/app/model-setup.spec
 */
import { PassThrough } from 'node:stream'
import { createElement } from 'react'
import { describe, expect, test } from 'vitest'
import type { ModelConfigView, ProviderView, RuntimeSurfaces } from '@pneuma/runtime/contract.js'
import { modelSetupHint, modelSetupOf } from './model-setup.js'

const { render } = await import('ink')
const { Home } = await import('./Home.js')

const provider = (overrides: Partial<ProviderView> = {}): ProviderView => ({
  name: 'p',
  displayName: 'P',
  baseUrl: 'http://127.0.0.1:9',
  keyRef: 'P_KEY',
  keyConfigured: true,
  models: [
    {
      id: 'm',
      name: 'm',
      contextWindow: 1000,
      maxTokens: 100,
      thinkingLevels: [],
      thinkingParam: 'none',
      effortMap: {},
      modalities: ['text'],
    },
  ],
  ...overrides,
})

const configOf = (providers: ProviderView[]): ModelConfigView => ({
  providers,
  defaultProvider: providers[0]?.name ?? '',
  defaultModel: providers[0]?.models[0]?.id ?? '',
  temperature: null,
  configFile: '/tmp/config.yaml',
  credentialsFile: '/tmp/credentials.yaml',
})

const SURFACES = {
  pendingApproval: null,
  pendingQuestion: null,
  pendingPlan: null,
  goal: null,
  todos: { total: 0, done: 0, active: null },
  mode: { options: [{ id: 'build', label: '执行' }], current: 'build' },
  policy: { options: [{ id: 'default', label: '标准' }], current: 'default' },
} as unknown as RuntimeSurfaces

async function renderHome(setup: 'no-provider' | 'no-key' | 'no-model' | null): Promise<string> {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = 100
  stdout.rows = 30
  stdout.isTTY = false
  let raw = ''
  stdout.on('data', (chunk: Buffer) => {
    raw += String(chunk)
  })
  const instance = render(
    createElement(Home, {
      model: setup === null ? 'test-model' : '',
      effort: 'default',
      surfaces: SURFACES,
      cwd: '/w',
      setup,
      children: () => null,
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  )
  const startedAt = Date.now()
  let previous = -1
  let stable = 0
  while (Date.now() - startedAt < 2_000) {
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
    if (raw.length === previous) stable += 1
    else {
      stable = 0
      previous = raw.length
    }
    if (Date.now() - startedAt >= 120 && stable >= 3) break
  }
  instance.unmount()
  return raw.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')
}

describe('modelSetupOf：首启模型配置判据', () => {
  test('旧宿主/读不到配置/异常形状 → null（不打扰）', () => {
    expect(modelSetupOf(null)).toBeNull()
    expect(modelSetupOf(undefined)).toBeNull()
    expect(modelSetupOf({} as unknown as ModelConfigView)).toBeNull()
    expect(modelSetupOf({ providers: 'x' } as unknown as ModelConfigView)).toBeNull()
    expect(modelSetupOf({ providers: [{}] } as unknown as ModelConfigView)).toBeNull()
  })

  test('没有端点 → no-provider', () => {
    expect(modelSetupOf(configOf([]))).toBe('no-provider')
  })

  test('有端点但缺 Key → no-key；有 Key 没模型 → no-model', () => {
    expect(modelSetupOf(configOf([provider({ keyConfigured: false })]))).toBe('no-key')
    expect(modelSetupOf(configOf([provider({ models: [] })]))).toBe('no-model')
  })

  test('任一可用端点（有 Key 且有模型）→ null', () => {
    expect(modelSetupOf(configOf([provider({ keyConfigured: false }), provider({ name: 'q' })]))).toBeNull()
  })

  test('文案给得出下一步（/settings 与 /doctor）', () => {
    for (const kind of ['no-provider', 'no-key', 'no-model'] as const) {
      expect(modelSetupHint(kind)).toContain('/settings')
      expect(modelSetupHint(kind)).toContain('/doctor')
    }
  })
})

describe('首页引导渲染', () => {
  test('无端点时首页出现可行动提示', async () => {
    const frame = await renderHome('no-provider')
    expect(frame).toContain('无模型端点')
    expect(frame).toContain('/settings')
    expect(frame).toContain('/doctor')
  })

  test('缺 Key 时首页提示补密钥', async () => {
    const frame = await renderHome('no-key')
    expect(frame).toContain('模型缺 API Key')
  })

  test('缺模型时首页提示补模型', async () => {
    const frame = await renderHome('no-model')
    expect(frame).toContain('端点还没有可用模型')
  })

  test('已配好时不显示引导', async () => {
    const frame = await renderHome(null)
    expect(frame).not.toContain('/settings')
    expect(frame).not.toContain('无模型端点')
  })
})
