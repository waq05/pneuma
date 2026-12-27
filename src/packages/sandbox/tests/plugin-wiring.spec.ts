/**
 * sandbox 插件装配面（`src/packages/sandbox/index.ts`）：守卫、设置分区、命令、对外服务。
 *
 * 用假 ctx（只实现插件真用到的那几项）跑一次 `apply`，再逐项调用服务与守卫。
 * 归 unit 而不是 integration：不起内核、不装配插件，只验「这个插件把自己的面挂对了没」。
 *
 * DSC_HOME 在任何 import 之前指进临时目录——`policy` / `plugin-registry` 的路径是模块求值时
 * 算定的；不隔离就会读写开发机真实的 `~/.dsc`。
 *
 * @module dsc/packages/sandbox/tests/plugin-wiring.spec
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-sandbox-wiring-'))
process.env['DSC_HOME'] = HOME

/** 动态 import 的插件与类型（beforeAll 里装载）。 */
let sandboxPlugin: typeof import('../index.js').sandboxPlugin
let policyModule: typeof import('../policy.js')

afterAll(() => {
  delete process.env['DSC_HOME']
  rmSync(HOME, { recursive: true, force: true })
})

/** 一个够用的假会话：权限状态可读可写，meta 带 cwd/id。 */
function fakeSession(cwd: string) {
  const state: Record<string, unknown> = {}
  return {
    meta: { cwd, id: 's1' },
    filePath: join(HOME, 'sessions', 's1.jsonl'),
    state(id: string) {
      return state[id] as never
    },
    appendState(id: string, payload: unknown) {
      state[id] = payload
    },
    setState(id: string, payload: unknown) {
      state[id] = payload
    },
  }
}

/** 假 ctx：记录插件挂了什么，按需返回 disposer。 */
function fakeCtx(
  session: ReturnType<typeof fakeSession>,
  worldState?: { active?: (id: string) => boolean },
  approvalGrants?: Record<string, unknown>,
) {
  const guards: Array<{ id: string; order: number; decide: (input: unknown) => unknown }> = []
  const commands: Array<{ name: string; run: (args: unknown) => unknown }> = []
  const facts: Array<{ id: string; fn: (s: unknown) => string }> = []
  const wsSections: unknown[] = []
  const notices: string[] = []
  const events: string[] = []
  let section: Record<string, unknown> | null = null
  const provided: Record<string, unknown> = {}
  const ctx = {
    session: { current: () => session },
    get(name: string) {
      if (name === 'agent') {
        return {
          sessionById: (id: string) => (id === 's1' ? session : undefined),
          sessionFor: () => undefined,
        }
      }
      if (name === 'worldState' && worldState !== undefined) {
        return {
          register: (value: unknown) => {
            wsSections.push(value)
            return () => undefined
          },
          isActive: (id: string) => worldState.active?.(id) ?? true,
        }
      }
      if (name === 'approval' && approvalGrants !== undefined) {
        return { grantsFor: () => approvalGrants }
      }
      return undefined
    },
    guards: {
      register(guard: { id: string; order: number; decide: (input: unknown) => unknown }) {
        guards.push(guard)
        return () => undefined
      },
    },
    effect(fn: () => unknown) {
      return fn()
    },
    prompt: {
      registerEnvFacts(id: string, fn: (s: unknown) => string) {
        facts.push({ id, fn })
        return () => undefined
      },
    },
    settings: {
      registerSection(value: Record<string, unknown>) {
        section = value
        return () => undefined
      },
    },
    commands: {
      register(spec: { name: string }, run: (args: unknown) => unknown) {
        commands.push({ name: spec.name, run })
        return () => undefined
      },
    },
    provide(name: string, value: unknown) {
      provided[name] = value
      return () => undefined
    },
    on(event: string) {
      events.push(event)
      return () => undefined
    },
    emit(event: string) {
      events.push(event)
    },
    transcript: {
      system(text: string) {
        notices.push(text)
      },
    },
  }
  return { ctx, guards, commands, facts, wsSections, notices, events, provided, sectionOf: () => section }
}

/** 服务形状（只取测试用到的成员）。 */
interface SandboxServiceLike {
  mode: string
  enforcement: string
  writableRoots: readonly string[]
  networkAccess: boolean
  tmpDir: string
  canWrite(path: string, cwd?: string): { allowed: boolean; reason: string }
  check(target: string | undefined, command: string | undefined): { allowed: boolean; requestable: boolean; rule?: string }
  describe(): string
  grantSession(path: string, roots: readonly string[]): void
  sessionGrants(path: string): readonly string[]
  setMode(next: string): void
  setDefaultMode(next: string): void
}

beforeAll(async () => {
  sandboxPlugin = (await import('../index.js')).sandboxPlugin
  policyModule = await import('../policy.js')
  // 动态 import 要拉整条 sandbox 依赖链；全量并行时 5 秒钩子会抖红（单跑 ~1.2s）。
}, 20_000)

function boot(options: {
  mode?: string
  networkAccess?: boolean
  worldState?: { active?: (id: string) => boolean }
  grants?: Record<string, unknown>
} = {}) {
  const cwd = join(HOME, 'work')
  mkdirSync(cwd, { recursive: true })
  const session = fakeSession(cwd)
  const fake = fakeCtx(session, options.worldState, options.grants)
  ;(sandboxPlugin.apply as (ctx: unknown, passed: unknown) => void)(fake.ctx, {
    mode: options.mode ?? 'workspace-write',
    networkAccess: options.networkAccess ?? false,
  })
  const service = fake.provided['sandbox'] as SandboxServiceLike
  const sandboxGuard = fake.guards.find((guard) => guard.id === 'sandbox')!
  return { ...fake, cwd, session, service, sandboxGuard }
}

describe('装配面', () => {
  test('两个守卫、一个设置分区、两条命令、一个服务、一条 prompt 事实', () => {
    const booted = boot()
    expect(booted.guards.map((guard) => [guard.id, guard.order])).toEqual([
      ['sandbox', 8],
      ['file-review', 25],
    ])
    expect(booted.sectionOf()).toMatchObject({ id: 'sandbox' })
    expect(booted.commands.map((command) => command.name).sort()).toEqual(['file-review', 'sandbox'])
    expect(booted.service).toBeDefined()
    expect(booted.facts.map((fact) => fact.id)).toContain('sandbox')
    expect(booted.events).toContain('dsc/session-open')
  })

  test('/sandbox 与 /file-review 都把说明发给 ui.notice', () => {
    const booted = boot()
    const notices: string[] = []
    const ui = { notice: (text: string) => notices.push(text) }
    for (const command of booted.commands) command.run({ ui })
    expect(notices).toHaveLength(2)
    expect(notices.join('\n')).toContain('沙箱')
    expect(notices.join('\n')).toContain('改动前预览')
  })

  test('prompt 环境事实写清档位与强制执行等级', () => {
    const booted = boot()
    const text = booted.facts.find((fact) => fact.id === 'sandbox')!.fn(booted.session)
    expect(text).toContain('workspace-write')
  })

  test('world-state 启用时旧 env-facts 返回空串；会话 opt-out 时仍给沙箱说明', () => {
    let active = true
    const booted = boot({ worldState: { active: () => active } })
    expect(booted.wsSections).toHaveLength(1)
    const fact = booted.facts.find((item) => item.id === 'sandbox')!
    expect(fact.fn(booted.session)).toBe('')
    active = false
    expect(fact.fn(booted.session)).toContain('workspace-write')
  })
})

describe('对外服务', () => {
  test('mode / enforcement / roots / tmpDir / networkAccess', () => {
    const booted = boot({ mode: 'workspace-write', networkAccess: true })
    expect(booted.service.mode).toBe('workspace-write')
    expect(booted.service.enforcement).toBe('partial')
    expect(booted.service.networkAccess).toBe(true)
    expect(booted.service.writableRoots.some((root) => root.includes('work'))).toBe(true)
    expect(booted.service.tmpDir).toContain('sandbox')
    expect(booted.service.describe()).toContain('workspace-write')
  })

  test('canWrite：工作区内允许，区外拒绝并给理由', () => {
    const booted = boot()
    const inside = booted.service.canWrite(join(booted.cwd, 'a.txt'))
    expect(inside.allowed, inside.reason).toBe(true)
    const outside = booted.service.canWrite(join(HOME, 'elsewhere', 'b.txt'))
    expect(outside.allowed).toBe(false)
    expect(outside.reason).not.toBe('')
  })

  test('check：forbidden 命令不可请求放宽；可提问的写越界标 requestable', () => {
    const booted = boot()
    const forbidden = booted.service.check(undefined, 'schtasks /query')
    expect(forbidden.allowed).toBe(false)
    expect(forbidden.rule).toBe('schtasks')
    expect(forbidden.requestable).toBe(false)

    const writeOutside = booted.service.check(join(HOME, 'elsewhere', 'b.txt'), undefined)
    expect(writeOutside.allowed).toBe(false)
    expect(writeOutside.requestable).toBe(true)
  })

  test('grantSession 只影响该会话路径，可重复并去重', () => {
    const booted = boot()
    const granted = join(HOME, 'granted')
    booted.service.grantSession(booted.session.filePath, [granted, granted])
    expect(booted.service.sessionGrants(booted.session.filePath)).toEqual([granted])
    // 别的会话路径不受影响。
    expect(booted.service.sessionGrants('/other/session.jsonl')).toEqual([])
  })

  test('setMode 非法值当场抛错；合法值写会话状态并 emit', () => {
    const booted = boot()
    expect(() => booted.service.setMode('root')).toThrow(/必须/)
    booted.service.setMode('danger-full-access')
    expect(booted.service.mode).toBe('danger-full-access')
    expect(booted.events).toContain('dsc/changed')
    expect(() => booted.service.setDefaultMode('root')).toThrow(/必须/)
  })

  test('P3 request_permissions 增量授权接入沙箱：网络打开 + 额外可写根', () => {
    const granted = join(HOME, 'granted-out')
    const booted = boot({
      grants: {
        network: { enabled: true },
        fileSystem: {
          entries: [{ path: { kind: 'path', path: granted }, access: 'write' }],
        },
      },
    })
    expect(booted.service.networkAccess).toBe(true)
    expect(booted.service.canWrite(join(granted, 'a.txt')).allowed).toBe(true)
    // 再换一个没有授权的实例：同一路径仍在可写根之外。
    const plain = boot()
    expect(plain.service.networkAccess).toBe(false)
    expect(plain.service.canWrite(join(HOME, 'never-granted', 'b.txt')).allowed).toBe(false)
  })

  test('P6 提供 networkProxy 服务：惰性启动返回本地代理 URL 与 CA，可关闭', async () => {
    const booted = boot()
    const proxyService = booted.provided['networkProxy'] as {
      ensure: () => Promise<{ url: string; caCertPem: string; env: Record<string, string> }>
      close: () => void
    }
    expect(proxyService).toBeDefined()
    const handle = await proxyService.ensure()
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(handle.caCertPem).toContain('BEGIN CERTIFICATE')
    expect(handle.env.HTTPS_PROXY).toBe(handle.url)
    expect(handle.env.NODE_EXTRA_CA_CERTS).toContain('ca-cert.pem')
    proxyService.close()
  })
})

describe('守卫判定', () => {
  function input(overrides: Record<string, unknown> = {}) {
    return {
      toolName: 'write',
      risk: 'write',
      cwd: join(HOME, 'work'),
      args: { path: join(HOME, 'work', 'a.txt'), content: 'x' },
      target: join(HOME, 'work', 'a.txt'),
      signal: new AbortController().signal,
      sessionId: 's1',
      sessionPath: join(HOME, 'sessions', 's1.jsonl'),
      ...overrides,
    }
  }

  test('读类工具与 danger-full-access 档直接 defer', () => {
    const booted = boot()
    expect(booted.sandboxGuard.decide(input({ risk: 'read' }))).toEqual({ action: 'defer' })

    const full = boot({ mode: 'danger-full-access' })
    expect(full.sandboxGuard.decide(input())).toEqual({ action: 'defer' })
  })

  test('工作区内写 defer；区外写 deny 并带档位、可写根与下一步', () => {
    const booted = boot()
    expect(booted.sandboxGuard.decide(input())).toEqual({ action: 'defer' })

    const denied = booted.sandboxGuard.decide(
      input({ args: { path: join(HOME, 'elsewhere', 'b.txt'), content: 'x' }, target: join(HOME, 'elsewhere', 'b.txt') }),
    ) as { action: string; reason: string }
    expect(denied.action).toBe('deny')
    expect(denied.reason).toContain('沙箱拒绝这次 write')
    expect(denied.reason).toContain('workspace-write')
    expect(denied.reason).toContain('命中规则')
  })

  test('forbidden 命令 deny；半截升权请求 deny', () => {
    const booted = boot()
    const command = booted.sandboxGuard.decide(
      input({ toolName: 'bash', risk: 'exec', command: 'schtasks /query', args: { command: 'schtasks /query' }, target: undefined }),
    ) as { action: string; reason: string }
    expect(command.action).toBe('deny')
    expect(command.reason).toContain('schtasks')

    const malformed = booted.sandboxGuard.decide(
      input({ args: { path: join(HOME, 'work', 'a.txt'), content: 'x', sandbox_permissions: 'workspace-write' } }),
    ) as { action: string; reason: string }
    expect(malformed.action).toBe('deny')
    expect(malformed.reason).toContain('两个升权参数')
  })

  test('归属会话解析不到：deny（回落当前会话等于按别人的档位放行）', () => {
    const booted = boot()
    const verdict = booted.sandboxGuard.decide(input({ sessionId: 'gone', sessionPath: '' })) as {
      action: string
      reason: string
    }
    expect(verdict.action).toBe('deny')
    expect(verdict.reason).toContain('会话已经结束')
  })

  test('多目标写（ops_move 源+目标）：源越界或目标越界都 deny，两侧都在区内才 defer', () => {
    const booted = boot()
    const inside = join(HOME, 'work', 'a.txt')
    const insideDest = join(HOME, 'work', 'c.txt')
    const outside = join(HOME, 'elsewhere', 'b.txt')
    expect(
      booted.sandboxGuard.decide(
        input({
          toolName: 'ops_move',
          args: { path: inside, to: insideDest },
          target: insideDest,
          targets: [inside, insideDest],
        }),
      ),
    ).toEqual({ action: 'defer' })
    const denied = booted.sandboxGuard.decide(
      input({
        toolName: 'ops_move',
        args: { path: outside, to: inside },
        target: inside,
        targets: [outside, inside],
      }),
    ) as { action: string; reason: string }
    // 源在工作区外、目标在工作区内：只按目标判会漏掉源侧的越界写/删。
    expect(denied.action).toBe('deny')
    expect(denied.reason).toContain('沙箱拒绝这次 ops_move')
  })
})

describe('policy 暴露的一致性', () => {
  test('服务用的档位与 SANDBOX_MODES 表一致', () => {
    const booted = boot()
    expect(policyModule.SANDBOX_MODES).toContain(booted.service.mode)
  })
})

describe('security.json 信任档与自定义档案接线', () => {
  test('untrusted 对已有会话/切档强制只读', () => {
    const file = join(HOME, 'security.json')
    writeFileSync(file, JSON.stringify({ trustLevel: 'untrusted' }), 'utf8')
    try {
      const booted = boot()
      booted.session.appendState('permissions', {
        sandbox: 'danger-full-access',
        policy: 'auto-edit',
        reviewer: 'user',
      } as never)
      expect(booted.service.mode).toBe('read-only')
      expect(() => booted.service.setMode('workspace-write')).toThrow(/untrusted/)
    } finally {
      writeFileSync(file, '{}', 'utf8')
      rmSync(file, { force: true })
    }
  })

  test('自定义 defaultPermissions 的可写条目进入实际策略', () => {
    const customRoot = join(HOME, 'custom-root')
    mkdirSync(customRoot, { recursive: true })
    const file = join(HOME, 'security.json')
    writeFileSync(
      file,
      JSON.stringify({
        defaultPermissions: 'team',
        profiles: {
          team: {
            enforcement: 'managed',
            fileSystem: { entries: [{ path: { kind: 'path', path: customRoot }, access: 'write' }] },
          },
        },
      }),
      'utf8',
    )
    try {
      const booted = boot()
      expect(booted.service.canWrite(join(customRoot, 'a.txt')).allowed).toBe(true)
    } finally {
      rmSync(file, { force: true })
    }
  })
})
