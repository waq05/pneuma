/**
 * `numa update` 的判定与输出（纯逻辑，IO 全部由调用方注入）。
 *
 * 对齐 dsh-tui 更新流程的前四步：查 registry → 比版本 → 装 → 校验版本确实前进了；
 * 差在层数——numa 只有一层（npm 全局包），所以没有 dst 的「TUI / 引擎 / 全局启动器」
 * 三层计划，也不需要重启恢复会话（CLI 版不重启，照 `dsh-tui update` 的口径）。
 *
 * 为什么逻辑和 IO 分开：要验的分支有一半碰不得真环境——开发联接（numa 指向本地
 * worktree）装下去会断开预览、npx 缓存没有全局安装、装完版本没前进。真装一次包才能
 * 验一条分支太贵，所以入口 `update-cli.ts` 负责把 spawnSync / fs / fetch 接上去，
 * 这里只认注入进来的函数，测试用假货跑全部分支。
 *
 * @module @pneuma/cli/update-flow
 */
import { posix, win32 } from 'node:path'
import { compareVersions, type RegistryLookup } from '@pneuma/runtime/core/update-check.js'

/** 本包的 npm 包名：检查、安装、提示文案共用这一处。 */
export const PACKAGE_NAME = '@waq666/pneuma'

/** 安装进程的墙钟上限：npm 装全局包正常几秒到一分钟，十分钟还没完就是卡住了。 */
export const INSTALL_TIMEOUT_MS = 10 * 60 * 1000

/** 用法提示：`numa update --help` 与参数写错时打印这一段。 */
export const USAGE = [
  '用法：numa update [--check]',
  '',
  '检查 npm 上的最新版并安装（开发联接 / npx 临时运行时只查不装，会说明原因）。',
  '',
  '  --check     只查不装',
  '  -h, --help  显示这段帮助',
].join('\n')

/** 一次安装进程的结果。 */
export interface UpdateInstallResult {
  /** 退出码；进程没起来或被信号杀掉时为 null。 */
  code: number | null
  /** 超时被中止。 */
  timedOut: boolean
  /** 进程根本没起来（npm 不在 PATH 等）。 */
  failed: boolean
}

/** 两条输出通道：正常结果走 stdout，失败原因走 stderr。 */
export interface UpdateIo {
  log: (line: string) => void
  fail: (line: string) => void
}

/**
 * 一次 `numa update` 需要的全部外部事实。
 *
 * 注意 `npmPrefix` 与 `installedVersion` 是**惰性函数**：`--check` 只用查版本，
 * 不该为了判安装形态先跑一次 `npm prefix -g`。
 */
export interface UpdateContext {
  /** `update` 之后的参数。 */
  argv: readonly string[]
  /** 当前在跑的包版本；`package.json` 读不出时 null。 */
  current: string | null
  /** 当前执行的是哪个目录的安装（可能是联接本身）。 */
  pkgRoot: string
  /** `pkgRoot` 是不是目录联接 / 软链；`target` 是它指向哪。 */
  link: { isLink: boolean; target: string | null }
  /** 是不是从 npx 的临时缓存里跑的。 */
  isNpx: boolean
  /** `npm prefix -g` 的结果；跑不通时 null。惰性求值。 */
  npmPrefix: () => string | null
  /** npm 实际会用的 registry（与安装同源）。 */
  registry: string
  /** 官方 npmjs 源，只用来提示镜像滞后。 */
  officialRegistry: string
  platform: NodeJS.Platform
  /** 查一个 registry 上的 latest 版本。 */
  fetchLatest: (registry: string) => Promise<RegistryLookup>
  /** 跑 `npm install -g <包>@<版本>`，边跑边出字（inherit）。同步或异步实现都行。 */
  install: (version: string) => UpdateInstallResult | Promise<UpdateInstallResult>
  /** 装完后从安装目录读版本；读不出 null。 */
  installedVersion: () => string | null
  io: UpdateIo
}

/** 解析到的参数；`problem` 非空表示有认不出的参数。 */
export interface UpdateArgs {
  help: boolean
  check: boolean
  problem: string | null
}

/**
 * 解析 `numa update` 的参数。
 *
 * @param argv - `update` 之后的参数
 */
export function parseArgs(argv: readonly string[]): UpdateArgs {
  let help = false
  let check = false
  for (const arg of argv) {
    if (arg === '--check') check = true
    else if (arg === '-h' || arg === '--help') help = true
    else return { help: false, check: false, problem: `不认识的参数「${arg}」` }
  }
  return { help, check, problem: null }
}

/**
 * `pkgRoot` 是否就是 `<npm 前缀>/node_modules/<包名>`。
 *
 * Windows 的路径比较不分大小写（盘符与目录名都可能大小写不一致），先归一。
 *
 * @param npmPrefix - `npm prefix -g` 的结果
 * @param pkgRoot - 当前包的安装根
 * @param platform - 进程平台（测试缝）
 */
export function isInstalledUnder(npmPrefix: string, pkgRoot: string, platform: NodeJS.Platform): boolean {
  const path = platform === 'win32' ? win32 : posix
  const expected = path.resolve(npmPrefix, 'node_modules', ...PACKAGE_NAME.split('/'))
  const actual = path.resolve(pkgRoot)
  return platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected
}

/** `a` 严格比 `b` 新（任一版本号认不出都算否）。 */
function isNewer(a: string, b: string): boolean {
  const compared = compareVersions(a, b)
  return compared !== null && compared > 0
}

/**
 * registry 回的版本号会被拼进安装命令，先按版本号形状收口。
 *
 * `compareVersions` 的容忍面比这宽（预发布后缀允许任意字符），而 Windows 上安装命令要经
 * `cmd /c`：镜像被污染时一个带 `&` / `;` 的「版本号」就是命令注入。装包只认常规形状，
 * 认不出的宁可让用户手工装。
 */
const SAFE_VERSION = /^v?\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?$/

/** 镜像滞后那句话：自己 registry 的版本落后官方源时说明白，别让用户以为「已是最新」就是全局最新。 */
function mirrorLagNote(ctx: UpdateContext, ownVersion: string, officialVersion: string): string {
  return `注意：你的 registry（${ctx.registry}）只到 ${ownVersion}，官方源已有 ${officialVersion}（镜像滞后）；等镜像同步后再更新。`
}

/** 解联接 / 重装成正式安装的手工指引（平台相关的两条命令）。 */
function unlinkHint(ctx: UpdateContext, version: string): string {
  if (ctx.platform === 'win32') {
    const restore = ctx.link.target === null ? '' : `\n（要恢复联接：cmd /c mklink /J "${ctx.pkgRoot}" "${ctx.link.target}"）`
    return [
      `  cmd /c rmdir "${ctx.pkgRoot}"`,
      `  npm install -g ${PACKAGE_NAME}@${version}`,
    ].join('\n') + restore
  }
  return [`  rm "${ctx.pkgRoot}"`, `  npm install -g ${PACKAGE_NAME}@${version}`].join('\n')
}

/**
 * 跑一次 `numa update`。
 *
 * @param ctx - 外部事实与 IO 通道
 * @returns 进程退出码：0 = 已是最新或装好了；1 = 没装（原因已写给用户）
 */
export async function runUpdate(ctx: UpdateContext): Promise<number> {
  const args = parseArgs(ctx.argv)
  if (args.help) {
    ctx.io.log(USAGE)
    return 0
  }
  if (args.problem !== null) {
    ctx.io.fail(`numa update：${args.problem}`)
    ctx.io.fail(USAGE)
    return 1
  }
  if (ctx.current === null) {
    ctx.io.fail(`numa update：读不出当前版本（${ctx.pkgRoot}/package.json 缺失或坏了）`)
    return 1
  }

  // 两个源并行查：自己的 registry 决定装哪一版，官方源只用来提示镜像滞后。
  // 官方源查不到（超时 / 被墙）不算失败——那是「提示不到」，不是「检查失败」。
  const [own, official] = await Promise.all([
    ctx.fetchLatest(ctx.registry),
    ctx.registry === ctx.officialRegistry ? Promise.resolve(null) : ctx.fetchLatest(ctx.officialRegistry),
  ])
  if (!own.ok) {
    ctx.io.fail(`numa update：${own.error}`)
    return 1
  }
  const lagged = official !== null && official.ok && isNewer(official.version, own.version) ? official.version : null

  const compared = compareVersions(own.version, ctx.current)
  if (compared === null) {
    ctx.io.fail(`numa update：版本号认不出（registry=${own.version}，本地=${ctx.current}）`)
    return 1
  }
  if (compared <= 0) {
    // 本地比 registry 新是真实存在的状态：开发版 / 刚从 main 装、registry 还没跟上。
    ctx.io.log(
      compared < 0
        ? `numa update：本地 ${ctx.current} 比 registry 最新 ${own.version} 还新，无需更新`
        : `numa update：已是最新（${ctx.current}）`,
    )
    if (lagged !== null) ctx.io.log(`numa update：${mirrorLagNote(ctx, own.version, lagged)}`)
    return 0
  }

  if (!SAFE_VERSION.test(own.version)) {
    ctx.io.fail(
      `numa update：registry 回的版本号形状不对（${own.version}），不拿它去装包；请先确认 registry 是否可信。`,
    )
    return 1
  }

  if (args.check) {
    ctx.io.log(`numa update：发现新版 ${own.version}（当前 ${ctx.current}）`)
    if (lagged !== null) ctx.io.log(`numa update：${mirrorLagNote(ctx, own.version, lagged)}`)
    return 0
  }
  if (lagged !== null) ctx.io.log(`numa update：${mirrorLagNote(ctx, own.version, lagged)}`)

  // 安装形态三道闸：npx → 开发联接 → 不在 npm 全局前缀下。
  // 任何一道不过都不装：装错地方比没装更糟（多一份副本 / 断开开发预览）。
  if (ctx.isNpx) {
    ctx.io.fail(
      `numa update：当前构建来自 npx 的临时缓存（${ctx.pkgRoot}），没有可更新的全局安装。\n` +
        `npx 每次都会拉最新版；要常驻请先装：npm install -g ${PACKAGE_NAME}`,
    )
    return 1
  }
  if (ctx.link.isLink) {
    ctx.io.fail(
      `numa update：当前 numa 是目录联接 / 软链，指向 ${ctx.link.target ?? '(读不出目标)'}，不是 npm 全局安装。\n` +
        '更新会把它换成正式安装并断开这个链接，所以这里不自动做。要换成正式安装，先解除联接再更新：\n' +
        unlinkHint(ctx, own.version),
    )
    return 1
  }
  const prefix = ctx.npmPrefix()
  if (prefix === null) {
    ctx.io.fail(
      'numa update：跑不通 `npm prefix -g`，无法确认 npm 全局安装在哪；手工更新：\n' +
        `  npm install -g ${PACKAGE_NAME}@${own.version}`,
    )
    return 1
  }
  if (!isInstalledUnder(prefix, ctx.pkgRoot, ctx.platform)) {
    ctx.io.fail(
      `numa update：当前 numa 装在 ${ctx.pkgRoot}，不在 npm 全局前缀 ${prefix} 下（可能是 pnpm / yarn 装的，或手工联接）。\n` +
        '这里不猜着装到别处；请用装它的包管理器更新，例如：\n' +
        `  pnpm add -g ${PACKAGE_NAME}@${own.version}\n` +
        `  npm install -g ${PACKAGE_NAME}@${own.version}`,
    )
    return 1
  }

  ctx.io.log(`numa update：正在安装 ${ctx.current} → ${own.version}…`)
  const installed = await ctx.install(own.version)
  if (installed.timedOut) {
    ctx.io.fail(
      `numa update：安装超时（超过 ${String(INSTALL_TIMEOUT_MS / 60_000)} 分钟）已中止，npm 可能留下了半装状态；检查后重试：\n` +
        `  npm install -g ${PACKAGE_NAME}@${own.version}`,
    )
    return 1
  }
  if (installed.failed) {
    ctx.io.fail(`numa update：没能启动 npm（不在 PATH 里？）；手工更新：\n  npm install -g ${PACKAGE_NAME}@${own.version}`)
    return 1
  }
  if (installed.code !== 0) {
    ctx.io.fail(
      `numa update：安装失败（npm 退出码 ${installed.code === null ? '未知' : String(installed.code)}）——看上面的 npm 报错；\n` +
        `修好后重试，或手工：npm install -g ${PACKAGE_NAME}@${own.version}`,
    )
    return 1
  }

  // 校验版本真的前进了：npm 有可能「成功」但装的是旧包（镜像回滚、缓存命中旧 tarball）。
  const now = ctx.installedVersion()
  if (now === null) {
    ctx.io.fail(
      `numa update：npm 报成功，但读不出安装目录的版本（${(ctx.platform === 'win32' ? win32 : posix).join(prefix, 'node_modules', ...PACKAGE_NAME.split('/'))}）；\n` +
        '重新敲 numa --version 确认一下。',
    )
    return 1
  }
  if (now !== own.version) {
    ctx.io.fail(`numa update：装完版本不对（期望 ${own.version}，读到 ${now}）；手工重装：npm install -g ${PACKAGE_NAME}@${own.version}`)
    return 1
  }
  ctx.io.log(`numa update：已更新 ${ctx.current} → ${now}；重新敲 numa 即用新版`)
  return 0
}
