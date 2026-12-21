/**
 * 设置分区 `live-computer`：模型端点 / 模型、应用白名单、禁用动作、敏感确认、会话上限、
 * 动作间隔、审计开关，以及「急停」「检查规划器状态」两颗按钮；旧版精简掉的
 * `provider` / `qwenWorkspaceId` / `qwenWsTemplate` / `realtimeVoice` /
 * `realtimeInstructions` / `context` / `micDevice` / `frameFreshnessMs` 收进「高级」组
 * 恢复可编辑与可清空。
 *
 * @module @pneuma/live-computer/settings
 */
import { hostT } from '@pneuma/runtime/core/i18n.js'
import { writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { splitList } from '@pneuma/runtime/core/strings.js'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import { CONFIG_KEY, MIN_WAKE_PHRASE_LENGTH, isValidWakePhrase, type LiveComputerConfig } from './config.js'
import { DISABLABLE_ACTIONS, disabledNameOf } from './safety.js'
import { normalizeWakeText } from './wake.js'
import type { LiveActionType } from '@pneuma/runtime/contract.js'

/** 设置面文案的取词器（字典是本包的 `locale/ui.zh.json` / `ui.en.json`）。 */
const t = hostT(import.meta.dirname)

/** 设置分区用到的状态快照（由插件入口注入，测试可替）。 */
export interface LiveSectionDeps {
  getConfig: () => LiveComputerConfig
  status: () => {
    planner: 'realtime' | 'fallback' | 'none'
    provider: string
    model: string
    configured: boolean
    problem?: string
    koffi: { available: boolean; problem?: string }
  }
  stop: () => Promise<void>
  saveConfig?: (patch: Record<string, unknown>) => void
}

/** 造 `live-computer` 设置分区。 */
export function createLiveSection(deps: LiveSectionDeps): SettingsSectionSpec {
  const saveConfig =
    deps.saveConfig ??
    ((patch: Record<string, unknown>): void => {
      writePluginConfig(CONFIG_KEY, patch)
    })

  const plannerText = (planner: 'realtime' | 'fallback' | 'none'): string =>
    planner === 'realtime'
      ? t('status.planner.realtime')
      : planner === 'fallback'
        ? t('status.planner.fallback')
        : t('status.planner.none')

  const fields = (): SettingsField[] => {
    const state = deps.status()
    const config = deps.getConfig()
    return [
      {
        type: 'info',
        label: t('field.status.label'),
        text: state.configured
          ? t('status.ready', { planner: plannerText(state.planner), provider: state.provider, model: state.model })
          : t('status.problem', { problem: state.problem ?? '未知原因' }),
        alert: !state.configured,
      },
      {
        type: 'select',
        key: 'realtimeProvider',
        label: t('field.realtimeProvider.label'),
        options: [
          { value: 'auto', label: t('option.realtimeProvider.auto') },
          { value: 'qwen', label: t('option.realtimeProvider.qwen') },
          { value: 'fallback', label: t('option.realtimeProvider.fallback') },
        ],
        help: t('field.realtimeProvider.help'),
      },
      {
        type: 'text',
        key: 'realtimeModel',
        label: t('field.realtimeModel.label'),
        placeholder: 'qwen3.8-omni-flash-realtime',
        help: t('field.realtimeModel.help'),
      },
      {
        type: 'select',
        key: 'captureDisplay',
        label: t('field.captureDisplay.label'),
        options: [
          { value: 'primary', label: t('option.captureDisplay.primary') },
          { value: 'all', label: t('option.captureDisplay.all') },
        ],
        help: t('field.captureDisplay.help'),
      },
      {
        type: 'number',
        key: 'videoFps',
        label: t('field.videoFps.label'),
        min: 5,
        max: 30,
        step: 1,
        help: t('field.videoFps.help'),
      },
      {
        type: 'switch',
        key: 'micEnabled',
        label: t('field.micEnabled.label'),
        help: t('field.micEnabled.help'),
      },
      {
        type: 'switch',
        key: 'systemAudio',
        label: t('field.systemAudio.label'),
        help: t('field.systemAudio.help'),
      },
      {
        type: 'switch',
        key: 'readback',
        label: t('field.readback.label'),
        help: t('field.readback.help'),
      },
      {
        type: 'number',
        key: 'idleTimeoutSeconds',
        label: t('field.idleTimeoutSeconds.label'),
        min: 0,
        max: 3600,
        step: 10,
        help: t('field.idleTimeoutSeconds.help'),
      },
      {
        type: 'number',
        key: 'confirmTimeoutSeconds',
        label: t('field.confirmTimeoutSeconds.label'),
        min: 10,
        max: 300,
        step: 5,
        help: t('field.confirmTimeoutSeconds.help'),
      },
      {
        type: 'switch',
        key: 'wakeWordEnabled',
        label: t('field.wakeWordEnabled.label'),
        help: t('field.wakeWordEnabled.help'),
      },
      {
        type: 'text',
        key: 'wakeWordPhrase',
        label: t('field.wakeWordPhrase.label'),
        placeholder: t('field.wakeWordPhrase.placeholder'),
        help: t('field.wakeWordPhrase.help'),
      },
      {
        type: 'select',
        key: 'wakeWordAsr',
        label: t('field.wakeWordAsr.label'),
        options: [
          { value: 'auto', label: t('option.wakeWordAsr.auto') },
          { value: 'local', label: t('option.wakeWordAsr.local') },
          { value: 'qwen', label: t('option.wakeWordAsr.qwen') },
        ],
        help: t('field.wakeWordAsr.help'),
      },
      {
        type: 'text',
        key: 'model',
        label: t('field.model.label'),
        placeholder: 'deepseek-flash',
        help: t('field.model.help'),
      },
      {
        type: 'text',
        key: 'allowedApps',
        label: t('field.allowedApps.label'),
        placeholder: t('field.allowedApps.placeholder'),
        help: t('field.allowedApps.help'),
      },
      {
        type: 'text',
        key: 'disabledActions',
        label: t('field.disabledActions.label'),
        placeholder: t('field.disabledActions.placeholder'),
        help: t('field.disabledActions.help', { actions: DISABLABLE_ACTIONS.join(' / ') }),
      },
      {
        type: 'switch',
        key: 'confirmSensitive',
        label: t('field.confirmSensitive.label'),
        help: t('field.confirmSensitive.help'),
      },
      {
        type: 'number',
        key: 'maxSessionMinutes',
        label: t('field.maxSessionMinutes.label'),
        min: 1,
        max: 240,
        step: 1,
        help: t('field.maxSessionMinutes.help'),
      },
      {
        type: 'number',
        key: 'actionDelayMs',
        label: t('field.actionDelayMs.label'),
        min: 0,
        max: 2000,
        step: 20,
        help: t('field.actionDelayMs.help'),
      },
      {
        type: 'switch',
        key: 'auditEnabled',
        label: t('field.auditEnabled.label'),
        help: t('field.auditEnabled.help'),
      },
      {
        type: 'text',
        key: 'provider',
        label: t('field.provider.label'),
        placeholder: t('field.provider.placeholder'),
        help: t('field.provider.help'),
        advanced: true,
      },
      {
        type: 'text',
        key: 'realtimeVoice',
        label: t('field.realtimeVoice.label'),
        placeholder: t('field.realtimeVoice.placeholder'),
        help: t('field.realtimeVoice.help'),
        advanced: true,
      },
      {
        type: 'text',
        key: 'qwenWorkspaceId',
        label: t('field.qwenWorkspaceId.label'),
        placeholder: t('field.qwenWorkspaceId.placeholder'),
        help: t('field.qwenWorkspaceId.help'),
        advanced: true,
      },
      {
        type: 'text',
        key: 'qwenWsTemplate',
        label: t('field.qwenWsTemplate.label'),
        placeholder: t('field.qwenWsTemplate.placeholder'),
        help: t('field.qwenWsTemplate.help'),
        advanced: true,
      },
      {
        type: 'text',
        key: 'realtimeInstructions',
        label: t('field.realtimeInstructions.label'),
        placeholder: t('field.realtimeInstructions.placeholder'),
        help: t('field.realtimeInstructions.help'),
        advanced: true,
      },
      {
        type: 'text',
        key: 'context',
        label: t('field.context.label'),
        placeholder: t('field.context.placeholder'),
        help: t('field.context.help'),
        advanced: true,
      },
      {
        type: 'text',
        key: 'micDevice',
        label: t('field.micDevice.label'),
        placeholder: t('field.micDevice.placeholder'),
        help: t('field.micDevice.help'),
        advanced: true,
      },
      {
        type: 'number',
        key: 'frameFreshnessMs',
        label: t('field.frameFreshnessMs.label'),
        min: 200,
        max: 10_000,
        step: 100,
        help: t('field.frameFreshnessMs.help'),
        advanced: true,
      },
      {
        type: 'button',
        action: 'check-live',
        label: t('field.check.label'),
        style: 'ghost',
        help: t('field.check.help'),
      },
    ]
  }

  const values = (): SettingsValues => {
    const config = deps.getConfig()
    return {
      realtimeProvider: config.realtimeProvider,
      realtimeModel: config.realtimeModel,
      captureDisplay: config.captureDisplay,
      videoFps: config.videoFps,
      micEnabled: config.micEnabled,
      systemAudio: config.systemAudio,
      readback: config.readback,
      idleTimeoutSeconds: config.idleTimeoutSeconds,
      confirmTimeoutSeconds: config.confirmTimeoutSeconds,
      wakeWordEnabled: config.wakeWordEnabled,
      wakeWordPhrase: config.wakeWordPhrase,
      wakeWordAsr: config.wakeWordAsr,
      model: config.model,
      allowedApps: config.allowedApps,
      disabledActions: config.disabledActions,
      confirmSensitive: config.confirmSensitive,
      maxSessionMinutes: config.maxSessionMinutes,
      actionDelayMs: config.actionDelayMs,
      auditEnabled: config.auditEnabled,
      provider: config.provider,
      realtimeVoice: config.realtimeVoice,
      qwenWorkspaceId: config.qwenWorkspaceId,
      qwenWsTemplate: config.qwenWsTemplate,
      realtimeInstructions: config.realtimeInstructions,
      context: config.context,
      micDevice: config.micDevice,
      frameFreshnessMs: config.frameFreshnessMs,
    }
  }

  const save = (key: string, value: unknown): string | void => {
    switch (key) {
      case 'realtimeProvider': {
        const choice = String(value ?? '').trim().toLowerCase()
        if (choice !== 'auto' && choice !== 'qwen' && choice !== 'fallback') {
          return t('save.badRealtimeProvider')
        }
        saveConfig({ realtimeProvider: choice })
        return
      }
      case 'realtimeModel': {
        const model = String(value ?? '').trim()
        if (model === '') return t('save.modelEmpty')
        saveConfig({ realtimeModel: model.slice(0, 200) })
        return
      }
      case 'qwenWorkspaceId':
        saveConfig({ qwenWorkspaceId: String(value ?? '').trim().slice(0, 120) })
        return
      case 'qwenWsTemplate':
        saveConfig({ qwenWsTemplate: String(value ?? '').trim().slice(0, 500) })
        return
      case 'realtimeVoice':
        saveConfig({ realtimeVoice: String(value ?? '').trim().slice(0, 80) })
        return
      case 'realtimeInstructions':
        saveConfig({ realtimeInstructions: String(value ?? '').trim().slice(0, 4000) })
        return
      case 'context':
        saveConfig({ context: String(value ?? '').trim().slice(0, 8000) })
        return
      case 'captureDisplay': {
        const choice = String(value ?? '').trim().toLowerCase()
        if (choice !== 'primary' && choice !== 'all') return t('save.badCaptureDisplay')
        saveConfig({ captureDisplay: choice })
        return
      }
      case 'videoFps': {
        const fps = Number(value)
        if (!Number.isFinite(fps) || !Number.isInteger(fps) || fps < 5 || fps > 30) {
          return t('save.badFps')
        }
        saveConfig({ videoFps: fps })
        return
      }
      case 'micEnabled':
        saveConfig({ micEnabled: value === true || value === 'true' })
        return
      case 'micDevice':
        saveConfig({ micDevice: String(value ?? '').trim().slice(0, 200) })
        return
      case 'systemAudio':
        saveConfig({ systemAudio: value === true || value === 'true' })
        return
      case 'readback':
        saveConfig({ readback: value === true || value === 'true' })
        return
      case 'idleTimeoutSeconds': {
        const seconds = Number(value)
        if (!Number.isFinite(seconds) || !Number.isInteger(seconds) || seconds < 0 || seconds > 3600) {
          return t('save.badIdleTimeout')
        }
        saveConfig({ idleTimeoutSeconds: seconds })
        return
      }
      case 'confirmTimeoutSeconds': {
        const seconds = Number(value)
        if (!Number.isFinite(seconds) || !Number.isInteger(seconds) || seconds < 10 || seconds > 300) {
          return t('save.badConfirmTimeout')
        }
        saveConfig({ confirmTimeoutSeconds: seconds })
        return
      }
      case 'frameFreshnessMs': {
        if (value === '' || value === null || value === undefined) {
          // 清空 = 删掉这条配置，读取端回落到默认 1500ms
          saveConfig({ frameFreshnessMs: null })
          return
        }
        const ms = Number(value)
        if (!Number.isFinite(ms) || !Number.isInteger(ms) || ms < 200 || ms > 10_000) {
          return t('save.badFrameFreshness')
        }
        saveConfig({ frameFreshnessMs: ms })
        return
      }
      case 'wakeWordEnabled':
        saveConfig({ wakeWordEnabled: value === true || value === 'true' })
        return
      case 'wakeWordPhrase': {
        const phrase = String(value ?? '').trim().slice(0, 80)
        if (phrase === '') return t('save.wakePhraseEmpty')
        if (normalizeWakeText(phrase) === '') return t('save.wakePhraseInvalid')
        if (!isValidWakePhrase(phrase)) return t('save.wakePhraseTooShort', { min: MIN_WAKE_PHRASE_LENGTH })
        saveConfig({ wakeWordPhrase: phrase })
        return
      }
      case 'wakeWordAsr': {
        const choice = String(value ?? '').trim().toLowerCase()
        if (choice !== 'auto' && choice !== 'local' && choice !== 'qwen') {
          return t('save.badWakeWordAsr')
        }
        saveConfig({ wakeWordAsr: choice })
        return
      }
      case 'provider':
        saveConfig({ provider: String(value ?? '').trim().slice(0, 200) })
        return
      case 'model': {
        const model = String(value ?? '').trim()
        if (model === '') return t('save.modelEmpty')
        saveConfig({ model: model.slice(0, 200) })
        return
      }
      case 'allowedApps':
        saveConfig({ allowedApps: String(value ?? '').trim().slice(0, 2000) })
        return
      case 'disabledActions': {
        const list = splitList(String(value ?? ''))
        const bad = list.filter((entry) => !(DISABLABLE_ACTIONS as readonly string[]).includes(disabledNameOf(entry as LiveActionType)))
        if (bad.length > 0) {
          return t('save.unknownActions', { actions: bad.join('、'), options: DISABLABLE_ACTIONS.join(' / ') })
        }
        saveConfig({ disabledActions: list.map((entry) => disabledNameOf(entry as LiveActionType)).join(',') })
        return
      }
      case 'confirmSensitive':
        saveConfig({ confirmSensitive: value === true || value === 'true' })
        return
      case 'maxSessionMinutes': {
        const minutes = Number(value)
        if (!Number.isFinite(minutes) || !Number.isInteger(minutes) || minutes < 1 || minutes > 240) {
          return t('save.badMinutes')
        }
        saveConfig({ maxSessionMinutes: minutes })
        return
      }
      case 'actionDelayMs': {
        const delay = Number(value)
        if (!Number.isFinite(delay) || !Number.isInteger(delay) || delay < 0 || delay > 2000) {
          return t('save.badDelay')
        }
        saveConfig({ actionDelayMs: delay })
        return
      }
      case 'auditEnabled':
        saveConfig({ auditEnabled: value === true || value === 'true' })
        return
      default:
        return t('save.unknownKey', { key })
    }
  }

  return {
    id: CONFIG_KEY,
    title: t('section.title'),
    subtitle: t('section.subtitle'),
    order: 46,
    fields,
    values,
    save,
    async action(name): Promise<string> {
      if (name === 'stop-live') {
        await deps.stop()
        return t('action.stopped')
      }
      if (name === 'check-live') {
        const state = deps.status()
        const koffi = state.koffi.available
          ? t('action.koffi.ready')
          : t('action.koffi.problem', { problem: state.koffi.problem ?? '未知原因' })
        return state.configured
          ? t('action.check.ready', {
              planner: plannerText(state.planner),
              provider: state.provider,
              model: state.model,
              koffi,
            })
          : t('action.check.problem', { problem: state.problem ?? '未知原因', koffi })
      }
      throw new Error(`未知的操作：${name}。`)
    },
  }
}
