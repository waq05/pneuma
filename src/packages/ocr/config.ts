/**
 * OCR 识图的配置归一：默认引擎、回落顺序、识别语言、云服务表。
 *
 * 配置落在 `~/.dsc/plugins.json` 里 `file: 'ocr'` 那一项的 `config` 下；读取每次现读，
 * 保存后下一次调用与下一次打开设置页都看到新值（不重启宿主）。
 *
 * 密钥不在这里：AccessKeyId / AccessKeySecret 由 `settings.ts` 通过 `writeProviderKey`
 * 写进凭据库，配置里只留服务名与 BaseURL，`values()` 永远不回显密钥。
 *
 * @module @pneuma/ocr/config
 */
import { createHash } from 'node:crypto'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'

/** 配置键（`~/.dsc/plugins.json` 条目树里 `file` 等于这个名字那一项的 `config`）。 */
export const CONFIG_KEY = 'ocr'

/** 内置引擎 id（第三方引擎可以注册别的 id；这三个是设置页下拉的底座）。 */
export const BUILTIN_ENGINE_IDS = ['vision', 'windows', 'cloud'] as const

/** 识别语言（云引擎首版不认这一项，见 README）。 */
export type OcrLang = 'auto' | 'chi_sim' | 'eng'

/** 可选语言清单（顺序就是设置页下拉的顺序）。 */
export const OCR_LANGS: readonly OcrLang[] = ['auto', 'chi_sim', 'eng']

/** 云 OCR 服务表的一行（`rows` 控件的一格）。 */
export interface CloudServiceRow {
  /** 服务名：只做标识与凭据 ref 的推导，要求 ASCII 字母数字下划线。 */
  name: string
  /** 协议：首版只接阿里云读光。 */
  protocol: string
  /** 服务端点；留空用 {@link ALIYUN_OCR_ENDPOINT}。 */
  baseUrl: string
}

/** 归一后的整份配置。 */
export interface OcrConfig {
  /** 总开关：关着时 `ocr_image` 只回一句指路，不读图、不联网（附录 C 的缺省是关）。 */
  enabled: boolean
  /** 先试哪个引擎。 */
  defaultEngine: string
  /** 回落顺序原文（逗号分隔，按序回落）。 */
  fallbackOrder: string
  /** 识别语言。 */
  lang: OcrLang
  /** 云服务表（可能含刚点「加一行」还没填名字的空行，引擎只认非空行）。 */
  cloudServices: CloudServiceRow[]
}

/** 阿里云读光 OCR 的默认端点（官方文档：RPC 风格，Action=RecognizeGeneral）。 */
export const ALIYUN_OCR_ENDPOINT = 'https://ocr-api.cn-hangzhou.aliyuncs.com'

/** 阿里云读光 OCR 的协议 id（服务表 `protocol` 列）。 */
export const ALIYUN_OCR_PROTOCOL = 'aliyun'

/** 缺省配置：总开关关、默认视觉模型、回落 Windows 本地（与设计附录 C 一致）。 */
export const DEFAULT_OCR_CONFIG: OcrConfig = {
  enabled: false,
  defaultEngine: 'vision',
  fallbackOrder: 'vision,windows',
  lang: 'auto',
  cloudServices: [],
}

/** 布尔归一：只认 true / 'true'，其余一律 false。 */
function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback
  return value === true || value === 'true'
}

/** 语言归一：认不出的值退回 auto（不因为一个错值让整个工具不可用）。 */
export function normalizeLang(value: unknown): OcrLang {
  return typeof value === 'string' && (OCR_LANGS as readonly string[]).includes(value) ? (value as OcrLang) : 'auto'
}

/**
 * 把「回落顺序」文本拆成 id 清单。
 *
 * 中英文逗号、空格都当分隔符：用户从文档里复制「vision, windows」时带空格是常态。
 */
export function parseEngineList(text: unknown): string[] {
  if (typeof text !== 'string') return []
  return text
    .split(/[,，\s]+/)
    .map((id) => id.trim().toLowerCase())
    .filter((id) => id !== '')
}

/** 服务行归一：单元格统一成字符串，结尾斜杠去掉，协议小写。 */
function readRow(raw: unknown): CloudServiceRow | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  const cell = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  const protocol = cell(row.protocol).toLowerCase()
  return {
    name: cell(row.name),
    protocol: protocol === '' ? ALIYUN_OCR_PROTOCOL : protocol,
    baseUrl: cell(row.baseUrl).replace(/\/+$/, ''),
  }
}

/** 云服务表归一：非对象行直接丢，空行保留（设置页刚点的「加一行」不能凭空消失）。 */
export function readCloudServices(raw: unknown): CloudServiceRow[] {
  if (!Array.isArray(raw)) return []
  const rows: CloudServiceRow[] = []
  for (const entry of raw) {
    const row = readRow(entry)
    if (row !== null) rows.push(row)
  }
  return rows
}

/** 读配置：缺项用缺省，错类型退回缺省；不因为配置写坏让插件起不来。 */
export function readOcrConfig(passed?: unknown): OcrConfig {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  const defaultEngine = typeof raw.defaultEngine === 'string' ? raw.defaultEngine.trim().toLowerCase() : ''
  const fallbackOrder = typeof raw.fallbackOrder === 'string' ? raw.fallbackOrder : DEFAULT_OCR_CONFIG.fallbackOrder
  return {
    enabled: flag(raw.enabled, DEFAULT_OCR_CONFIG.enabled),
    defaultEngine: defaultEngine === '' ? DEFAULT_OCR_CONFIG.defaultEngine : defaultEngine,
    fallbackOrder,
    lang: normalizeLang(raw.lang),
    cloudServices: readCloudServices(raw.cloudServices),
  }
}

/**
 * 服务名 → 两个凭据 ref。
 *
 * 设置页的字段 key 是 `key:<服务名>:id` / `key:<服务名>:secret`，真正落盘的名字在这里推：
 * `OCR_<服务名大写>_ACCESS_KEY_ID` / `OCR_<服务名大写>_ACCESS_KEY_SECRET`。
 * 服务名限定 ASCII 字母数字与 `_ . -`（设置页保存时校验），所以推出来的名字一定能当环境变量名，
 * 用户也可以用同名环境变量临时覆盖凭据库。
 */
export function credentialRefs(serviceName: string): { idRef: string; secretRef: string } {
  const base = serviceName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const suffix = base === '' ? createHash('sha1').update(serviceName).digest('hex').slice(0, 8).toUpperCase() : base
  return { idRef: `OCR_${suffix}_ACCESS_KEY_ID`, secretRef: `OCR_${suffix}_ACCESS_KEY_SECRET` }
}

/** 设置页「密钥字段」的 key：名称为空的行不生成字段。 */
export function keyFieldId(serviceName: string): string {
  return `key:${serviceName}:id`
}

/** 设置页「密钥字段」的 key：AccessKeySecret 那一栏。 */
export function keyFieldSecret(serviceName: string): string {
  return `key:${serviceName}:secret`
}

/** 设置页「只读状态」字段的 key。 */
export function keyFieldStatus(serviceName: string): string {
  return `fact:${serviceName}`
}

/**
 * 从 `key:<服务名>:<id|secret>` 这种字段 key 里拆出服务名与哪一半。
 * @returns 拆不出来给 null（不是密钥字段）。
 */
export function parseKeyField(key: string): { service: string; half: 'id' | 'secret' } | null {
  if (!key.startsWith('key:')) return null
  const parts = key.split(':')
  if (parts.length !== 3) return null
  const service = parts[1] ?? ''
  const half = parts[2]
  if (service === '' || (half !== 'id' && half !== 'secret')) return null
  return { service, half }
}

/** 云服务这一行的有效端点：用户填了就用用户的（带不带斜杠都行），没填用官方默认。 */
export function endpointOf(row: CloudServiceRow): string {
  return row.baseUrl === '' ? ALIYUN_OCR_ENDPOINT : row.baseUrl
}

/** 云服务表里第一个填了名字、协议是阿里云的行（引擎只用一个服务）。 */
export function activeCloudService(config: OcrConfig): CloudServiceRow | null {
  for (const row of config.cloudServices) {
    if (row.name === '' || row.protocol !== ALIYUN_OCR_PROTOCOL) continue
    return row
  }
  return null
}
