/**
 * 设置分区 `media-gen`：服务表、每个服务的只写密钥、默认服务、超时、上限、回喂开关与
 * 「测试连接」。
 *
 * ## 密钥的规矩（最重要的一条）
 *
 * 每个服务一个 `text` 字段，key 形如 `key:<服务名>`。它**只写不读**：
 *
 * - `values()` 里这些 key 永远返回空串——界面拿不到真值，也就不会在设置页回显；
 * - `save()` 走 `writeCredential`（内部是 `writeProviderKey`），落 `~/.dsc/credentials.yaml`；
 * - 旁边一个 `fact` 行显示「已配置 / 未配置」，值由 `values()` 现算（读凭据库，不读明文）；
 * - 非密钥配置才走 `writePluginConfig` 进 `~/.dsc/plugins.json`。
 *
 * 为什么这么分：`plugins.json` 是给用户直接看 / 手改的普通配置，把 key 写进去等于把它
 * 放进备份、日志与截图里；凭据库本来就是干这个的（`src/core/config-store.ts:309`）。
 *
 * ## 服务表与服务密钥字段按服务名对齐
 *
 * `rows` 控件只存四列文本，服务名是唯一的键。保存服务表时按名字合并旧配置（保留
 * `async-template` 之类手写的模板字段），改名等于换一个服务（旧密钥留在凭据库里但不再
 * 对应任何服务，这是可接受的：删除服务时不该顺手删用户的凭据）。
 *
 * @module dsc/plugins/media-gen/settings
 */
import { clampInt } from '@pneuma/runtime/core/clamp.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import type { SettingsField, SettingsMutationOk, SettingsValue, SettingsValues } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import type { AdapterRegistry, MediaGenAdapter } from './adapters.js'
import { adapterContextOf } from './adapters.js'
import type { MediaGenConfig, MediaGenServiceConfig, MediaKind } from './config.js'
import {
  MEDIA_GEN_RANGES,
  findService,
  mergeServiceRows,
  serializeServices,
  servicesToRows,
  writeMediaGenConfig,
} from './config.js'
import { credentialConfigured, readCredential, serviceKeyRef, writeCredential } from './credentials.js'

/**
 * 设置面文案的取词器：语言来自 `config.yaml` 的 `language:`，字典是本包的
 * `locale/ui.zh.json` / `ui.en.json`（与界面半用同一份文件、同一条判定）。
 */
const t = hostT(import.meta.dirname)

/** 设置分区的运行期依赖。 */
export interface SettingsDeps {
  /** 现读配置。 */
  config(): MediaGenConfig
  /** 协议注册表：服务表里的协议下拉与「测试连接」都从它取。 */
  adapters: AdapterRegistry
}

/** 「未选择」的默认服务选项值（空串 = 用该类别第一个服务）。 */
const NO_DEFAULT = ''

/** 协议下拉的选项：注册表里已注册的全部协议（内置 + 第三方）。 */
function protocolOptions(adapters: AdapterRegistry): { value: string; label: string }[] {
  return adapters.list().map((adapter) => ({ value: adapter.id, label: adapter.label }))
}

/** 某个类别的服务名清单（默认服务下拉用）。 */
function serviceOptions(config: MediaGenConfig, adapters: AdapterRegistry, kind: MediaKind): { value: string; label: string }[] {
  return config.services
    .filter((service) => adapters.get(service.protocol)?.kind === kind)
    .map((service) => ({ value: service.name, label: service.name }))
}

/** 某个服务的密钥字段（只写不读）。 */
function keyFieldOf(service: MediaGenServiceConfig): SettingsField {
  return {
    type: 'text',
    key: `key:${service.name}`,
    label: t('field.key.label', { service: service.name }),
    placeholder: t('field.key.placeholder'),
    help: t('field.key.help', { ref: serviceKeyRef(service.name) }),
  }
}

/** 某个服务的密钥状态事实行。 */
function keyStateFieldOf(service: MediaGenServiceConfig): SettingsField {
  return {
    type: 'fact',
    key: `keyState:${service.name}`,
    label: t('field.keyState.label', { service: service.name }),
  }
}

/** 一个非密钥数字字段：区间与缺省都由 `MEDIA_GEN_RANGES` 给。 */
function numberFieldOf(
  key: 'videoTimeoutSeconds' | 'maxFileMb',
  label: string,
  help: string,
): SettingsField {
  const range = MEDIA_GEN_RANGES[key]
  return { type: 'number', key, label, min: range.min, max: range.max, step: 1, help }
}

/** 拼一个默认服务下拉：第一项是「不指定」。 */
function defaultServiceFieldOf(
  key: 'defaultImage' | 'defaultVideo',
  label: string,
  noneLabel: string,
  help: string,
  options: { value: string; label: string }[],
): SettingsField {
  return {
    type: 'select',
    key,
    label,
    options: [{ value: NO_DEFAULT, label: noneLabel }, ...options],
    help,
  }
}

/**
 * 拼出设置分区。
 *
 * `fields()` 每次打开分区都现算：服务表里加了服务，下面就会立刻多出它的密钥与状态两行，
 * 不需要重启宿主。字段顺序固定为：总开关 → 服务表 → 每个服务的密钥/状态 → 默认服务 →
 * 视频超时 → 单文件上限 → 回喂开关 → 测试连接。
 */
export function buildMediaGenSection(deps: SettingsDeps): SettingsSectionSpec {
  const current = (): MediaGenConfig => deps.config()

  const fields = (): SettingsField[] => {
    const config = current()
    const adapters = deps.adapters
    return [
      {
        type: 'switch',
        key: 'enabled',
        label: t('field.enabled.label'),
        help: t('field.enabled.help'),
      },
      {
        type: 'rows',
        key: 'services',
        label: t('field.services.label'),
        help: t('field.services.help'),
        columns: [
          { key: 'name', label: t('field.services.name.label'), type: 'text', placeholder: t('field.services.name.placeholder') },
          { key: 'protocol', label: t('field.services.protocol.label'), type: 'select', options: protocolOptions(adapters) },
          { key: 'baseUrl', label: t('field.services.baseUrl.label'), type: 'text', placeholder: t('field.services.baseUrl.placeholder') },
          { key: 'model', label: t('field.services.model.label'), type: 'text', placeholder: t('field.services.model.placeholder') },
        ],
      },
      ...config.services.flatMap((service) => [keyFieldOf(service), keyStateFieldOf(service)]),
      defaultServiceFieldOf(
        'defaultImage',
        t('field.defaultImage.label'),
        t('field.defaultImage.none'),
        t('field.defaultImage.help'),
        serviceOptions(config, adapters, 'image'),
      ),
      defaultServiceFieldOf(
        'defaultVideo',
        t('field.defaultVideo.label'),
        t('field.defaultVideo.none'),
        t('field.defaultVideo.help'),
        serviceOptions(config, adapters, 'video'),
      ),
      numberFieldOf('videoTimeoutSeconds', t('field.videoTimeoutSeconds.label'), t('field.videoTimeoutSeconds.help')),
      numberFieldOf('maxFileMb', t('field.maxFileMb.label'), t('field.maxFileMb.help')),
      {
        type: 'switch',
        key: 'feedBackToModel',
        label: t('field.feedBackToModel.label'),
        help: t('field.feedBackToModel.help'),
      },
      {
        type: 'button',
        action: 'test',
        label: t('field.test.label'),
        style: 'ghost',
        help: t('field.test.help'),
      },
    ]
  }

  const values = (): SettingsValues => {
    const config = current()
    const result: SettingsValues = {
      enabled: config.enabled,
      services: servicesToRows(config.services),
      defaultImage: config.defaultImage,
      defaultVideo: config.defaultVideo,
      videoTimeoutSeconds: config.videoTimeoutSeconds,
      maxFileMb: config.maxFileMb,
      feedBackToModel: config.feedBackToModel,
    }
    for (const service of config.services) {
      // 只写不读：值永远是空串，真值只在凭据库里。
      result[`key:${service.name}`] = ''
      result[`keyState:${service.name}`] = credentialConfigured(service.name)
        ? t('state.keyConfigured')
        : t('state.keyMissing')
    }
    return result
  }

  /** 服务表保存：合并旧配置、校验服务名、顺手清掉指向已删服务的默认值。 */
  const saveServices = (value: unknown): string | void => {
    const config = current()
    const rows = Array.isArray(value) ? value : []
    const named = rows.filter(
      (row) => row !== null && typeof row === 'object' && !Array.isArray(row) && String((row as Record<string, unknown>)['name'] ?? '').trim() !== '',
    )
    const merged = mergeServiceRows(rows, config.services)
    // 有行却一行都没解析出来（名称全空）要报错，不能静默把服务表清空。
    if (rows.length > 0 && merged.length === 0) return t('save.servicesInvalid')
    if (merged.length !== named.length) return t('save.servicesInvalid')
    const patch: Record<string, unknown> = { services: serializeServices(merged) }
    if (config.defaultImage !== '' && findService(merged, config.defaultImage) === undefined) patch['defaultImage'] = ''
    if (config.defaultVideo !== '' && findService(merged, config.defaultVideo) === undefined) patch['defaultVideo'] = ''
    writeMediaGenConfig(patch)
  }

  /** 默认服务保存：空串 = 用该类别第一个；非空必须是同类别的服务。 */
  const saveDefault = (key: 'defaultImage' | 'defaultVideo', value: string, kind: MediaKind): string | void => {
    const config = current()
    const name = value.trim()
    if (name === '') {
      writeMediaGenConfig({ [key]: '' })
      return
    }
    const service = findService(config.services, name)
    if (service === undefined) return t('save.unknownService', { service: name })
    const adapter: MediaGenAdapter | undefined = deps.adapters.get(service.protocol)
    if (adapter === undefined || adapter.kind !== kind) {
      return kind === 'image' ? t('save.notImageService', { service: name }) : t('save.notVideoService', { service: name })
    }
    writeMediaGenConfig({ [key]: name })
  }

  /** 密钥保存：写凭据库，返回 writeProviderKey 的说明（不含密钥值）。 */
  const saveKey = (key: string, value: string): SettingsMutationOk | string | void => {
    const name = key.slice('key:'.length)
    const config = current()
    if (findService(config.services, name) === undefined) {
      return t('save.unknownService', { service: name })
    }
    // 成功时返回 SettingsMutationOk：界面会在控件下方显示这句说明（不含密钥值）。
    return { notice: writeCredential(name, value) }
  }

  /** 一个服务的「测试连接」；没有 test 的协议给一句说明而不是假报成功。 */
  const testOne = async (service: MediaGenServiceConfig): Promise<string> => {
    const adapter = deps.adapters.get(service.protocol)
    if (adapter === undefined) return t('action.testProtocolMissing', { protocol: service.protocol })
    if (adapter.test === undefined) return t('action.testUnsupported', { protocol: adapter.id })
    const apiKey = readCredential(service.name)
    if (apiKey === '' && service.options['allowEmptyApiKey'] !== true) {
      throw new Error(t('action.testNoKey'))
    }
    const config = current()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(t('action.testTimeout'))), 20_000)
    try {
      const message = await adapter.test(adapterContextOf(service, config, apiKey, controller.signal))
      return t('action.testResult', { service: service.name, message })
    } finally {
      clearTimeout(timer)
    }
  }

  /** 测试目标：两个默认服务；没设默认就用该类别第一个（与工具选服务口径一致）。 */
  const testTargets = (config: MediaGenConfig): MediaGenServiceConfig[] => {
    const names = new Set<string>()
    const pick = (kind: MediaKind, preferred: string): void => {
      const service =
        preferred === ''
          ? config.services.find((entry) => deps.adapters.get(entry.protocol)?.kind === kind)
          : findService(config.services, preferred)
      if (service !== undefined) names.add(service.name)
    }
    pick('image', config.defaultImage)
    pick('video', config.defaultVideo)
    return [...names].map((name) => findService(config.services, name)).filter(
      (service): service is MediaGenServiceConfig => service !== undefined,
    )
  }

  const action = async (name: string): Promise<string | void> => {
    if (name !== 'test') return t('action.unknownName', { name })
    const config = current()
    if (!config.enabled) return t('action.testDisabled')
    const targets = testTargets(config)
    if (targets.length === 0) return t('action.testNoService')
    const results: string[] = []
    const problems: string[] = []
    for (const service of targets) {
      try {
        results.push(await testOne(service))
      } catch (error) {
        problems.push(t('action.testFailed', { service: service.name, error: errText(error) }))
      }
    }
    if (problems.length > 0) throw new Error(problems.join('\n'))
    return results.join('\n')
  }

  const save = (key: string, value: SettingsValue): SettingsMutationOk | string | void => {
    if (key === 'enabled') {
      writeMediaGenConfig({ enabled: value === true || value === 'true' })
      return
    }
    if (key === 'services') {
      return saveServices(value)
    }
    if (key.startsWith('key:')) {
      return saveKey(key, String(value))
    }
    if (key === 'defaultImage') {
      return saveDefault('defaultImage', String(value), 'image')
    }
    if (key === 'defaultVideo') {
      return saveDefault('defaultVideo', String(value), 'video')
    }
    if (key === 'videoTimeoutSeconds' || key === 'maxFileMb') {
      const num = Number(value)
      if (!Number.isFinite(num)) return t('save.notNumber')
      const range = MEDIA_GEN_RANGES[key]
      writeMediaGenConfig({ [key]: clampInt(num, range.min, range.max, range.max) })
      return
    }
    if (key === 'feedBackToModel') {
      writeMediaGenConfig({ feedBackToModel: value === true || value === 'true' })
      return
    }
    return t('save.unknownKey', { key })
  }

  return {
    id: 'media-gen',
    title: t('section.title'),
    subtitle: t('section.subtitle'),
    order: 12,
    fields,
    values,
    save,
    action,
  }
}
