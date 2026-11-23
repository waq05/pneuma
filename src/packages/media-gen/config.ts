/**
 * media-gen 配置：服务表、默认服务、视频超时、单文件上限、回喂开关。
 *
 * 配置落在 `~/.dsc/plugins.json` 里 `file: 'media-gen'` 这一项的 `config` 下，与
 * `image-diet` / `session-search` 同一个位置（`resolvePluginConfig` 现读、`writePluginConfig`
 * 写回）。**密钥不在这里**：每个服务的 API key 走凭据库，见 `credentials.ts`。
 *
 * ## 服务行为什么允许带额外键
 *
 * 设置页的 `rows` 控件只画四列（名称 / 协议 / BaseURL / 模型），但某些协议需要更多配置
 * ——`async-template` 要 submit / poll 两段 JSON 模板（设计文档 §6.2）。这些额外键由用户
 * 手写进 `plugins.json` 的服务行，读配置时原样收进 `options`；设置页保存服务表时按服务名
 * 合并，**不会把手工加的键冲掉**（见 {@link mergeServiceRows}）。这是有意的取舍：给模板
 * 在设置页做一个 JSON 大输入框，体验不会比手改文件好，还容易在换行/转义上坑人。
 *
 * @module dsc/plugins/media-gen/config
 */
import { clampIntIn } from '@pneuma/runtime/core/clamp.js'
import { resolvePluginConfig, writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'

/** 配置键（`~/.dsc/plugins.json` 条目树里 `file` 等于这个名字那一项的 `config`）。 */
export const CONFIG_KEY = 'media-gen'

/** 一个生成服务：设置页服务表的一行，外加协议私有配置。 */
export interface MediaGenServiceConfig {
  /** 服务名，同时是凭据 ref 的前缀（见 `credentials.ts` 的 `serviceKeyRef`）。 */
  name: string
  /** 协议 = 适配器 id（设置页下拉的取值）。 */
  protocol: string
  /** 接口根地址；留空时由适配器决定（`jimeng-seedance` 有官方默认地址）。 */
  baseUrl: string
  /** 模型名，原样交给适配器。 */
  model: string
  /**
   * 协议私有配置：服务行里除那四个标准列以外的键。
   * 内置的 `async-template` 就读这里（`submit` / `poll` / `taskIdPath` 等）。
   */
  options: Record<string, unknown>
}

/** 生成物类别。 */
export type MediaKind = 'image' | 'video'

/** 归一后的配置。 */
export interface MediaGenConfig {
  /** 总开关（缺省关）：关着时工具只回一句可执行指引，不联网。 */
  enabled: boolean
  /** 服务表（按写入顺序；同名只留第一条）。 */
  services: MediaGenServiceConfig[]
  /** 默认图片服务名；空 = 用服务表里第一个图片协议服务。 */
  defaultImage: string
  /** 默认视频服务名；空 = 用服务表里第一个视频协议服务。 */
  defaultVideo: string
  /** 视频最长等待秒数（提交到下载完成）。 */
  videoTimeoutSeconds: number
  /** 单文件上限（MB），实际还会被附件仓库的类别上限再夹一次。 */
  maxFileMb: number
  /** 生成结果是否作为图片交给模型看（缺省关；会给请求塞回 base64）。 */
  feedBackToModel: boolean
}

/** 控件区间（设置页与配置归一共用一份，避免两边各写一套）。 */
export const MEDIA_GEN_RANGES = {
  videoTimeoutSeconds: { min: 5, max: 1800 },
  maxFileMb: { min: 1, max: 200 },
  count: { min: 1, max: 4 },
  seconds: { min: 1, max: 30 },
} as const

/** 出厂配置。 */
export function defaultMediaGenConfig(): MediaGenConfig {
  return {
    enabled: false,
    services: [],
    defaultImage: '',
    defaultVideo: '',
    videoTimeoutSeconds: 300,
    maxFileMb: 200,
    feedBackToModel: false,
  }
}

/** 取一个字符串字段：不是字符串或只有空白时给空串。 */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 取一个布尔字段：只有 `true` / `'true'` 算开，其余（含缺失）用调用方给的缺省。 */
function flagOf(value: unknown, fallback: boolean): boolean {
  return value === undefined ? fallback : value === true || value === 'true'
}

/**
 * 服务表归一：丢掉不是对象的行、没有名字的行、重名的行（保留第一条）。
 *
 * 除 `name` / `protocol` / `baseUrl` / `model` 以外的键全部原样收进 `options`——
 * 这是 `async-template` 这类协议能工作的前提（见文件头）。
 */
export function parseServices(raw: unknown): MediaGenServiceConfig[] {
  if (!Array.isArray(raw)) return []
  const out: MediaGenServiceConfig[] = []
  const seen = new Set<string>()
  for (const row of raw) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const record = row as Record<string, unknown>
    const name = textOf(record['name'])
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    const options: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record)) {
      if (key === 'name' || key === 'protocol' || key === 'baseUrl' || key === 'model') continue
      options[key] = value
    }
    out.push({
      name,
      protocol: textOf(record['protocol']),
      baseUrl: textOf(record['baseUrl']),
      model: textOf(record['model']),
      options,
    })
  }
  return out
}

/** 服务表 → 设置页 `rows` 控件的值（只带四列）。 */
export function servicesToRows(services: readonly MediaGenServiceConfig[]): Record<string, string>[] {
  return services.map((service) => ({
    name: service.name,
    protocol: service.protocol,
    baseUrl: service.baseUrl,
    model: service.model,
  }))
}

/** 服务表 → 可写回 `plugins.json` 的形状（四列 + 协议私有配置）。 */
export function serializeServices(services: readonly MediaGenServiceConfig[]): Record<string, unknown>[] {
  return services.map((service) => ({
    name: service.name,
    protocol: service.protocol,
    baseUrl: service.baseUrl,
    model: service.model,
    ...service.options,
  }))
}

/**
 * 设置页保存服务表：把 `rows` 控件给的四列并回旧配置。
 *
 * 为什么不能直接用新行覆盖：行里没有 `options`，直接覆盖会把用户手写的
 * `async-template` 模板冲掉——而设置页只改了个 BaseURL 就丢模板，属于最难查的那类故障。
 * 合并键是服务名：改了名等于换了一个服务，旧配置不跟过去（改名时应当重新配模板）。
 */
export function mergeServiceRows(
  rows: unknown,
  previous: readonly MediaGenServiceConfig[],
): MediaGenServiceConfig[] {
  const byName = new Map(previous.map((service) => [service.name, service]))
  return parseServices(rows).map((service) => {
    const old = byName.get(service.name)
    return old === undefined ? service : { ...service, options: old.options }
  })
}

/** 读配置：区间外的值夹回来，类型不对就用默认值。 */
export function readMediaGenConfig(passed?: unknown): MediaGenConfig {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const defaults = defaultMediaGenConfig()
  return {
    enabled: flagOf(raw['enabled'], defaults.enabled),
    services: parseServices(raw['services']),
    defaultImage: textOf(raw['defaultImage']),
    defaultVideo: textOf(raw['defaultVideo']),
    videoTimeoutSeconds: clampIntIn(
      raw['videoTimeoutSeconds'],
      MEDIA_GEN_RANGES.videoTimeoutSeconds,
      defaults.videoTimeoutSeconds,
    ),
    maxFileMb: clampIntIn(raw['maxFileMb'], MEDIA_GEN_RANGES.maxFileMb, defaults.maxFileMb),
    feedBackToModel: flagOf(raw['feedBackToModel'], defaults.feedBackToModel),
  }
}

/** 非密钥配置的持久化出口（服务表、默认服务、超时、上限、回喂开关都走它）。 */
export function writeMediaGenConfig(patch: Record<string, unknown>): void {
  writePluginConfig(CONFIG_KEY, patch)
}

/**
 * 按名字找服务；不传名字时返回该类别里服务表的第一个。
 *
 * 只做「表内查找」，不判协议是否存在（那是注册表的事，见 `tools.ts`）。
 */
export function findService(
  services: readonly MediaGenServiceConfig[],
  name: string,
): MediaGenServiceConfig | undefined {
  return services.find((service) => service.name === name)
}
