/**
 * 检查更新与「就地更新」的桌面主进程那一半。
 *
 * ## 为什么整套住在主进程
 *
 * 宿主那侧（`src/core/update-check.ts`）只够得着「问版本号 + 挑安装器」——下载要落文件、
 * 装要起安装程序、装完要退出应用，三件都是 Electron 主进程的事。把「检查」放一边、
 * 「安装」放另一边，两边各存一份状态迟早对不上，所以整套收在这里：自己排期、自己下载、
 * 自己起安装程序。宿主那侧只剩设置页那颗按钮与 `/update` 命令在问版本号。
 *
 * ## 排期
 *
 * 时机现读 `~/.dsc/settings.json` 的 `updateCheck`（与 `closeToTrayEnabled()` 同一读法），
 * 所以设置里改完**不用重启**就生效：定时器每半小时醒一次重新判一遍该不该查。
 *   - `launch`：本次运行查一次就够（「每次启动」就是这个语义），启动后隔 8 秒问，
 *     别跟开窗那几秒抢网络；
 *   - `daily`：距上次满 24 小时才问；
 *   - `off`：不问，状态回到 `idle`。
 *
 * ## 边界
 *
 * 下载地址只从**我们自己拉到的发布资产**里挑（`pickInstaller`），页面递不进任何 URL；
 * 安装器落在 `userData/updates/`，**不自动清理**：安装程序起过之后仍可能在跑，删了会打断它。
 * 同一个版本号的文件名固定、重下直接覆盖；但每升级一个版本会多留一个带版本号的包
 * （一个 ~100MB），目前刻意不管——清理需要先确认没有安装程序在跑，留到有安装完成回执之后做。
 * 写到一半的包统一叫 `<名字>.part`，校验字节数对了才改成正式名（见 {@link downloadTo}）。
 *
 * @module desktop/main/update
 */
import { createWriteStream, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { app, shell, type BrowserWindow } from 'electron'
import { compareVersions, fetchLatestRelease, pickInstaller, type ReleaseAsset } from '@dsc/runtime/core/update-check.js'
import { UPDATE_CHECK_MODES, type UpdateCheckMode } from '@dsc/runtime/core/prefs.js'
import { readState, settingsPath, writeState } from './dsc-core.js'
import { restoreCachedUpdate, updateCachePatch } from './update-cache.js'

/** 更新状态：`idle` 不查 / `checking` 正在问 / `latest` 已最新 / `available` 有新版 / `error` 问不到。 */
export type UpdateStatus = 'idle' | 'checking' | 'latest' | 'available' | 'error'

/** 推给界面的更新状态（形状与 `NATIVE_EVENTS` 的 `update-status` 一字不差）。 */
export interface UpdateState {
  status: UpdateStatus
  /** 本地版本（界面画「当前版本 x」用）；`idle` 之外都给。 */
  current?: string
  /** 有新版时的版本号（`latest` 档也给，等于当前版本）。 */
  version?: string
  /** 有新版时的发布页地址（挑不出安装器时界面靠它给一条出路）。 */
  pageUrl?: string
  /** 挑得出的安装器名字与大小；挑不出时没有这两项。 */
  assetName?: string
  size?: number
  /**
   * 安装包已经落在盘上（`applyUpdate` 能直接起安装程序）。
   *
   * 为什么要有这个字段：下载与安装拆成两条之后，「稍后安装」关掉弹窗、下次再打开时
   * 界面得知道该画「立即更新」还是「立即退出并安装」——靠盘上有没有那个文件说话。
   */
  downloaded?: boolean
  /** 问不到时给用户看的一句话。 */
  error?: string
}

/** 启动后隔多久问第一次（别跟开窗那几秒抢网络）。 */
const FIRST_DELAY_MS = 8_000
/** `daily` 档的间隔。 */
const DAILY_MS = 24 * 60 * 60 * 1000
/** 定时器周期：够密到「改了档位不用重启就生效」，又远不到打搅更新源的程度。 */
const TICK_MS = 30 * 60 * 1000

/**
 * 本地版本号。
 *
 * 为什么不用 `app.getVersion()`：**开发态它会回落到 Electron 自己的版本**（44.x）——直接跑
 * `electron out/main/index.js` 时没有「app 包清单」这个概念，而这个数比任何真版本都大，
 * 检查更新会永远报「已最新」（2026-10-14 真机验收就是这么撞上的）。打包态 `app.getVersion()`
 * 是对的（electron-builder 把 desktop/package.json 写进 asar），但两态用一个来源更省心：
 * 这个文件在两态下都躺在 `__dirname/../../package.json`（打包后是 asar 内的那份）。
 */
function localVersion(): string {
  try {
    const doc = JSON.parse(
      readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'),
    ) as { version?: unknown }
    if (typeof doc.version === 'string' && doc.version !== '') return doc.version
  } catch {
    // 读不出来再问 Electron：至少是个数，不会把比较整段跳过
  }
  return app.getVersion()
}

interface Deps {
  /** 取主窗口（可能还没建好或已销毁）。 */
  window: () => BrowserWindow | null
  /** 退出应用（与托盘「完全退出」同一条路：停宿主 → app.quit）。 */
  quit: () => void
}

let deps: Deps | null = null
let state: UpdateState = { status: 'idle' }
/** 本次运行是否还欠一次 `launch` 档的检查（查过就不再查；切到 off 会重新上膛）。 */
let launchArmed = true
/** 有没有一次检查 / 下载正在跑（防重入）。 */
let busy = false
let timer: NodeJS.Timeout | null = null

/** 推一条状态给界面。窗口不在 / 正在销毁就丢掉——壳挂载时会自己 `checkUpdate` 取一次。 */
function push(): void {
  try {
    deps?.window()?.webContents.send('dsc:update-status', state)
  } catch {
    // 窗口正在销毁（关窗那一拍）：这一帧没人收，也不该把调用方带崩。
  }
}

/** 推一条下载进度。 */
function pushProgress(received: number, total: number): void {
  try {
    deps?.window()?.webContents.send('dsc:update-progress', {
      received,
      total,
      percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null,
    })
  } catch {
    // 同 push()：窗口没了就丢。
  }
}

/** 现读检查更新时机（与 `closeToTrayEnabled()` 同一读法：设置里改完不用重启）。 */
function checkMode(): UpdateCheckMode {
  try {
    const doc = JSON.parse(
      readFileSync(settingsPath(), 'utf8'),
    ) as Record<string, unknown>
    const value = doc['updateCheck']
    return UPDATE_CHECK_MODES.includes(value as UpdateCheckMode) ? (value as UpdateCheckMode) : 'launch'
  } catch {
    return 'launch'
  }
}

/**
 * 本次运行该不该查。
 *
 * 拆出来是因为它有两个调用方：启动时那一次，以及每半小时醒一次的定时器——
 * 后者是「设置里改了档位立刻生效」的实现方式（主进程收不到设置写入的通知，
 * 靠现读文件 + 定期重新判）。
 */
function dueNow(): boolean {
  const mode = checkMode()
  if (mode === 'off') {
    // 切到 off 就把 launch 档重新上膛：用户之后改回「每次启动」时该查还得查。
    launchArmed = true
    return false
  }
  if (mode === 'launch') return launchArmed
  return Date.now() - (readState().lastUpdateCheckAt ?? 0) >= DAILY_MS
}

/** 安装包落盘目录（`userData/updates/`）。 */
function updatesDir(): string {
  return join(app.getPath('userData'), 'updates')
}

/**
 * 某个安装器在盘上的完整路径。
 *
 * 名字取 `basename`：发布资产名来自更新源，虽然 `pickInstaller` 限定了前后缀，但
 * `.*` 中间仍可能带 `..` / 斜杠——这一层不该让一个公告用的名字决定本地路径。
 */
function installerFile(name: string): string {
  return join(updatesDir(), basename(name))
}

/** 把当前状态里的更新信息完整落进 desktop.json（资产、大小、发布页一起写）。 */
function cacheUpdateState(now = Date.now()): void {
  writeState(
    updateCachePatch(
      {
        version: state.version,
        pageUrl: state.pageUrl,
        assetName: state.assetName,
        size: state.size,
      },
      now,
    ),
  )
}

/** 问一次更新源，把结果记进内存与 desktop.json，并推给界面。 */
export async function checkNow(): Promise<UpdateState> {
  if (busy) return state
  busy = true
  try {
    const current = localVersion()
    state = { status: 'checking', current }
    push()
    // 本地版本走 localVersion()（见它的注释：开发态 app.getVersion() 会读成 Electron 的版本）。
    // 也不用 core/version 那套上溯查找——打包后 app.asar 往上找不到根 package.json，会读成 0.0.0。
    const result = await fetchLatestRelease(current)
    if (!result.ok) {
      state = { status: 'error', current, error: result.error }
    } else if (!result.update) {
      state = { status: 'latest', current, version: result.info.version }
    } else {
      const asset = pickInstaller(result.info.assets, result.info.version)
      state = {
        status: 'available',
        current,
        version: result.info.version,
        pageUrl: result.info.pageUrl,
        ...(asset === null
          ? {}
          : {
              assetName: asset.name,
              size: asset.size,
              // 上次「稍后安装」留下的包还在盘上：这次直接告诉界面「能装」。
              downloaded: isCompleteInstaller(installerFile(asset.name)),
            }),
      }
    }
    // 只有真问到才记账：网络抖一下不该让 daily 档整整一天不再试。
    if (result.ok) cacheUpdateState()
    return state
  } finally {
    busy = false
    push()
  }
}

/** 安装包在盘上且不是空文件（空文件 = 上一轮写到一半就没了）。 */
function isCompleteInstaller(file: string): boolean {
  try {
    return statSync(file).size > 0
  } catch {
    return false
  }
}

/**
 * 把一个安装器下到盘上，进度推 `update-progress`。
 *
 * **先写 `<名字>.part`，校验字节数对得上才 rename 成正式名**。为什么不能直接写正式名：
 * 「已下载」的判据就是盘上有没有正式文件；用户下到一半关窗 / 断电 / 写盘出错时留下的
 * 半截 exe，下次会被当成完整安装包，弹窗直接给「立即退出并安装」，安装器起不来、应用
 * 却已经退了——用户看到的是「应用关了，什么都没发生」。
 *
 * @returns `null` = 下完；否则是一句给用户看的原因（`.part` 已删掉，不留残包）
 */
async function downloadTo(asset: ReleaseAsset, file: string): Promise<string | null> {
  let response: Response
  try {
    response = await fetch(asset.url)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `下载失败：连不上（${reason}）`
  }
  if (!response.ok || response.body === null) {
    // 非 2xx 的 body 不读也不 cancel 会把连接吊在那儿；这里读掉它再报错。
    try {
      await response.body?.cancel()
    } catch {
      // 连接已经断了：没什么可取消的。
    }
    return `下载失败：更新源返回 ${response.status}`
  }
  const headerLength = Number(response.headers.get('content-length') ?? '')
  const total = asset.size > 0 ? asset.size : Number.isFinite(headerLength) ? headerLength : 0

  const part = `${file}.part`
  // 上一轮可能留了一个残破的 .part：先清掉，免得接着它后面写。
  try {
    unlinkSync(part)
  } catch {
    // 本来就没有，正常。
  }

  let received = 0
  /** 边转发边记进度：pipeline 会处理背压与两端的错误，这里只数字节。 */
  const counter = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
      received += chunk.length
      pushProgress(received, total)
      done(null, chunk)
    },
  })

  try {
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), counter, createWriteStream(part))
  } catch (error) {
    try {
      unlinkSync(part)
    } catch {
      // 删不掉也挡不住下一次下载覆盖它。
    }
    const reason = error instanceof Error ? error.message : String(error)
    return `下载失败：写文件出错（${reason}）`
  }

  // 服务器没按 content-length 发完就收手时，for await 是「正常结束」的——不显式比对，
  // 截断的包会被当成下完了。
  if (total > 0 && received !== total) {
    try {
      unlinkSync(part)
    } catch {
      // 同上。
    }
    return `下载失败：只收到 ${received} / ${total} 字节（连接提前结束）`
  }

  try {
    renameSync(part, file)
  } catch (error) {
    try {
      unlinkSync(part)
    } catch {
      // 同上。
    }
    const reason = error instanceof Error ? error.message : String(error)
    return `下载失败：落盘失败（${reason}）`
  }
  pushProgress(received, total)
  return null
}

/**
 * 只下载安装器，不启动、不退出。
 *
 * 每一步失败都回一句能直接显示在弹窗里的话，并且把状态摆回 `available`（`downloaded:false`）
 * ——界面据此把「下载中」退回「立即更新」，用户再点一次就是重试。
 */
export async function downloadNow(): Promise<
  { ok: true; assetName: string } | { ok: false; error: string; latest?: string }
> {
  if (busy) return { ok: false, error: '上一次检查或下载还没结束' }
  busy = true
  const current = localVersion()
  try {
    const result = await fetchLatestRelease(current)
    if (!result.ok) {
      state = { status: 'error', current, error: result.error }
      push()
      return { ok: false, error: result.error }
    }
    if (!result.update) {
      state = { status: 'latest', current, version: result.info.version }
      cacheUpdateState()
      push()
      // `latest` 是「检查之后有人发了新版又撤了」这种边角：界面据此切回「已是最新」，
      // 而不是画一张「更新没完成」的红卡让人对着「重试」干瞪眼。
      return { ok: false, error: `已是最新（${current}）`, latest: current }
    }
    const asset: ReleaseAsset | null = pickInstaller(result.info.assets, result.info.version)
    if (asset === null) {
      state = { status: 'available', current, version: result.info.version, pageUrl: result.info.pageUrl }
      cacheUpdateState()
      push()
      return { ok: false, error: '这一版没有可下载的安装器，请打开发布页手动下载' }
    }

    mkdirSync(updatesDir(), { recursive: true })
    const file = installerFile(asset.name)
    // 先把状态摆成「有新版、但还没下完」：弹窗在等下载结果，侧栏那颗按钮也不该消失。
    state = {
      status: 'available',
      current,
      version: result.info.version,
      pageUrl: result.info.pageUrl,
      assetName: asset.name,
      size: asset.size,
      downloaded: false,
    }
    push()

    const failure = await downloadTo(asset, file)
    if (failure !== null) {
      push()
      return { ok: false, error: failure }
    }
    state = { ...state, downloaded: true }
    // 把资产名/大小/发布页一起记下来：重启后「稍后安装」还能按名字找回盘上那个包，
    // 侧栏更新弹窗也能直接恢复完整状态，不再误报「没有安装器」。
    cacheUpdateState()
    push()
    return { ok: true, assetName: asset.name }
  } finally {
    busy = false
  }
}

/**
 * 找出「现在该装哪一个包」，顺序：内存里那一版 → 上次记下的资产名 → 现问一次更新源。
 *
 * 为什么不能只靠内存：重启后 `startUpdateChecks` 只恢复得出版本号（如果连资产名都丢了），
 * 「稍后安装」的用户离线时就再也装不了盘上那个包——明明文件就在那儿。
 */
async function findDownloaded(): Promise<{ file: string } | { error: string }> {
  const known = [state.assetName, readState().lastUpdateAsset]
  for (const name of known) {
    if (name === undefined || name === '') continue
    const file = installerFile(name)
    if (isCompleteInstaller(file)) return { file }
  }
  const result = await fetchLatestRelease(localVersion())
  if (!result.ok) return { error: result.error }
  if (!result.update) return { error: `已是最新（${localVersion()}）` }
  const asset = pickInstaller(result.info.assets, result.info.version)
  if (asset === null) return { error: '这一版没有可下载的安装器，请打开发布页手动下载' }
  const file = installerFile(asset.name)
  if (!isCompleteInstaller(file)) return { error: '安装包还没下载完，请先点「立即更新」' }
  return { file }
}

/**
 * 启动已经下好的安装程序，并退出本应用。
 *
 * 为什么必须退出：安装器要替换正在运行的那几个文件，不关掉装不进去。NSIS 向导照旧
 * （可改安装目录），退出只是让向导别卡在「请先关闭 Pneuma」上。
 *
 * 失败（包不在 / 系统不肯起安装器）只回原因、**不退出应用**：让用户面对一个关掉的窗口
 * 和「什么都没发生」是最糟的结果。
 */
export async function applyNow(): Promise<{ ok: true } | { ok: false; error: string }> {
  if (busy) return { ok: false, error: '上一次检查或下载还没结束' }
  busy = true
  try {
    const found = await findDownloaded()
    if ('error' in found) return { ok: false, error: found.error }
    const problem = await shell.openPath(found.file)
    if (problem !== '') return { ok: false, error: `启动安装程序失败：${problem}` }
    // 给安装器窗口一点时间起来再退：用户看得见「在装了」才看着应用关掉，不然像崩了。
    setTimeout(() => deps?.quit(), 1200)
    return { ok: true }
  } finally {
    busy = false
  }
}

/**
 * 就地更新（下载 + 安装一步到位）：老调用方（`installUpdate`）的入口，新界面不用它。
 */
export async function installNow(): Promise<{ ok: true; assetName: string } | { ok: false; error: string }> {
  const download = await downloadNow()
  if (!download.ok) return download
  const applied = await applyNow()
  if (!applied.ok) return applied
  return { ok: true, assetName: download.assetName }
}

/** 当前状态（壳挂载时先取一次：事件是「之后的变化」，错过开机那一次就再也没有了）。 */
export function updateState(): UpdateState {
  return state
}

/**
 * 界面问「现在是什么状态」，顺手补一次检查。
 *
 * 为什么带这个副作用：壳挂载时会调 `checkUpdate`，而排期那一次（启动后 8 秒）可能还没到
 * ——开窗几秒内就该有结论，不该让用户盯着一个「暂时没有按钮」的空位。已经在跑或已有结论
 * 时什么都不做，所以它不会变成「每开一次窗多问一次」。
 */
export function ensureChecked(): UpdateState {
  const needsRefresh =
    state.status === 'idle' ||
    // 残缺状态（有新版但没有资产也没有发布页）不拿来敷衍界面；立即重查，拿到完整信息后
    // 由 `checkNow` 的 push 刷新已打开的弹窗。
    (state.status === 'available' && state.assetName === undefined && state.pageUrl === undefined)
  if (needsRefresh && checkMode() !== 'off') {
    launchArmed = false
    void checkNow()
  }
  return state
}

/**
 * 上电：把上次查到的那一版先画出来，然后排期。
 *
 * @param injected 主窗口取用与退出动作（主进程那侧提供）
 */
export function startUpdateChecks(injected: Deps): void {
  deps = injected
  // 缓存先上屏：上次查到有新版、这次还没问完时，按钮不该消失一下再出现。
  const saved = readState()
  const current = localVersion()
  const restored = restoreCachedUpdate(
    saved,
    current,
    (cached, local) => (compareVersions(cached, local) ?? 0) > 0,
    // 「稍后安装」的用户重启后：盘上那个包还在就直接进「能装」，不必等下一次联网检查。
    (assetName) => isCompleteInstaller(installerFile(assetName)),
  )
  if (restored !== null) {
    state = restored
  } else if (checkMode() === 'off') {
    state = { status: 'idle' }
  }
  const first = setTimeout(() => {
    if (dueNow()) {
      launchArmed = false
      void checkNow()
    }
  }, FIRST_DELAY_MS)
  first.unref?.()
  timer = setInterval(() => {
    if (!dueNow()) return
    launchArmed = false
    void checkNow()
  }, TICK_MS)
  timer.unref?.()
}

/** 停掉定时器（退出流程用；现在没别的调用方，留着免得测试环境里挂着）。 */
export function stopUpdateChecks(): void {
  if (timer !== null) clearInterval(timer)
  timer = null
}
