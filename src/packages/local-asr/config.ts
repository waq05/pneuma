/**
 * local-asr 的配置归一与路径解析。
 *
 * 默认把模型放在 `~/.dsc/models/sensevoice-onnx/`、VAD 放在 `~/.dsc/models/silero/`；
 * 也可以用插件配置里的 `modelDirectory` / `vadModelPath` 指到已有文件（跳过下载与哈希校验，
 * 与 DSH 的离线部署口径一致）。其余的推理 / 进程参数只做夹取，读盘坏了也要能起来。
 *
 * @module @pneuma/local-asr/config
 */
import { dirname, isAbsolute, join } from 'node:path'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { clampInt } from '@pneuma/runtime/core/clamp.js'
import { SENSEVOICE_MODEL, SENSEVOICE_TOKENS, SILERO_VAD } from './assets.js'

/** 插件配置键（`plugins.json` 条目树）。 */
export const CONFIG_KEY = 'local-asr'

/** 默认下载源：国内镜像优先，失败回退 Hugging Face。 */
export const DEFAULT_DOWNLOAD_ORIGINS = ['https://hf-mirror.com', 'https://huggingface.co'] as const

/** 归一后的 local-asr 配置。 */
export interface LocalAsrConfig {
  /** 应用数据根目录（`~/.dsc`）。 */
  home: string
  /** SenseVoice 模型缓存目录。 */
  modelDirectory: string
  /** 用户是否用 `modelDirectory` 指定了已有目录（跳过下载与哈希校验）。 */
  customModelDirectory: boolean
  /** Silero VAD 文件路径。 */
  vadModelPath: string
  /** 用户是否用 `vadModelPath` 指定了已有文件。 */
  customVadModelPath: boolean
  /** 允许的下载源 origins（按优先顺序）。 */
  downloadOrigins: string[]
  /** ONNX Runtime CPU 线程数。 */
  threads: number
  /** 单段最长秒数（Silero 会按它切段）。 */
  segmentSeconds: number
  /** Silero 语音概率阈值。 */
  vadThreshold: number
  /** 最短语音片段秒数。 */
  minSpeechSeconds: number
  /** 两段语音之间的最短静音秒数。 */
  minSilenceSeconds: number
  /** 首段回填的起音时长（秒；Silero 冷启动会晚报起点）。 */
  vadOnsetPaddingSeconds: number
  /** worker 接受的 WAV 字节上限。 */
  maxAudioBytes: number
  /** 准备（下载 + 校验 + 冷加载）的总超时。 */
  prepareTimeoutMs: number
  /** 单次推理超时。 */
  inferenceTimeoutMs: number
  /** 空闲多久回收 worker（毫秒；0 = 常驻）。 */
  idleTimeoutMs: number
  /** 队列里最多同时等待 / 运行的转写数。 */
  maxPending: number
  /** 终止 worker 的等待宽限（毫秒）。 */
  graceMs: number
  /** worker stderr 保留上限（字节）。 */
  maxLogBytes: number
  /** worker 响应体上限（字节）。 */
  maxResponseBytes: number
  /** 下载进度最小刷新间隔（毫秒）。 */
  progressIntervalMs: number
  /** 并发 HEAD 探测下载源的超时（毫秒）。 */
  probeTimeoutMs: number
}

/** 解析绝对路径：空白 / 非字符串 / 非绝对路径都当没配置。 */
function optionalAbsolute(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '' || !isAbsolute(trimmed)) return ''
  return trimmed.slice(0, 2000)
}

/** 归一收下合法 origin（http/https，去掉尾部斜杠）。 */
function normalizeOrigin(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.origin
  } catch {
    return ''
  }
}

/** 下载源列表归一：`modelOrigin` 显式指定时只认它；否则 `modelOrigins` 数组；都没有用缺省。 */
function resolveOrigins(raw: Record<string, unknown>): string[] {
  const single = normalizeOrigin(raw.modelOrigin)
  if (single !== '') return [single]
  if (Array.isArray(raw.modelOrigins)) {
    const list = [...new Set(raw.modelOrigins.map(normalizeOrigin).filter((origin) => origin !== ''))]
    if (list.length > 0) return list
  }
  return [...DEFAULT_DOWNLOAD_ORIGINS]
}

/** 读配置并夹取到合法区间（每次现读，设置或配置文件改了立即生效）。 */
export function resolveLocalAsrConfig(passed: unknown, home: string): LocalAsrConfig {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const customModelDirectory = optionalAbsolute(raw.modelDirectory)
  const customVadModelPath = optionalAbsolute(raw.vadModelPath)
  return {
    home,
    modelDirectory: customModelDirectory !== '' ? customModelDirectory : join(home, 'models', 'sensevoice-onnx'),
    customModelDirectory: customModelDirectory !== '',
    vadModelPath: customVadModelPath !== '' ? customVadModelPath : join(home, 'models', 'silero', SILERO_VAD.name),
    customVadModelPath: customVadModelPath !== '',
    downloadOrigins: resolveOrigins(raw),
    threads: clampInt(raw.threads, 1, 16, 2),
    segmentSeconds: clampInt(raw.segmentSeconds, 1, 120, 30),
    vadThreshold: clampNumber(raw.vadThreshold, 0, 1, 0.5),
    minSpeechSeconds: clampNumber(raw.minSpeechSeconds, 0, 30, 0.25),
    minSilenceSeconds: clampNumber(raw.minSilenceSeconds, 0.01, 30, 0.5),
    vadOnsetPaddingSeconds: clampNumber(raw.vadOnsetPaddingSeconds, 0, 1, 0.3),
    maxAudioBytes: clampInt(raw.maxAudioBytes, 46, 64 * 1024 * 1024, 20 * 1024 * 1024),
    prepareTimeoutMs: clampInt(raw.prepareTimeoutMs, 1000, 3_600_000, 3_600_000),
    inferenceTimeoutMs: clampInt(raw.inferenceTimeoutMs, 1000, 3_600_000, 120_000),
    idleTimeoutMs: clampInt(raw.idleTimeoutMs, 0, 3_600_000, 300_000),
    maxPending: clampInt(raw.maxPending, 1, 16, 4),
    graceMs: clampInt(raw.graceMs, 1, 10_000, 1000),
    maxLogBytes: clampInt(raw.maxLogBytes, 1024, 1024 * 1024, 64 * 1024),
    maxResponseBytes: clampInt(raw.maxResponseBytes, 1024, 1024 * 1024, 128 * 1024),
    progressIntervalMs: clampInt(raw.progressIntervalMs, 1, 10_000, 100),
    probeTimeoutMs: clampInt(raw.probeTimeoutMs, 100, 60_000, 3000),
  }
}

/** 数值夹取：非有限数回落缺省，越界夹到边界。 */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/** 运行时文件路径（模型、tokens、VAD 与各自的目录）。 */
export interface LocalAsrRuntimePaths {
  modelDirectory: string
  model: string
  tokens: string
  vad: string
  vadDirectory: string
}

/** 解析实际读写的文件路径：自定义目录用同名文件；默认布局走 `~/.dsc/models/`。 */
export function resolveRuntimePaths(config: LocalAsrConfig): LocalAsrRuntimePaths {
  const modelDirectory = config.modelDirectory
  const model = join(modelDirectory, SENSEVOICE_MODEL.name)
  const tokens = join(modelDirectory, SENSEVOICE_TOKENS.name)
  const vad = config.vadModelPath
  return {
    modelDirectory,
    model,
    tokens,
    vad,
    vadDirectory: dirname(vad),
  }
}
