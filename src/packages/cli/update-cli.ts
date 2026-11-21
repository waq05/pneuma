/**
 * `numa update` 子命令入口（由 bin/dsc.js 在内核起来之前 spawn 本文件）：
 *   numa update           检查并安装最新版
 *   numa update --check   只查不装
 *
 * 判定逻辑在 `./update-flow.ts`；这里只把真实世界接上去：读 package.json、lstat 判联接、
 * spawnSync 跑 npm、识别 npx 缓存。装配成「注入」而不是让 flow 直接读盘，是为了让
 * 联接 / 装完版本没前进这些分支能在测试里跑到——真装一次包太贵，真删一次联接更不行。
 *
 * @module @pneuma/cli/update-cli
 */
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_NPM_REGISTRY,
  fetchRegistryLatest,
  resolveNpmRegistry,
  type RegistryLookup,
} from '@pneuma/runtime/core/update-check.js'
import {
  INSTALL_TIMEOUT_MS,
  PACKAGE_NAME,
  runUpdate,
  type UpdateInstallResult,
} from './update-flow.js'

/** `npm prefix -g` 这类探测命令的超时：npm 本身起不来时别让用户干等。 */
const PROBE_TIMEOUT_MS = 20_000

/**
 * 本包的安装根。
 *
 * 优先按 `process.argv[1]`（**调用路径**，由 `bin/dsc.js` 按同样的规则算出来）：
 * ESM 会先把模块路径 realpath，用 `import.meta.url` 就看不见「这是一个目录联接」，
 * 而这正是 `numa update` 必须识别、不能覆盖的形态。只有调用路径不像安装目录
 * （例如测试里动态 import、或直接 `node lib/.../update-cli.js`）才回落到 import.meta。
 */
const PKG_ROOT = ((): string => {
  const invoked = process.argv[1]
  if (invoked !== undefined && invoked !== '' && basename(invoked).startsWith('update-cli.')) {
    const candidate = resolve(dirname(invoked), '..', '..', '..')
    // `.../node_modules/@waq666/pneuma/...` 的包名目录是 pneuma；对不上就别猜。
    if (basename(candidate) === 'pneuma' && existsSync(join(candidate, 'package.json'))) return candidate
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
})()

/** 读一个目录里 package.json 的 version；读不出给 null（坏了的安装要如实说，不猜）。 */
function readPackageVersion(root: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' && parsed.version.trim() !== '' ? parsed.version : null
  } catch {
    return null
  }
}

/** 判 `root` 是不是目录联接 / 软链，是的话给出它指向哪。 */
function linkOf(root: string): { isLink: boolean; target: string | null } {
  try {
    if (!lstatSync(root).isSymbolicLink()) return { isLink: false, target: null }
    // Windows 的 junction 在 lstat 里也报 symlink；realpath 给出目标。
    return { isLink: true, target: realpathSync(root) }
  } catch {
    return { isLink: false, target: null }
  }
}

/**
 * 跑一条 npm 命令。
 *
 * Windows 上 npm 是 `npm.cmd`，不能直接 spawn，而要经 `cmd.exe /d /s /c`；换别的写法有两处坑：
 * `shell: true` + args 数组在 Node 24 会打 DEP0190 弃用警告（命令是给用户看的，不能带警告）；
 * 直接把整串交给 shell 又失去了参数边界。所以这里只在 Windows 上走 cmd，参数串里的版本号
 * 由 `update-flow.ts` 先按 `x.y.z` 形状校验过再拼进来。
 */
function npmSync(args: readonly string[], stdio: 'inherit' | 'pipe', timeoutMs: number): ReturnType<typeof spawnSync> {
  if (process.platform === 'win32') {
    const line = ['npm', ...args].join(' ')
    return spawnSync(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', line], {
      encoding: 'utf8',
      stdio,
      timeout: timeoutMs,
    })
  }
  return spawnSync('npm', [...args], { encoding: 'utf8', stdio, timeout: timeoutMs })
}

/** `npm prefix -g` 的结果；跑不通给 null（由 flow 决定怎么说）。 */
function probeNpmPrefix(): string | null {
  const probe = npmSync(['prefix', '-g'], 'pipe', PROBE_TIMEOUT_MS)
  if (probe.error !== undefined || probe.status !== 0) return null
  const lines = String(probe.stdout ?? '').trim().split(/\r?\n/)
  const last = lines[lines.length - 1]?.trim() ?? ''
  return last === '' ? null : last
}

/** 跑 `npm install -g 包@版本`，把退出码 / 超时 / 起不来翻译成 flow 认的三种结局。 */
function installPackage(version: string): UpdateInstallResult {
  const run = npmSync(['install', '-g', `${PACKAGE_NAME}@${version}`], 'inherit', INSTALL_TIMEOUT_MS)
  const timedOut =
    run.error !== undefined
      ? (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
      : run.signal === 'SIGTERM' && run.status === null
  if (timedOut) return { code: null, timedOut: true, failed: false }
  if (run.error !== undefined) return { code: null, timedOut: false, failed: true }
  return { code: run.status, timedOut: false, failed: false }
}

/** 判是不是从 npx 的临时缓存里跑的（npx 没有可更新的全局安装）。 */
function isNpxCache(pkgRoot: string): boolean {
  const marker = `${sep}_npx${sep}`.toLowerCase()
  return pkgRoot.toLowerCase().includes(marker)
}

// 前缀只探一次：`--check` 根本不会用到它。
let prefixCache: string | null | undefined
function npmPrefix(): string | null {
  if (prefixCache === undefined) prefixCache = probeNpmPrefix()
  return prefixCache
}

const code = await runUpdate({
  // `bin/dsc.js` 传进来的是 `update` 之后的参数，落到 argv[2] 起（argv[0]=node，argv[1]=本文件）。
  argv: process.argv.slice(2),
  current: readPackageVersion(PKG_ROOT),
  pkgRoot: PKG_ROOT,
  link: linkOf(PKG_ROOT),
  isNpx: isNpxCache(PKG_ROOT),
  npmPrefix,
  registry: resolveNpmRegistry(process.env),
  officialRegistry: DEFAULT_NPM_REGISTRY,
  platform: process.platform,
  fetchLatest: (registry: string): Promise<RegistryLookup> => fetchRegistryLatest(PACKAGE_NAME, registry),
  install: installPackage,
  installedVersion: (): string | null => {
    const prefix = npmPrefix()
    return prefix === null ? null : readPackageVersion(join(prefix, 'node_modules', ...PACKAGE_NAME.split('/')))
  },
  io: {
    log: (line: string) => {
      console.log(line)
    },
    fail: (line: string) => {
      console.error(line)
    },
  },
})

// 用 exitCode 而不是 process.exit：`--check` 走完 fetch 时 undici 可能还有正在关闭的
// 异步句柄，此时 process.exit 会在 Windows 上触发 libuv 断言
// （`!(handle->flags & UV_HANDLE_CLOSING)`，实测 5 次里 2~3 次崩、退出码变成 0xC0000409）。
// 置 exitCode 让事件循环自己收尾：实测 120~190ms 退出，退出码正确。
process.exitCode = code
