/**
 * 设置分区 `local-asr`：并进「语音输入」页末尾（`parent: 'voice'`），不单占左导航。
 *
 * 分区是 `custom: true`：模型下载进度、取消、校验状态这些交互通用表单画不出来，
 * 由壳里的 `LocalAsrPanel` 手画（数据走 `localAsrStatus` / `localAsrPrepare` /
 * `localAsrCancel` 三个宿主方法，路径保存走通用的 `setSettingValue`）。
 * 宿主这一半负责标题、说明、父页声明，以及 `modelDirectory` / `vadModelPath` 的校验与落盘。
 *
 * @module @pneuma/local-asr/settings
 */
import { isAbsolute } from 'node:path'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'

/** 设置面文案的取词器（字典是本包的 `locale/ui.zh.json` / `ui.en.json`）。 */
const t = hostT(import.meta.dirname)

/** 分区 id（与插件配置键一致）。 */
export const LOCAL_ASR_SECTION_ID = 'local-asr'

/** 路径长度上限（与配置解析里的截断长度一致）。 */
const MAX_PATH_LENGTH = 2000

/** 造设置分区的依赖（测试注入用）。 */
export interface LocalAsrSectionDeps {
  /** 是否正在准备模型（准备中不允许改路径，免得下载到一半换目标）。 */
  isPreparing?: () => boolean
  /** 写插件配置并让管理器按新路径重新检查；key 值 null = 删除该键（回到默认路径）。 */
  update?: (patch: Record<string, string | null>) => Promise<void> | void
}

/** 建 `local-asr` 设置分区（结构化界面，字段为空；路径保存走 section.save）。 */
export function createLocalAsrSection(deps: LocalAsrSectionDeps = {}): SettingsSectionSpec {
  return {
    id: LOCAL_ASR_SECTION_ID,
    title: t('section.title'),
    subtitle: t('section.subtitle'),
    order: 16,
    custom: true,
    parent: 'voice',
    fields: () => [],
    values: () => ({}),
    async save(key, value): Promise<string | void> {
      if (key !== 'modelDirectory' && key !== 'vadModelPath') {
        return t('save.unknownKey', { key })
      }
      const raw = typeof value === 'string' ? value.trim() : ''
      if (raw.length > MAX_PATH_LENGTH) return t('save.badPath')
      if (raw !== '' && !isAbsolute(raw)) return t('save.badPath')
      if (deps.isPreparing?.() === true) return t('save.busy')
      if (deps.update === undefined) return
      try {
        await deps.update({ [key]: raw === '' ? null : raw })
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
  }
}
