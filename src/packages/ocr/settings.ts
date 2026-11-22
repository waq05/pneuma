/**
 * 设置分区 `ocr`（进桌面端设置页，order 13）：默认引擎、回落顺序、语言、云服务表与密钥。
 *
 * 三条硬边界：
 *   - 云服务的 AccessKeyId / AccessKeySecret 是**只写不读**：`values()` 里永远不出现这两个 key，
 *     所以界面每次打开都是空输入框；旁边用一行 `fact` 显示「已配置 / 未配置」。
 *   - 写密钥走 `writeProviderKey`（进 `~/.dsc/credentials.yaml`，mode 600），读走
 *     `resolveCredentialRef`（环境变量优先）；值不进 `plugins.json`、不进会话日志。
 *   - 其它配置（引擎/语言/服务表）走 `writePluginConfig`，保存后下一次调用与下一次打开
 *     设置页都看到新值，不必重启宿主。
 *
 * @module @pneuma/ocr/settings
 */
import { resolveCredentialRef } from '@pneuma/runtime/core/config.js'
import { writeProviderKey } from '@pneuma/runtime/core/config-store.js'
import { writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import {
  ALIYUN_OCR_PROTOCOL,
  BUILTIN_ENGINE_IDS,
  CONFIG_KEY,
  credentialRefs,
  keyFieldId,
  keyFieldSecret,
  keyFieldStatus,
  normalizeLang,
  OCR_LANGS,
  parseEngineList,
  parseKeyField,
  readCloudServices,
  type OcrConfig,
  type OcrLang,
} from './config.js'
import { buildEngineChain, type EngineRegistry } from './engines.js'
import { errText } from '@pneuma/runtime/core/err-text.js'

/** 设置面文案的取词器（字典是本包的 `locale/ui.zh.json` / `ui.en.json`）。 */
const t = hostT(import.meta.dirname)

/** 服务名允许的字符：只放 ASCII，保证推出来的凭据 ref 能当环境变量名。 */
const SERVICE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/

/** 造设置分区的依赖。 */
export interface OcrSectionDeps {
  /** 现读配置。 */
  getConfig: () => OcrConfig
  /** 引擎注册表（下拉的数据源 = 内置 + 第三方）。 */
  registry: EngineRegistry
  /** 写非密钥配置（缺省 `writePluginConfig`；测试可注入）。 */
  saveConfig?: (patch: Record<string, unknown>) => void
  /** 写凭据（缺省 `writeProviderKey`；测试可注入）。 */
  writeKey?: (ref: string, value: string | null) => string
  /** 读凭据（缺省 `resolveCredentialRef`；测试可注入）。 */
  getCredential?: (ref: string) => string
}

/** 当前注册的引擎 id 串（报错文案用）。 */
function engineListText(registry: EngineRegistry): string {
  const ids = registry.list().map((engine) => engine.id)
  return ids.length === 0 ? '（还没有注册任何引擎）' : ids.join(' / ')
}

/** 语言下拉的显示名（写死分支而不是拼 key：界面文案闸只认静态 `t('…')` 调用）。 */
function langLabel(lang: OcrLang): string {
  if (lang === 'chi_sim') return t('lang.chi_sim')
  if (lang === 'eng') return t('lang.eng')
  return t('lang.auto')
}

/** 一个云服务两把密钥的状态行（只给「已配置 / 未配置」，永远不带值）。 */
function statusText(serviceName: string, getCredential: (ref: string) => string): string {
  const refs = credentialRefs(serviceName)
  return t('fact.pair', {
    id: getCredential(refs.idRef) === '' ? t('fact.no') : t('fact.yes'),
    secret: getCredential(refs.secretRef) === '' ? t('fact.no') : t('fact.yes'),
  })
}

/** 建 `ocr` 设置分区。 */
export function createOcrSection(deps: OcrSectionDeps): SettingsSectionSpec {
  const saveConfig = deps.saveConfig ?? ((patch: Record<string, unknown>): void => {
    writePluginConfig(CONFIG_KEY, patch)
  })
  const writeKey = deps.writeKey ?? writeProviderKey
  const getCredential = deps.getCredential ?? resolveCredentialRef

  /** 引擎下拉的选项：注册表顺序；当前值不在表里时补一条，免得下拉显示空白。 */
  const engineOptions = (config: OcrConfig): { value: string; label: string }[] => {
    const options = deps.registry.list().map((engine) => ({ value: engine.id, label: engine.label }))
    if (!options.some((option) => option.value === config.defaultEngine)) {
      options.unshift({ value: config.defaultEngine, label: t('engine.unknown', { id: config.defaultEngine }) })
    }
    return options
  }

  /** 每个云服务的两个密钥输入 + 一行状态；名称为空的行不出字段（界面刚点「加一行」时）。 */
  const serviceFields = (config: OcrConfig): SettingsField[] => {
    const fields: SettingsField[] = []
    for (const row of config.cloudServices) {
      if (row.name === '') continue
      fields.push({
        type: 'text',
        key: keyFieldId(row.name),
        label: t('field.accessKeyId.label', { service: row.name }),
        placeholder: t('field.key.placeholder'),
        mono: true,
        help: t('field.accessKeyId.help'),
      })
      fields.push({
        type: 'text',
        key: keyFieldSecret(row.name),
        label: t('field.accessKeySecret.label', { service: row.name }),
        placeholder: t('field.key.placeholder'),
        mono: true,
        help: t('field.accessKeySecret.help'),
      })
      fields.push({
        type: 'fact',
        key: keyFieldStatus(row.name),
        label: t('field.keyStatus.label', { service: row.name }),
        help: t('field.keyStatus.help'),
      })
    }
    return fields
  }

  const fields = (): SettingsField[] => {
    const config = deps.getConfig()
    return [
      { type: 'switch', key: 'enabled', label: t('field.enabled.label'), help: t('field.enabled.help') },
      {
        type: 'select',
        key: 'defaultEngine',
        label: t('field.defaultEngine.label'),
        options: engineOptions(config),
        help: t('field.defaultEngine.help'),
      },
      {
        type: 'text',
        key: 'fallbackOrder',
        label: t('field.fallbackOrder.label'),
        placeholder: t('field.fallbackOrder.placeholder'),
        mono: true,
        help: t('field.fallbackOrder.help'),
      },
      {
        type: 'select',
        key: 'lang',
        label: t('field.lang.label'),
        options: OCR_LANGS.map((lang) => ({ value: lang, label: langLabel(lang) })),
        help: t('field.lang.help'),
      },
      {
        type: 'rows',
        key: 'cloudServices',
        label: t('field.cloudServices.label'),
        columns: [
          { key: 'name', label: t('column.name.label'), type: 'text', placeholder: t('column.name.placeholder') },
          {
            key: 'protocol',
            label: t('column.protocol.label'),
            type: 'select',
            options: [{ value: ALIYUN_OCR_PROTOCOL, label: t('protocol.aliyun') }],
          },
          {
            key: 'baseUrl',
            label: t('column.baseUrl.label'),
            type: 'text',
            placeholder: t('column.baseUrl.placeholder'),
            optional: true,
          },
        ],
        help: t('field.cloudServices.help'),
      },
      ...serviceFields(config),
      { type: 'button', action: 'test', label: t('field.test.label'), style: 'ghost', help: t('field.test.help') },
    ]
  }

  const values = (): SettingsValues => {
    const config = deps.getConfig()
    const out: SettingsValues = {
      enabled: config.enabled,
      defaultEngine: config.defaultEngine,
      fallbackOrder: config.fallbackOrder,
      lang: config.lang,
      cloudServices: config.cloudServices.map((row) => ({
        name: row.name,
        protocol: row.protocol,
        baseUrl: row.baseUrl,
      })),
    }
    // 只读状态行；密钥字段（key:<服务名>:id / :secret）**故意不出现**——values 里没有它，
    // 界面就永远画空输入框，不会把已存的密钥回显出来。
    for (const row of config.cloudServices) {
      if (row.name === '') continue
      out[keyFieldStatus(row.name)] = statusText(row.name, getCredential)
    }
    return out
  }

  /** 保存云服务表：允许空行（刚点「加一行」），非空行校验名字、协议与 BaseURL。 */
  const saveCloudServices = (value: unknown): string | void => {
    const rows = readCloudServices(value)
    const seen = new Set<string>()
    for (const row of rows) {
      if (row.name === '') continue
      if (!SERVICE_NAME_PATTERN.test(row.name)) return t('save.badServiceName', { name: row.name })
      if (seen.has(row.name.toLowerCase())) return t('save.duplicateService', { name: row.name })
      seen.add(row.name.toLowerCase())
      if (row.protocol !== ALIYUN_OCR_PROTOCOL) return t('save.badProtocol', { protocol: row.protocol })
      if (row.baseUrl !== '' && !/^https?:\/\//i.test(row.baseUrl)) return t('save.badBaseUrl', { name: row.name })
    }
    saveConfig({ cloudServices: rows })
  }

  /** 保存某个云服务的某一半密钥（空串 = 清除）。 */
  const saveKeyField = (service: string, half: 'id' | 'secret', value: unknown): string | void => {
    const config = deps.getConfig()
    if (!config.cloudServices.some((row) => row.name === service)) return t('save.unknownService', { name: service })
    const refs = credentialRefs(service)
    const text = String(value ?? '').trim()
    const ref = half === 'id' ? refs.idRef : refs.secretRef
    writeKey(ref, text === '' ? null : text)
  }

  /**
   * 「测试」按钮：只探可用性，不读图（读图要用户自己指一张，设置页拿不到）。
   * 返回多行文字，界面显示在控件下面。
   */
  const testEngines = async (): Promise<string> => {
    const config = deps.getConfig()
    const chain = buildEngineChain(config.defaultEngine, config.fallbackOrder)
    if (chain.length === 0) return t('action.testEmpty')
    const lines: string[] = []
    for (const id of chain) {
      const engine = deps.registry.get(id)
      if (engine === undefined) {
        lines.push(t('action.testMissing', { engine: id }))
        continue
      }
      let usable = false
      try {
        usable = await engine.available()
      } catch (error: unknown) {
        lines.push(t('action.testUnavailable', { engine: engine.label, reason: errText(error) }))
        continue
      }
      if (usable) {
        lines.push(t('action.testOk', { engine: engine.label }))
        continue
      }
      let reason = t('action.testNoReason')
      if (engine.unavailableReason !== undefined) {
        try {
          reason = await engine.unavailableReason()
        } catch (error: unknown) {
          reason = errText(error)
        }
      }
      lines.push(t('action.testUnavailable', { engine: engine.label, reason }))
    }
    return `${t('action.testHead')}\n${lines.join('\n')}`
  }

  return {
    id: CONFIG_KEY,
    title: t('section.title'),
    subtitle: t('section.subtitle'),
    order: 13,
    fields,
    values,
    save(key, value): string | void {
      switch (key) {
        case 'enabled':
          saveConfig({ enabled: value === true || value === 'true' })
          return
        case 'defaultEngine': {
          const id = String(value ?? '').trim().toLowerCase()
          if (id === '' || deps.registry.get(id) === undefined) {
            return t('save.unknownEngine', { engines: engineListText(deps.registry) })
          }
          saveConfig({ defaultEngine: id })
          return
        }
        case 'fallbackOrder': {
          const ids = parseEngineList(value)
          const unknown = ids.filter((id) => deps.registry.get(id) === undefined)
          if (unknown.length > 0) {
            return t('save.badFallback', { engine: unknown.join('、'), engines: engineListText(deps.registry) })
          }
          saveConfig({ fallbackOrder: ids.join(',') })
          return
        }
        case 'lang': {
          const lang = String(value ?? '')
          if (!(OCR_LANGS as readonly string[]).includes(lang)) return t('save.badLang')
          saveConfig({ lang: normalizeLang(lang) })
          return
        }
        case 'cloudServices':
          return saveCloudServices(value)
        default: {
          const keyField = parseKeyField(key)
          if (keyField === null) return t('save.unknownKey', { key })
          return saveKeyField(keyField.service, keyField.half, value)
        }
      }
    },
    async action(name): Promise<string | void> {
      if (name !== 'test') return t('action.unknownName', { name })
      return await testEngines()
    },
  }
}

/** 内置三个引擎的 id（README 与测试对照用；第三方可以注册更多）。 */
export const OCR_ENGINE_IDS = BUILTIN_ENGINE_IDS
