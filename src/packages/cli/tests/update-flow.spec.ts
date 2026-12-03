/**
 * `numa update` 判定逻辑的分支测试（逻辑在 `../update-flow.ts`，IO 由测试注入）。
 *
 * 钉的是「什么时候装、什么时候死也不装、装完还验什么」：
 *   - 已最新 / 本地比 registry 新 / 有新版 + `--check` 都只查不装；
 *   - npx 缓存、开发联接、不在 npm 全局前缀下——三条都不许装（装错地方比没装更糟）；
 *   - 装完要读回版本并等于目标，npm 报成功但版本没前进也算失败；
 *   - 镜像滞后要说明白，别让「已是最新」被读成「全局最新」。
 *
 * 真入口 `update-cli.ts` 只做 IO 装配，不进这里测；它的冒烟在 `cli.spec.ts`。
 *
 * @module @pneuma/cli/tests/update-flow
 */
import { describe, expect, test } from 'vitest'
import { PACKAGE_NAME, parseArgs, runUpdate, type UpdateContext } from '../update-flow.js'

/** 造一份上下文：默认「有新版、安装形态正常、装完版本前进」，各用例只改要动的那几项。 */
function context(overrides: Partial<UpdateContext> = {}): { ctx: UpdateContext; logs: string[]; fails: string[] } {
  const logs: string[] = []
  const fails: string[] = []
  const pkgRoot = 'C:\\Users\\me\\node_global\\node_modules\\@waq666\\pneuma'
  const ctx: UpdateContext = {
    argv: [],
    current: '0.9.3',
    pkgRoot,
    link: { isLink: false, target: null },
    isNpx: false,
    npmPrefix: () => 'C:\\Users\\me\\node_global',
    registry: 'https://registry.npmmirror.com',
    officialRegistry: 'https://registry.npmjs.org',
    platform: 'win32',
    fetchLatest: async () => ({ ok: true, version: '0.9.4' }),
    install: async () => ({ code: 0, timedOut: false, failed: false }),
    installedVersion: () => '0.9.4',
    io: {
      log: (line: string) => {
        logs.push(line)
      },
      fail: (line: string) => {
        fails.push(line)
      },
    },
    ...overrides,
  }
  return { ctx, logs, fails }
}

describe('① parseArgs：只认 --check 与帮助', () => {
  test('默认：检查并安装', () => {
    expect(parseArgs([])).toEqual({ help: false, check: false, problem: null })
  })

  test('--check / -h / --help', () => {
    expect(parseArgs(['--check']).check).toBe(true)
    expect(parseArgs(['-h']).help).toBe(true)
    expect(parseArgs(['--help']).help).toBe(true)
  })

  test('认不出的参数给原因（不静默忽略）', () => {
    expect(parseArgs(['--forc']).problem).toContain('不认识的参数')
  })
})

describe('② 只查不装的分支', () => {
  test('--help 打印用法，退出 0，不查网', async () => {
    let fetched = 0
    const { ctx, logs } = context({
      argv: ['--help'],
      fetchLatest: async () => {
        fetched += 1
        return { ok: true, version: '9.9.9' }
      },
    })
    expect(await runUpdate(ctx)).toBe(0)
    expect(fetched).toBe(0)
    expect(logs.join('\n')).toContain('numa update [--check]')
  })

  test('参数写错：退出 1 且打印用法', async () => {
    const { ctx, fails } = context({ argv: ['--forc'] })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('不认识的参数')
    expect(fails.join('\n')).toContain('用法：numa update')
  })

  test('读不出当前版本：退出 1', async () => {
    const { ctx, fails } = context({ current: null })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('读不出当前版本')
  })

  test('registry 查不到：退出 1，原文给人看', async () => {
    const { ctx, fails } = context({ fetchLatest: async () => ({ ok: false, error: '检查失败：连不上 registry（ECONNREFUSED）' }) })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('连不上 registry')
  })

  test('已是最新：退出 0，不装', async () => {
    let installed = 0
    const { ctx, logs } = context({
      fetchLatest: async () => ({ ok: true, version: '0.9.3' }),
      install: async () => {
        installed += 1
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(0)
    expect(installed).toBe(0)
    expect(logs.join('\n')).toContain('已是最新（0.9.3）')
  })

  test('本地比 registry 新（开发版）：退出 0，说清「无需更新」', async () => {
    const { ctx, logs } = context({ current: '0.9.4', fetchLatest: async () => ({ ok: true, version: '0.9.3' }) })
    expect(await runUpdate(ctx)).toBe(0)
    expect(logs.join('\n')).toContain('还新，无需更新')
  })

  test('--check 有新版：只报版本，不装', async () => {
    let installed = 0
    const { ctx, logs } = context({
      argv: ['--check'],
      install: async () => {
        installed += 1
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(0)
    expect(installed).toBe(0)
    expect(logs.join('\n')).toContain('发现新版 0.9.4（当前 0.9.3）')
  })

  test('镜像滞后：已是最新时也提示官方源已有更新', async () => {
    const { ctx, logs } = context({
      fetchLatest: async (registry: string) => ({ ok: true, version: registry.includes('npmjs') ? '0.9.5' : '0.9.3' }),
    })
    expect(await runUpdate(ctx)).toBe(0)
    expect(logs.join('\n')).toContain('镜像滞后')
    expect(logs.join('\n')).toContain('0.9.5')
  })
})

describe('③ 安装形态三道闸：不对就不装', () => {
  test('npx 临时缓存：退出 1，给常驻装法', async () => {
    let installed = 0
    const { ctx, fails } = context({
      isNpx: true,
      install: async () => {
        installed += 1
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(1)
    expect(installed).toBe(0)
    expect(fails.join('\n')).toContain('npx')
    expect(fails.join('\n')).toContain(`npm install -g ${PACKAGE_NAME}`)
  })

  test('开发联接：退出 1，给出解联接与恢复联接的命令，不装', async () => {
    let installed = 0
    const { ctx, fails } = context({
      link: { isLink: true, target: 'D:\\dsc\\.worktrees\\dev' },
      install: async () => {
        installed += 1
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(1)
    expect(installed).toBe(0)
    const text = fails.join('\n')
    expect(text).toContain('目录联接')
    expect(text).toContain('D:\\dsc\\.worktrees\\dev')
    expect(text).toContain('rmdir')
    expect(text).toContain('mklink /J')
  })

  test('跑不通 npm prefix -g：退出 1，给手工命令', async () => {
    const { ctx, fails } = context({ npmPrefix: () => null })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('npm prefix -g')
    expect(fails.join('\n')).toContain(`npm install -g ${PACKAGE_NAME}@0.9.4`)
  })

  test('不在 npm 全局前缀下（pnpm 装的）：退出 1，不猜着装到别处', async () => {
    let installed = 0
    const { ctx, fails } = context({
      pkgRoot: 'C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@waq666\\pneuma',
      install: async () => {
        installed += 1
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(1)
    expect(installed).toBe(0)
    expect(fails.join('\n')).toContain('不在 npm 全局前缀')
    expect(fails.join('\n')).toContain('pnpm add -g')
  })
})

describe('④ 安装与安装后的校验', () => {
  test('registry 版本号形状可疑（带 shell 元字符）：退出 1，不拿去拼安装命令', async () => {
    let installed = 0
    const { ctx, fails } = context({
      fetchLatest: async () => ({ ok: true, version: '9.9.9-;calc' }),
      install: async () => {
        installed += 1
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(1)
    expect(installed).toBe(0)
    expect(fails.join('\n')).toContain('版本号形状不对')
  })

  test('正常路径：装的是 registry 报的那一版，成功后说清前后版本', async () => {
    const installed: string[] = []
    const { ctx, logs } = context({
      install: async (version: string) => {
        installed.push(version)
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(0)
    expect(installed).toEqual(['0.9.4'])
    expect(logs.join('\n')).toContain('正在安装 0.9.3 → 0.9.4')
    expect(logs.join('\n')).toContain('已更新 0.9.3 → 0.9.4')
  })

  test('超时：退出 1，说清可能半装', async () => {
    const { ctx, fails } = context({ install: async () => ({ code: null, timedOut: true, failed: false }) })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('安装超时')
  })

  test('npm 没起来：退出 1', async () => {
    const { ctx, fails } = context({ install: async () => ({ code: null, timedOut: false, failed: true }) })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('没能启动 npm')
  })

  test('npm 退出码非 0：退出 1，带上退出码', async () => {
    const { ctx, fails } = context({ install: async () => ({ code: 1, timedOut: false, failed: false }) })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('退出码 1')
  })

  test('装完读不出版本：退出 1', async () => {
    const { ctx, fails } = context({ installedVersion: () => null })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('读不出安装目录的版本')
  })

  test('装完版本没前进：退出 1（npm 说成功不算数）', async () => {
    const { ctx, fails } = context({ installedVersion: () => '0.9.3' })
    expect(await runUpdate(ctx)).toBe(1)
    expect(fails.join('\n')).toContain('装完版本不对')
  })

  test('安装前先提示镜像滞后，但照装自己 registry 给的版本', async () => {
    const installed: string[] = []
    const { ctx, logs } = context({
      fetchLatest: async (registry: string) => ({ ok: true, version: registry.includes('npmjs') ? '0.9.5' : '0.9.4' }),
      install: async (version: string) => {
        installed.push(version)
        return { code: 0, timedOut: false, failed: false }
      },
    })
    expect(await runUpdate(ctx)).toBe(0)
    expect(installed).toEqual(['0.9.4'])
    expect(logs.join('\n')).toContain('镜像滞后')
  })
})
