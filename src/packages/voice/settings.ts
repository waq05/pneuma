/**
 * 设置分区 `voice`（进桌面端设置页，order 15）：麦克风、转写模型、识别语言、单次上限。
 *
 * ## 为什么麦克风这一行是一颗下拉，而选项由壳来填
 *
 * 设备清单只存在于页面里（`navigator.mediaDevices.enumerateDevices()`），宿主的 Node
 * 环境根本枚举不到。所以这里只声明一行下拉和「系统默认」那一项，真正的选项由壳在渲染
 * 这一行时现枚举填进去（`ui-settings` 的 voice-device）。宿主唯一知道的是**用户选了哪个
 * 设备名**——它落在 `plugins.json` 里，录音时再交回页面。
 *
 * ## 为什么不给「试一下」留宿主动作
 *
 * 试音要开麦克风、要采电平，两件事都只能在页面里做。壳认得这一行就自己画按钮，宿主的
 * `action()` 里没有对应名字——第三方宿主拿到这个分区也不会画出一颗点不动的按钮。
 *
 * @module @pneuma/voice/settings
 */
import { writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import { VOICE_DEEPSEEK_MAX_SECONDS } from '@pneuma/runtime/core/voice.js'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import {
  CONFIG_KEY,
  DEEPSEEK_CREDENTIAL,
  VOICE_RESOURCE_ID_MAX,
  VOICE_SECRET_MAX,
  normalizeMaxSeconds,
  normalizeResourceId,
  normalizeVoiceDevice,
  normalizeVoiceLanguage,
  normalizeVoiceSecret,
  type VoiceConfig,
  type VoiceLangSetting,
} from './config.js'

/** 设置面文案的取词器（字典是本包的 `locale/ui.zh.json` / `ui.en.json`）。 */
const t = hostT(import.meta.dirname)

/** 单次录音上限的合法区间（秒）；与 `normalizeMaxSeconds` 的夹取区间同一组数。 */
export const VOICE_MAX_SECONDS_MIN = 5
export const VOICE_MAX_SECONDS_MAX = 600

/**
 * 当前通道允许的录音上限。
 *
 * DeepSeek 官方接口硬限制 120 秒（超了直接 413），设置页要是还让人填 600，
 * 用户填完就只会得到一次「这段录音服务不认」。所以上限跟着通道走。
 */
function maxSecondsLimit(config: VoiceConfig): number {
  return config.channel === 'deepseek' ? VOICE_DEEPSEEK_MAX_SECONDS : VOICE_MAX_SECONDS_MAX
}

/** 转写模型名的长度上限：够长到装下 `gpt-4o-transcribe` 这类，又不至于收下一整段脏数据。 */
export const VOICE_MODEL_MAX = 200

/** 造设置分区的依赖（测试注入用）。 */
export interface VoiceSectionDeps {
  /** 现读配置（每次打开分区、每次保存后都重新读）。 */
  getConfig: () => VoiceConfig
  /** 写非密钥配置（缺省 `writePluginConfig`；测试可注入）。 */
  saveConfig?: (patch: Record<string, unknown>) => void
  /**
   * DeepSeek 通道有没有密钥（设置页只用来显示一行状态；缺省视为「有」，
   * 免得注入方漏传时把活着的通道标成没配）。
   */
  hasDeepSeekKey?: () => boolean
  /**
   * 本地离线语音识别的状态（`local` 通道用来显示一行状态；缺省视为未就绪，
   * 提醒在当前页下方的「本地语音识别」下载模型）。
   */
  localAsrStatus?: () => { ready: boolean; problem?: string }
}

/** 语言下拉的显示名（写死分支而不是拼 key：界面文案闸只认静态 `t('…')` 调用）。 */
function languageLabel(language: VoiceLangSetting): string {
  if (language === 'zh') return t('option.language.zh')
  if (language === 'en') return t('option.language.en')
  return t('option.language.auto')
}

/**
 * 麦克风下拉的选项。
 *
 * 只有「系统默认」一项是宿主给得出的；当前选中的设备名不在列表里时补一条，免得下拉显示
 * 空白（壳拿到这一行后会用自己的枚举结果覆盖整个选项表，这里兜的是 TUI 与插件中心那两面）。
 */
function deviceOptions(config: VoiceConfig): { value: string; label: string }[] {
  const options = [{ value: '', label: t('field.device.auto') }]
  if (config.device !== '') options.push({ value: config.device, label: config.device })
  return options
}

/** 建 `voice` 设置分区。 */
export function createVoiceSection(deps: VoiceSectionDeps): SettingsSectionSpec {
  const saveConfig =
    deps.saveConfig ??
    ((patch: Record<string, unknown>): void => {
      writePluginConfig(CONFIG_KEY, patch)
    })

  const fields = (): SettingsField[] => {
    const config = deps.getConfig()
    const hasKey = deps.hasDeepSeekKey?.() ?? true
    const fields: SettingsField[] = [
      {
        type: 'select',
        key: 'channel',
        label: t('field.channel.label'),
        options: [
          { value: 'deepseek', label: t('option.channel.deepseek') },
          { value: 'openai', label: t('option.channel.openai') },
          { value: 'volcengine', label: t('option.channel.volcengine') },
          { value: 'local', label: t('option.channel.local') },
        ],
        help: t('field.channel.help'),
      },
    ]
    // 三条通道要填的东西不一样：DeepSeek 只借聊天那份 key；OpenAI 兼容要模型名；
    // 火山实时要凭据 + 资源 id。字段按当前通道增减，用户不会对着「填了也没用」的输入框发呆。
    if (config.channel === 'openai') {
      fields.push({
        type: 'text',
        key: 'model',
        label: t('field.model.label'),
        placeholder: t('field.model.placeholder'),
        help: t('field.model.help'),
      })
    } else if (config.channel === 'volcengine') {
      fields.push(
        {
          // 火山凭据都是密钥（App ID 与 Access Token 成对、新版是 API Key）：
          // 声明成 secret，设置页渲染密码框，values() 只回报「已设置」布尔。
          type: 'secret',
          key: 'appId',
          label: t('field.appId.label'),
          placeholder: t('field.appId.placeholder'),
          help: t('field.appId.help'),
          mono: true,
        },
        {
          type: 'secret',
          key: 'accessToken',
          label: t('field.accessToken.label'),
          help: t('field.accessToken.help'),
          mono: true,
        },
        {
          type: 'secret',
          key: 'apiKey',
          label: t('field.apiKey.label'),
          help: t('field.apiKey.help'),
          mono: true,
        },
        {
          type: 'text',
          key: 'resourceId',
          label: t('field.resourceId.label'),
          placeholder: 'volc.bigasr.sauc.duration',
          help: t('field.resourceId.help'),
          mono: true,
        },
      )
    } else if (config.channel === 'local') {
      const local = deps.localAsrStatus?.() ?? { ready: false, problem: '尚未下载本地语音识别模型' }
      fields.push({
        type: 'info',
        label: t('field.localAsr.label'),
        text: local.ready
          ? t('field.localAsr.ready')
          : t('field.localAsr.missing', {
              problem: local.problem ?? t('field.localAsr.noProblem'),
            }),
        alert: !local.ready,
      })
    } else {
      fields.push({
        type: 'info',
        label: t('field.deepseekKey.label'),
        text: hasKey ? t('field.deepseekKey.ready', { name: DEEPSEEK_CREDENTIAL }) : t('field.deepseekKey.missing', { name: DEEPSEEK_CREDENTIAL }),
        alert: !hasKey,
      })
    }
    fields.push(
      {
        type: 'select',
        key: 'device',
        label: t('field.device.label'),
        options: deviceOptions(config),
        help: t('field.device.help'),
      },
      {
        type: 'select',
        key: 'language',
        label: t('field.language.label'),
        options: (['auto', 'zh', 'en'] as const).map((language) => ({
          value: language,
          label: languageLabel(language),
        })),
        help: t('field.language.help'),
      },
      {
        type: 'number',
        key: 'maxSeconds',
        label: t('field.maxSeconds.label'),
        min: VOICE_MAX_SECONDS_MIN,
        max: maxSecondsLimit(config),
        step: 1,
        help: t('field.maxSeconds.help'),
      },
    )
    return fields
  }

  const values = (): SettingsValues => {
    const config = deps.getConfig()
    // 密钥原文（appId / accessToken / apiKey）永不回传，只给「已设置」布尔；
    // 非密钥字段也只在当前通道用得到时返回，避免把别的通道的配置一并暴露出去。
    const values: SettingsValues = {
      channel: config.channel,
      device: config.device,
      language: config.language,
      maxSeconds: config.maxSeconds,
    }
    if (config.channel === 'openai') values.model = config.model
    if (config.channel === 'volcengine') {
      values.appIdConfigured = config.appId !== ''
      values.accessTokenConfigured = config.accessToken !== ''
      values.apiKeyConfigured = config.apiKey !== ''
      values.resourceId = config.resourceId
    }
    return values
  }

  /** 保存通道：只认四条，认不出的当场拒（静默回落会让人以为切成功了）。 */
  const saveChannel = (value: unknown): string | void => {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (raw !== 'deepseek' && raw !== 'openai' && raw !== 'volcengine' && raw !== 'local') return t('save.badChannel')
    saveConfig({ channel: raw })
  }

  /** 保存凭据字段：空串是合法值（清除 / 改用另一种凭据），超长当场拒。 */
  const saveSecret = (key: 'appId' | 'accessToken' | 'apiKey') => (value: unknown): string | void => {
    const textValue = typeof value === 'string' ? value.trim() : ''
    if (textValue.length > VOICE_SECRET_MAX) return t('save.tooLong', { max: VOICE_SECRET_MAX })
    saveConfig({ [key]: normalizeVoiceSecret(textValue) })
  }

  /** 保存资源 id：空串 = 回落缺省值，超长当场拒。 */
  const saveResourceId = (value: unknown): string | void => {
    const textValue = typeof value === 'string' ? value.trim() : ''
    if (textValue.length > VOICE_RESOURCE_ID_MAX) return t('save.tooLong', { max: VOICE_RESOURCE_ID_MAX })
    saveConfig({ resourceId: normalizeResourceId(textValue) })
  }

  /** 保存模型名：空串不算合法值（那会让界面画着麦克风钮却永远发不出请求）。 */
  const saveModel = (value: unknown): string | void => {
    const model = typeof value === 'string' ? value.trim() : ''
    if (model === '') return t('save.modelEmpty')
    if (model.length > VOICE_MODEL_MAX) return t('save.modelTooLong', { max: VOICE_MODEL_MAX })
    saveConfig({ model })
  }

  /** 保存语言：只认三档，认不出的当场拒（静默退回 auto 会让用户以为改成功了）。 */
  const saveLanguage = (value: unknown): string | void => {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (raw !== 'auto' && raw !== 'zh' && raw !== 'en') return t('save.badLanguage')
    saveConfig({ language: normalizeVoiceLanguage(raw) })
  }

  /**
   * 保存秒数：越界不静默夹取，直接拒。
   *
   * 与 `normalizeMaxSeconds` 的分工：那个函数是「读盘时的兜底」（配置被手改坏了要能起来），
   * 这里是「用户刚填的值」（填错了要看见原因，而不是被悄悄改成 600）。
   */
  const saveMaxSeconds = (value: unknown): string | void => {
    const parsed = typeof value === 'number' ? value : Number(String(value ?? '').trim())
    if (!Number.isFinite(parsed)) return t('save.badMaxSeconds')
    const seconds = Math.round(parsed)
    if (seconds < VOICE_MAX_SECONDS_MIN || seconds > maxSecondsLimit(deps.getConfig())) {
      return t('save.badMaxSeconds')
    }
    saveConfig({ maxSeconds: normalizeMaxSeconds(seconds) })
  }

  return {
    id: CONFIG_KEY,
    title: t('section.title'),
    subtitle: t('section.subtitle'),
    order: 15,
    fields,
    values,
    save(key, value): string | void {
      switch (key) {
        case 'channel':
          return saveChannel(value)
        case 'device':
          // 空串是合法值：它表示「回到系统默认输入」。
          saveConfig({ device: normalizeVoiceDevice(value) })
          return
        case 'model':
          return saveModel(value)
        case 'appId':
          return saveSecret('appId')(value)
        case 'accessToken':
          return saveSecret('accessToken')(value)
        case 'apiKey':
          return saveSecret('apiKey')(value)
        case 'resourceId':
          return saveResourceId(value)
        case 'language':
          return saveLanguage(value)
        case 'maxSeconds':
          return saveMaxSeconds(value)
        default:
          return t('save.unknownKey', { key })
      }
    },
  }
}
