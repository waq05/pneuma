/**
 * headless 宿主入口解析：dev 用源仓库编译产物（../lib/headless.js，模块解析
 * 直接走 D:\dsc\node_modules）；打包后用 extraResources 携带的 dsc-core 副本
 * （process.resourcesPath/dsc-core/lib/headless.js，由 scripts/prepare-runtime.mjs 组装）。
 *
 * @module desktop/main/dsc-core
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'

export function resolveHeadlessEntry(): string {
  // CJS shim（bin/headless.cjs）：utilityProcess 只加载 CJS，shim 同步保活并
  // 动态 import ESM 产物 lib/headless.js
  const packaged = join(process.resourcesPath, 'dsc-core', 'bin', 'headless.cjs')
  if (app.isPackaged) {
    if (!existsSync(packaged)) throw new Error(`打包产物缺少宿主入口：${packaged}`)
    return packaged
  }
  // dev：__dirname = desktop/out/main → 上三级是 dsc 根；cwd 兜底（electron-vite dev 与
  // 直接 electron out/main/index.js 的工作目录都是 desktop/）
  const candidates = [
    join(__dirname, '..', '..', '..', 'bin', 'headless.cjs'),
    join(process.cwd(), '..', 'bin', 'headless.cjs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`未找到 Pneuma 宿主入口（${candidates.join(' 或 ')}）；先在项目根目录运行 pnpm build`)
}

/** 工作目录记忆文件（~/.dsc/desktop.json）。 */
export interface DesktopState {
  lastCwd?: string
  /** 最近用过的工作目录，最新的排最前（侧栏切换工作区菜单的数据源）。 */
  recentCwds?: string[]
  /** 缩到托盘的那次气泡提示是否已经弹过（只弹一次）。 */
  trayHintShown?: boolean
  /** 窗口大小/位置记忆：关窗与退出时由主进程落盘，下次开窗恢复。 */
  windowBounds?: { width: number; height: number; x: number; y: number; maximized: boolean }
  /** 上次检查更新的时刻（epoch 毫秒）；`daily` 档靠它算「距上次满 24 小时没」。 */
  lastUpdateCheckAt?: number
  /** 上次查到的最新版本号；开窗时先用它把更新按钮画出来，不必等网络回来。 */
  lastUpdateVersion?: string
  /**
   * 上次查到或下载的安装器文件名（发布资产的 basename）。
   *
   * 查到时记下来，重启后侧栏更新弹窗才能直接给「立即更新」；下载完成后再按它找回
   * `userData/updates/` 里那个包（「稍后安装」离线也能装）。字段本身也是新旧缓存的判据之一：
   * 旧版 desktop.json 只有 `lastUpdateVersion`，缺下面三项时启动不还原、重新检查。
   */
  lastUpdateAsset?: string
  /** 上次查到的安装器大小（字节）；未知为 0。 */
  lastUpdateAssetSize?: number
  /** 上次查到的发布页地址；挑不出安装器时重启后仍能打开发布页。 */
  lastUpdatePageUrl?: string
  /**
   * 界面形态档案：宿主伺服哪份界面资产。
   * `'shell'` = 插件壳产物（`lib/ui/assets`），`'legacy'` 或缺省 = 旧渲染层产物
   * （`desktop/out/renderer`）。这是「打包 profile」的落点——迁移期改这一个字段就能在
   * 两份界面之间切换与回退，不必重新打包，也不靠环境变量。
   */
  ui?: 'shell' | 'legacy'
}

/**
 * Pneuma 的家：`$DSC_HOME` 优先，否则 `~/.dsc`。
 *
 * 为什么主进程必须认这个变量：宿主（node）按 `DSC_HOME` 解析路径，而 `app.getPath('home')`
 * 走的是系统账户目录，**不读** `USERPROFILE` / `HOME` / `DSC_HOME`。重定向过家的场合
 * （自检、隔离账户、把家放到别盘）两边就会各写各的：主题与面板几何读的是另一份
 * `settings.json`，桌面状态写回 C 盘。2026-11-18 用户把家迁到 `D:\waqData\dsc` 之后，
 * 主进程仍在 `C:\Users\waq\.dsc` 重建目录，根子就是这里。
 */
export function dscHome(): string {
  const override = process.env.DSC_HOME
  if (override !== undefined && override !== '') return override
  return join(app.getPath('home'), '.dsc')
}

/** 主进程眼里的 `settings.json`：**和宿主同一份**（宿主读 `core/prefs.ts`，同一文件）。 */
export function settingsPath(): string {
  return join(dscHome(), 'settings.json')
}

/**
 * 工作目录记忆文件的路径（默认 `<家>/desktop.json`）。
 *
 * 还可以由 `DSC_DESKTOP_STATE` 指到别处——自检环境要的正是这条：自检要（a）读到一份
 * 与机器无关的桌面状态（工作区列表跟机器走，断言不稳），（b）像「删除工作区」这类动作
 * 不写用户的记忆文件。
 */
export function statePath(): string {
  const override = process.env.DSC_DESKTOP_STATE
  if (override !== undefined && override !== '') return override
  return join(dscHome(), 'desktop.json')
}

export function readState(): DesktopState {
  try {
    return JSON.parse(readFileSync(statePath(), 'utf8')) as DesktopState
  } catch {
    return {}
  }
}

/**
 * 合并写：先读旧文件再覆盖给定的字段。各处调用只传自己要改的字段，
 * 全量覆盖会把别人写的字段抹掉（换工作目录曾抹掉 trayHintShown）。
 */
export function writeState(patch: DesktopState): void {
  try {
    mkdirSync(dscHome(), { recursive: true })
    writeFileSync(statePath(), JSON.stringify({ ...readState(), ...patch }, null, 2))
  } catch {
    // 记忆失败不致命
  }
}
