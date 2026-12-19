/**
 * 设置分区 `local-asr`（进桌面端设置页，order 16）。
 *
 * 分区是 `custom: true`：模型下载进度、取消、校验状态这些交互通用表单画不出来，
 * 由壳里的 `LocalAsrPanel` 手画（数据走 `localAsrStatus` / `localAsrPrepare` /
 * `localAsrCancel` 三个宿主方法）。宿主这一半只负责在设置导航里占一个位置与文案。
 *
 * @module @pneuma/local-asr/settings
 */
import { hostT } from '@pneuma/runtime/core/i18n.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'

/** 设置面文案的取词器（字典是本包的 `locale/ui.zh.json` / `ui.en.json`）。 */
const t = hostT(import.meta.dirname)

/** 分区 id（与插件配置键一致）。 */
export const LOCAL_ASR_SECTION_ID = 'local-asr'

/** 建 `local-asr` 设置分区（结构化界面，字段为空）。 */
export function createLocalAsrSection(): SettingsSectionSpec {
  return {
    id: LOCAL_ASR_SECTION_ID,
    title: t('section.title'),
    subtitle: t('section.subtitle'),
    order: 16,
    custom: true,
    fields: () => [],
    values: () => ({}),
  }
}
