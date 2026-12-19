/**
 * 设置分区 `live-computer`：模型端点 / 模型、应用白名单、禁用动作、敏感确认、会话上限、
 * 动作间隔、审计开关，以及「急停」「检查规划器状态」两颗按钮。
 *
 * @module @pneuma/live-computer/settings
 */
import { hostT } from '@pneuma/runtime/core/i18n.js'
import { writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { splitList } from '@pneuma/runtime/core/strings.js'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import { CONFIG_KEY, type LiveComputerConfig } from './config.js'
import { DISABLABLE_ACTIONS, disabledNameOf } from './safety.js'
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

  const koffiText = (state: ReturnType<LiveSectionDeps['status']>): string =>
    state.koffi.available
      ? t('koffi.ready')
      : t('koffi.problem', { problem: state.koffi.problem ?? '未知原因' })

  const fields = (): SettingsField[] => {
    const state = deps.status()
    const config = deps.getConfig()
    return [
      {
        type: 'info',
        label: t('field.status.label'),
        text: state.configured
          ? t('status.ready', { planner: state.planner, provider: state.provider, model: state.model })
          : t('status.problem', { problem: state.problem ?? '未知原因' }),
        alert: !state.configured,
      },
      {
        type: 'info',
        text: koffiText(state),
        alert: !state.koffi.available,
      },
      {
        type: 'text',
        key: 'provider',
        label: t('field.provider.label'),
        placeholder: t('field.provider.placeholder'),
        help: t('field.provider.help'),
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
        type: 'button',
        action: 'stop-live',
        label: t('field.stop.label'),
        style: 'ghost',
        help: t('field.stop.help'),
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
      provider: config.provider,
      model: config.model,
      allowedApps: config.allowedApps,
      disabledActions: config.disabledActions,
      confirmSensitive: config.confirmSensitive,
      maxSessionMinutes: config.maxSessionMinutes,
      actionDelayMs: config.actionDelayMs,
      auditEnabled: config.auditEnabled,
    }
  }

  const save = (key: string, value: unknown): string | void => {
    switch (key) {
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
          ? t('action.check.ready', { planner: state.planner, provider: state.provider, model: state.model, koffi })
          : t('action.check.problem', { problem: state.problem ?? '未知原因', koffi })
      }
      throw new Error(`这个分区没有这个按钮：${name}`)
    },
  }
}
