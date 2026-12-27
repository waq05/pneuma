/**
 * 设置分区 `media-view`：ffmpeg 路径、抽帧数量、帧宽。
 *
 * ## 为什么这三项值得进设置页
 *
 * 抽帧参数是「按机器与场景调」的：ffmpeg 装在 PATH 之外、视频很长想多抽几帧、机器慢 /
 * 想省 token 就把帧宽打窄。写死成常量等于每次换场景都要改代码；放进设置页，用户点两下
 * 就好，而且因为配置走 `plugins.json`（见 `config.ts` 文件头），保存后**下一次工具调用**
 * 立刻生效，不用重启宿主。
 *
 * ## 为什么不用密钥那一套
 *
 * ffmpeg 路径不是密钥：写进 `~/.dsc/plugins.json` 也不会泄露凭据（那个文件的定位就是
 * 给用户直接看与手改的普通配置）。所以三个字段都走 `writeMediaViewConfig`，不回显问题、
 * 不需要 `fact` 状态行。
 *
 * @module @pneuma/media-view/settings
 */
import { clampInt } from '@pneuma/runtime/core/clamp.js'
import type { SettingsField, SettingsMutationOk, SettingsValue, SettingsValues } from '@pneuma/runtime/contract.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import type { MediaViewConfig } from './config.js'
import { MEDIA_VIEW_RANGES, writeMediaViewConfig } from './config.js'

/**
 * 设置面文案的取词器：语言来自 `config.yaml` 的 `language:`，字典是本包的
 * `locale/ui.zh.json` / `ui.en.json`（与 media-gen 同一个机制）。
 */
const t = hostT(import.meta.dirname)

/** 设置分区的运行期依赖：现读配置。 */
export interface SettingsDeps {
  /** 现读配置（每次打开分区 / 每次保存都重新读盘）。 */
  config(): MediaViewConfig
}

/** 数字字段：区间与缺省由 `MEDIA_VIEW_RANGES` 给，设置页与配置归一不各写一套。 */
function numberFieldOf(
  key: 'frameCount' | 'frameWidth',
  label: string,
  help: string,
  advanced: boolean,
): SettingsField {
  const range = MEDIA_VIEW_RANGES[key]
  return { type: 'number', key, label, min: range.min, max: range.max, step: 1, help, advanced }
}

/**
 * 拼出设置分区。
 *
 * `fields()` 每次打开分区现算（服务表那类动态字段这里没有，但保持同一口径：值永远以磁盘
 * 为准）。字段顺序固定为：ffmpeg 路径 → 抽帧数量 → 帧宽。
 */
export function buildMediaViewSection(deps: SettingsDeps): SettingsSectionSpec {
  const current = (): MediaViewConfig => deps.config()

  const fields = (): SettingsField[] => [
    {
      type: 'text',
      key: 'ffmpegPath',
      label: t('field.ffmpegPath.label'),
      placeholder: t('field.ffmpegPath.placeholder'),
      help: t('field.ffmpegPath.help'),
      mono: true,
      pick: 'file',
    },
    // 抽帧数量是主旋钮（留首屏）；帧宽默认值够用，收进「高级」。
    numberFieldOf('frameCount', t('field.frameCount.label'), t('field.frameCount.help'), false),
    numberFieldOf('frameWidth', t('field.frameWidth.label'), t('field.frameWidth.help'), true),
  ]

  const values = (): SettingsValues => {
    const config = current()
    return {
      ffmpegPath: config.ffmpegPath,
      frameCount: config.frameCount,
      frameWidth: config.frameWidth,
    }
  }

  const save = (key: string, value: SettingsValue): SettingsMutationOk | string | void => {
    if (key === 'ffmpegPath') {
      // 空串 = 自动找，不是「没填」：工具会在 PATH / DSC_FFMPEG 里找。
      writeMediaViewConfig({ ffmpegPath: String(value).trim() })
      return
    }
    if (key === 'frameCount' || key === 'frameWidth') {
      const num = Number(value)
      if (!Number.isFinite(num)) return t('save.notNumber')
      const range = MEDIA_VIEW_RANGES[key]
      writeMediaViewConfig({ [key]: clampInt(num, range.min, range.max, range.max) })
      return
    }
    return t('save.unknownKey', { key })
  }

  return {
    id: 'media-view',
    title: t('section.title'),
    subtitle: t('section.subtitle'),
    // media-gen 是 12、ocr 是 13，14 是下一个空位：媒体显示紧跟在生成 / 识图后面。
    order: 14,
    // 不单占左栏一格：并进「通用」页末尾（与「终端环境」同一个手法，壳只认 parent 声明）。
    // 三项加起来只有三行控件，用户一个月也未必改一次，为它单开一页反而把左栏撑长。
    parent: 'general',
    fields,
    values,
    save,
  }
}
