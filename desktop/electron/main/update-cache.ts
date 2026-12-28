/**
 * 更新缓存的纯逻辑：`desktop.json` 里记什么、启动时怎么还原成界面状态。
 *
 * 这里不 import Electron，单测可以直接跑（`node --test desktop/electron/main/update-cache.test.mjs`）。
 * 主进程那一侧只负责把 `checkNow` / `downloadNow` 的结果交给 {@link updateCachePatch} 落盘，
 * 并在启动时用 {@link restoreCachedUpdate} 还原。
 *
 * @module desktop/main/update-cache
 */

/** 持久化在 `desktop.json` 的更新字段。 */
export interface UpdateCacheFields {
  lastUpdateCheckAt?: number
  lastUpdateVersion?: string
  lastUpdateAsset?: string
  lastUpdateAssetSize?: number
  lastUpdatePageUrl?: string
}

/** 一次检查 / 下载后需要落盘的资产信息。 */
export interface UpdateCacheInput {
  version?: string
  pageUrl?: string
  assetName?: string
  size?: number
}

/**
 * 生成要合并写进 `desktop.json` 的更新字段。
 *
 * 关键规则：无论这一版有没有安装器，都把页面地址与字段本身写出来——旧版本只写
 * `lastUpdateVersion`，重启后还原出「有新版但没有安装器、也没有发布页」的残缺状态，
 * 界面只能误报「没有可自动下载的安装器」。字段值空串 / 0 也要写，既能清掉上一版的旧资产，
 * 也让 `hasUpdateCacheMeta` 能区分新旧缓存。
 */
export function updateCachePatch(input: UpdateCacheInput, now: number): Required<UpdateCacheFields> {
  const size = typeof input.size === 'number' && Number.isFinite(input.size) ? input.size : 0
  return {
    lastUpdateCheckAt: now,
    lastUpdateVersion: input.version ?? '',
    lastUpdateAsset: input.assetName ?? '',
    lastUpdateAssetSize: size,
    lastUpdatePageUrl: input.pageUrl ?? '',
  }
}

/**
 * 这条缓存是不是「新格式」：有 `lastUpdatePageUrl` 与 `lastUpdateAssetSize` 两个字段。
 *
 * 旧版 `desktop.json` 只有 `lastUpdateVersion`，没有这两项；不能拿它还原成可下载状态，
 * 否则会把残缺状态又画回界面上。缺字段时还原返回 null，让启动检查重新拉一次。
 */
export function hasUpdateCacheMeta(saved: UpdateCacheFields): boolean {
  return typeof saved.lastUpdatePageUrl === 'string' && typeof saved.lastUpdateAssetSize === 'number'
}

/** 启动时从缓存还原出的界面状态（与主进程 `UpdateState` 的 available 同形）。 */
export interface RestoredUpdateState {
  status: 'available'
  current: string
  version: string
  pageUrl?: string
  assetName?: string
  size?: number
  downloaded?: boolean
}

/**
 * 把 `desktop.json` 里记的更新信息还原成启动时的 `available` 状态。
 *
 * @param saved - 读到的持久化字段
 * @param current - 本地版本
 * @param isNewer - 判断缓存版本是否比本地新（由调用方传 `compareVersions`，纯模块不碰 core）
 * @param isDownloaded - 盘上是否已有完整安装包（由调用方按文件名检查）
 * @returns 可还原时给状态；没有缓存 / 版本不新 / 旧格式缓存给 null（调用方重新检查）
 */
export function restoreCachedUpdate(
  saved: UpdateCacheFields,
  current: string,
  isNewer: (cached: string, current: string) => boolean,
  isDownloaded: (assetName: string) => boolean,
): RestoredUpdateState | null {
  if (!hasUpdateCacheMeta(saved)) return null
  const version = saved.lastUpdateVersion ?? ''
  if (version === '' || !isNewer(version, current)) return null
  const pageUrl = saved.lastUpdatePageUrl !== '' ? saved.lastUpdatePageUrl : undefined
  const assetName =
    typeof saved.lastUpdateAsset === 'string' && saved.lastUpdateAsset !== '' ? saved.lastUpdateAsset : undefined
  const size =
    typeof saved.lastUpdateAssetSize === 'number' &&
    Number.isFinite(saved.lastUpdateAssetSize) &&
    saved.lastUpdateAssetSize > 0
      ? saved.lastUpdateAssetSize
      : undefined
  return {
    status: 'available',
    current,
    version,
    ...(pageUrl === undefined ? {} : { pageUrl }),
    ...(assetName === undefined
      ? {}
      : {
          assetName,
          ...(size === undefined ? {} : { size }),
        }),
    // 「稍后安装」重启后，盘上的包还在就直接进「能装」，不必再下一次。
    ...(assetName !== undefined && isDownloaded(assetName) ? { downloaded: true } : {}),
  }
}
