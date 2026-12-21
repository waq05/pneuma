/**
 * 本地模型资源的检查、下载、校验与下载源探测。
 *
 * 下载流程与 DSH 一致：先并发 HEAD 探测各下载源、把首个响应的源排到最前（其余留作回退），
 * 再把文件流式写进同目录的唯一 `.part` 文件，边写边算 SHA-256；大小与哈希都对上才原子
 * rename 到正式文件名。损坏的旧文件会被校验挡下并重新下载。
 *
 * @module @pneuma/local-asr/runtime
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LocalAsrStep } from '@pneuma/runtime/contract.js'
import {
  MANAGED_ASSETS,
  SENSEVOICE_ASSETS,
  SENSEVOICE_MODEL,
  SENSEVOICE_TOKENS,
  SILERO_VAD,
  type LocalAsrAsset,
} from './assets.js'
import type { LocalAsrConfig, LocalAsrRuntimePaths } from './config.js'
import {
  classifyDownloadFailure,
  LocalAsrDownloadError,
  type DownloadFailureReason,
} from './download-error.js'

/** 准备过程中的进度事件（由 manager 转成状态视图）。 */
export interface PrepareProgress {
  phase: 'checking' | 'downloading' | 'verifying'
  step: LocalAsrStep
  resource?: string
  completedBytes?: number
  totalBytes?: number
}

/**
 * 路径不存在 / 不是可遍历目录 / 文件名过长都按「没有这个文件」处理。
 *
 * 不能把原始 errno 文案（含本机绝对路径）抛给界面：自定义路径填成某个文件下的子路径时，
 * Linux / macOS 的 stat 会抛 ENOTDIR，超长文件名抛 ENAMETOOLONG，都是用户填错路径的正常
 * 结果，应该走「模型缺失 / 需要下载」分支而不是把 `stat '/home/...'` 甩到设置面板。
 */
export function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG'
}

/** 文件是否存在且是普通文件。 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isFile()
  } catch (error) {
    if (isMissingPathError(error)) return false
    throw error
  }
}

/** 文件大小与 SHA-256 是否与清单一致。 */
export async function matchesAsset(path: string, asset: LocalAsrAsset, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  try {
    const info = await stat(path)
    if (!info.isFile()) return false
    if (info.size !== asset.bytes) return false
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) digest.update(chunk as Buffer)
    return digest.digest('hex') === asset.sha256
  } catch (error) {
    if (isMissingPathError(error)) return false
    throw error
  }
}

/**
 * 清掉上次下载中断留下的 `.part` 临时文件（准备 / 检查模型目录时顺手做）。
 *
 * 只删本插件资源名派生出的临时文件（`<资源文件名>.<...>.part`）：目录是用户自定义路径时
 * 里面可能还有别的程序的文件，`*.part` 全删会误伤。删除失败不挡检查与下载。
 */
async function removeStaleParts(paths: LocalAsrRuntimePaths): Promise<void> {
  const byDirectory = new Map<string, string[]>()
  for (const target of [paths.model, paths.tokens, paths.vad]) {
    const directory = dirname(target)
    const names = byDirectory.get(directory) ?? []
    names.push(basename(target))
    byDirectory.set(directory, names)
  }
  await Promise.all(
    [...byDirectory.entries()].map(async ([directory, names]) => {
      let entries: string[]
      try {
        entries = await readdir(directory)
      } catch {
        return
      }
      await Promise.all(
        entries.map(async (entry) => {
          if (!entry.endsWith('.part')) return
          if (!names.some((name) => entry.startsWith(`${name}.`))) return
          await rm(join(directory, entry), { force: true }).catch(() => undefined)
        }),
      )
    }),
  )
}

/** 每个资源落盘的目标文件与目录，以及它是否由本插件管理（自定义路径跳过下载与哈希）。 */
function assetTarget(
  asset: LocalAsrAsset,
  config: LocalAsrConfig,
  paths: LocalAsrRuntimePaths,
): { directory: string; path: string; managed: boolean } {
  if (asset.name === SENSEVOICE_MODEL.name || asset.name === SENSEVOICE_TOKENS.name) {
    return { directory: paths.modelDirectory, path: join(paths.modelDirectory, asset.name), managed: !config.customModelDirectory }
  }
  return { directory: paths.vadDirectory, path: paths.vad, managed: !config.customVadModelPath }
}

/** 检查现有模型（不下载、不写盘、不启动子进程）：全部可用返回路径，否则 undefined。 */
export async function inspectRuntime(
  config: LocalAsrConfig,
  paths: LocalAsrRuntimePaths,
  signal: AbortSignal,
): Promise<LocalAsrRuntimePaths | undefined> {
  signal.throwIfAborted()
  await removeStaleParts(paths)
  const checks: { path: string; asset?: LocalAsrAsset }[] = [
    { path: paths.model, ...(config.customModelDirectory ? {} : { asset: SENSEVOICE_MODEL }) },
    { path: paths.tokens, ...(config.customModelDirectory ? {} : { asset: SENSEVOICE_TOKENS }) },
    { path: paths.vad, ...(config.customVadModelPath ? {} : { asset: SILERO_VAD }) },
  ]
  for (const check of checks) {
    if (check.asset === undefined) {
      if (!(await fileExists(check.path))) return undefined
    } else if (!(await matchesAsset(check.path, check.asset, signal))) {
      return undefined
    }
  }
  signal.throwIfAborted()
  return paths
}

/**
 * 探测下载源顺序：并发 HEAD，首个成功响应的源排最前，其余保留原顺序作回退。
 * 全部失败时保持配置顺序（有些源拒绝 HEAD 但 GET 仍可用）。
 */
export async function orderModelSources(
  assetUrl: string,
  origins: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<string[]> {
  signal.throwIfAborted()
  const path = new URL(assetUrl).pathname
  const urls = [...new Set(origins.map((origin) => new URL(path, origin).href))]
  if (urls.length <= 1) return urls
  const finished = new AbortController()
  const timer = setTimeout(() => finished.abort(), timeoutMs)
  const probing = AbortSignal.any([signal, finished.signal])
  const requests = urls.map(async (url) => ({ url, response: await fetch(url, { method: 'HEAD', signal: probing }) }))
  let preferred: string | undefined
  try {
    preferred = await Promise.any(
      requests.map(async (request) => {
        const { url, response } = await request
        if (!response.ok) throw new Error(`Model source probe returned HTTP ${String(response.status)}`)
        return url
      }),
    )
  } catch {
    // 下载仍可尝试：某些源不允许 HEAD 或探测超时。
  } finally {
    finished.abort()
    clearTimeout(timer)
    const settled = await Promise.allSettled(requests)
    await Promise.allSettled(
      settled.map(async (result) => {
        if (result.status === 'fulfilled') await result.value.response.body?.cancel()
      }),
    )
  }
  signal.throwIfAborted()
  return preferred === undefined ? urls : [preferred, ...urls.filter((url) => url !== preferred)]
}

/**
 * 下载单个资源到唯一 `.part` 文件 → 校验大小与 SHA-256 → 原子 rename。
 *
 * @returns 校验通过的正式文件路径
 * @throws LocalAsrDownloadError（结构化失败，message 可直接展示）
 */
export async function downloadAsset(
  asset: LocalAsrAsset,
  destination: string,
  signal: AbortSignal,
  report: (state: PrepareProgress) => void = () => {},
): Promise<string> {
  signal.throwIfAborted()
  const root = dirname(destination)
  const partial = `${destination}.${randomUUID()}.part`
  let source = new URL(asset.url).origin
  try {
    await mkdir(root, { recursive: true })
    if (await matchesAsset(destination, asset, signal)) return destination
    try {
      const response = await fetch(asset.url, { signal })
      source = new URL(response.url || asset.url).origin
      if (!response.ok || response.body === null) {
        await response.body?.cancel()
        throw new LocalAsrDownloadError({ resource: asset.name, source, reason: 'http', status: response.status })
      }
      const digest = createHash('sha256')
      let completedBytes = 0
      const publish = (): void => {
        report({
          phase: 'downloading',
          step: asset.step,
          resource: asset.name,
          completedBytes,
          totalBytes: asset.bytes,
        })
      }
      publish()
      const hashing = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          completedBytes += chunk.length
          if (completedBytes > asset.bytes) {
            callback(new LocalAsrDownloadError({ resource: asset.name, source, reason: 'integrity' }))
            return
          }
          digest.update(chunk)
          publish()
          callback(null, chunk)
        },
      })
      await pipeline(response.body, hashing, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal })
      if (completedBytes !== asset.bytes || digest.digest('hex') !== asset.sha256) {
        throw new LocalAsrDownloadError({ resource: asset.name, source, reason: 'integrity' })
      }
      signal.throwIfAborted()
      // Windows 上 rename 不会覆盖已存在的坏文件：先移走旧的（前面已确认它不匹配）。
      await rm(destination, { force: true })
      await rename(partial, destination)
      return destination
    } finally {
      await rm(partial, { force: true })
    }
  } catch (error) {
    if (signal.aborted || error instanceof LocalAsrDownloadError) throw error
    throw new LocalAsrDownloadError(
      { resource: asset.name, source, ...classifyDownloadFailure(error) },
      { cause: error },
    )
  }
}

/** 从多个源依次下载一个资源到目标路径（失败按可重试分类切换下一个源）。 */
async function downloadFromOrigins(
  asset: LocalAsrAsset,
  destination: string,
  config: LocalAsrConfig,
  origins: readonly string[],
  signal: AbortSignal,
  report: (state: PrepareProgress) => void,
): Promise<void> {
  // 目标目录由 downloadAsset 在 try 内创建并把失败折成结构化下载错误（ENOTDIR / EEXIST 等
  // 不会把原始系统报错带本机路径甩给界面）。
  const urls = await orderModelSources(asset.url, origins, config.probeTimeoutMs, signal)
  for (const [index, url] of urls.entries()) {
    try {
      await downloadAsset({ ...asset, url }, destination, signal, report)
      return
    } catch (error) {
      const failure = error instanceof LocalAsrDownloadError ? error.download.reason : null
      const retryable =
        failure !== null && failure !== 'storage' && failure !== 'unknown' && failure !== 'integrity'
      if (signal.aborted || !retryable || index === urls.length - 1) throw error
    }
  }
}

/** 下载一个受管资源：按探测顺序逐个源尝试，网络类失败换下一个源。 */
async function downloadManaged(
  asset: LocalAsrAsset,
  config: LocalAsrConfig,
  paths: LocalAsrRuntimePaths,
  origins: readonly string[],
  signal: AbortSignal,
  report: (state: PrepareProgress) => void,
): Promise<void> {
  const target = assetTarget(asset, config, paths)
  if (!target.managed) return
  if (await matchesAsset(target.path, asset, signal)) return
  await downloadFromOrigins(asset, target.path, config, origins, signal, report)
}

/**
 * 准备模型：补齐缺失 / 损坏的资源并做最终校验。
 *
 * @param origins - 本次允许的下载源（缺省用 config.downloadOrigins）
 */
export async function prepareRuntime(
  config: LocalAsrConfig,
  paths: LocalAsrRuntimePaths,
  signal: AbortSignal,
  report: (state: PrepareProgress) => void = () => {},
  origins: readonly string[] = config.downloadOrigins,
): Promise<LocalAsrRuntimePaths> {
  signal.throwIfAborted()
  await removeStaleParts(paths)
  // 自定义路径：已有文件直接信任（保持离线部署跳过哈希校验的口径）；缺失的才下载到该位置。
  if (config.customModelDirectory) {
    for (const asset of SENSEVOICE_ASSETS) {
      const destination = join(paths.modelDirectory, asset.name)
      if (await fileExists(destination)) continue
      report({ phase: 'checking', step: asset.step })
      await downloadFromOrigins(asset, destination, config, origins, signal, report)
    }
  }
  if (config.customVadModelPath && !(await fileExists(paths.vad))) {
    report({ phase: 'checking', step: SILERO_VAD.step })
    await downloadFromOrigins(SILERO_VAD, paths.vad, config, origins, signal, report)
  }
  for (const asset of MANAGED_ASSETS) {
    const target = assetTarget(asset, config, paths)
    if (!target.managed) continue
    if (await matchesAsset(target.path, asset, signal)) continue
    report({ phase: 'checking', step: asset.step })
    await downloadManaged(asset, config, paths, origins, signal, report)
  }
  report({ phase: 'verifying', step: 'verify' })
  const verified = await inspectRuntime(config, paths, signal)
  if (verified === undefined) throw new Error('本地语音识别模型校验失败：文件缺失或已损坏')
  signal.throwIfAborted()
  return verified
}

/** 把下载失败原因映射成可操作提示（供 manager 日志用；界面文案已在错误 message 里）。 */
export function describeReason(reason: DownloadFailureReason): string {
  return reason
}
