/**
 * settings 插件：provide `settings` 服务——设置分区注册表 + 模型配置读写 + 界面偏好。
 *
 * 设置界面（桌面端）只有两张渲染表：通用表单控件表（text/number/select/switch/info/button）
 * 和「这块界面由桌面端自己画」的特殊分区（模型、技能）。内置分区「通用」「关于」也走同一张
 * 表注册，插件贡献的分区（`ctx.settings.registerSection`）拿到的是完全相同的入口——
 * 插件给的是 JSON 声明和回调，不提供组件，所以 Electron 的 contextIsolation 不破。
 *
 * 模型配置的写入落 `~/.dsc/config.yaml` 与 `~/.dsc/credentials.yaml`，写完把同一份
 * 内存配置对象刷新一次（llm 插件持有的是同一个引用），所以加端点不用重启宿主。
 *
 * @module dsc/plugins/settings
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import type {
  ApprovalPolicy,
  ApprovalReviewer,
  ConnectionTestView,
  EffortLevel,
  ModelConfigView,
  ProviderDraft,
  SettingsField,
  SettingsMutation,
  SettingsMutationOk,
  SettingsSectionView,
  SettingsValues,
  StatusBarPrefsView,
} from '@pneuma/runtime/contract.js'
import type { DscCoreConfig } from '@pneuma/runtime/core/config.js'
import { errText as err } from '@pneuma/runtime/core/err-text.js'
import {
  readConfig,
  invalidateConfigTuningCaches,
  readContextTuning,
  readReasoningReplay,
} from '@pneuma/runtime/core/config.js'
import { CONTEXT_TUNING_RANGES } from '@pneuma/runtime/core/context-meter.js'
import { REASONING_REPLAY_POLICIES, type ReasoningReplayPolicy } from '@pneuma/runtime/core/reasoning-replay.js'
import { parseTolerantYaml } from '@pneuma/runtime/core/migrate.js'
import { pickProbeModel, testConnection } from './connection-test.js'
import { discoverModels } from './model-discovery.js'
import {
  activeConfigFile,
  CREDENTIALS_FILE,
  DEFAULT_CONFIG_FILE,
  invalidateActiveConfigFile,
  deleteProvider,
  readConfigDoc,
  readModelConfig,
  upsertProvider,
  writeConfigDoc,
  writeDefaultModel,
  writeProviderKey,
  writeTemperature,
} from '@pneuma/runtime/core/config-store.js'
import { DSC_SKILLS_DIR } from '@pneuma/runtime/core/skills.js'
import { fetchLatestRelease, pickInstaller, UPDATE_CHECK_URL } from '@pneuma/runtime/core/update-check.js'
import { derivedPresetLabel } from '@pneuma/permission-core/permission-presets.js'
import { DEFAULT_MARKET_SOURCES, readPrefs, writePrefs, UPDATE_CHECK_MODES, type DscPrefs, type UpdateCheckMode } from '@pneuma/runtime/core/prefs.js'
import { KERNEL_API_VERSION } from '@pneuma/runtime/core/plugin-registry.js'
import { DSC_PLUGINS_DIR } from '@pneuma/runtime/core/plugin-loader.js'
import { DSC_VERSION } from '@pneuma/runtime/core/version.js'
import type { SettingsSectionSpec, SettingsService } from '@pneuma/runtime/services/types.js'
import { dscPath } from '@pneuma/runtime/core/path-policy.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'

/**
 * 设置面文案的取词器：语言来自 `config.yaml` 的 `language:`，字典是本包的
 * `locale/ui.zh.json` / `ui.en.json`（与界面半用同一份文件、同一条判定）。
 */
const t = hostT(import.meta.dirname)

/** 分区 id → 值。空对象 = 该分区没有控件值。 */
type Values = SettingsValues

/** 温度下拉（避免自由输入数字，也覆盖常见用法）。 */
const temperatureOptions = () => [
  { value: 'follow', label: t('option.follow') },
  { value: '0', label: t('option.temperature.0') },
  { value: '0.3', label: t('option.temperature.0.3') },
  { value: '0.7', label: t('option.temperature.0.7') },
  { value: '1', label: t('option.temperature.1') },
]

const policyOptions = () => [
  { value: 'readonly', label: t('option.policy.readonly') },
  { value: 'auto-edit', label: t('option.policy.auto-edit') },
  { value: 'guarded', label: t('option.policy.guarded') },
  { value: 'full-access', label: t('option.policy.full-access') },
]

const reviewerOptions = () => [
  { value: 'user', label: t('option.reviewer.user') },
  { value: 'auto-review', label: t('option.reviewer.auto-review') },
]

/** 检查更新时机的三档文案（值表与读档归一在 core/prefs 的 UPDATE_CHECK_MODES）。 */
const updateCheckOptions = () => [
  { value: 'launch', label: t('option.updateCheck.launch') },
  { value: 'daily', label: t('option.updateCheck.daily') },
  { value: 'off', label: t('option.updateCheck.off') },
]

const effortOptions = () => [
  { value: 'default', label: t('option.follow') },
  { value: 'off', label: t('option.effort.off') },
  { value: 'low', label: t('option.effort.low') },
  { value: 'high', label: t('option.effort.high') },
  { value: 'max', label: t('option.effort.max') },
]

/** 思考重放策略的文案（值与白名单在 core/reasoning-replay 的 REASONING_REPLAY_POLICIES）。 */
const reasoningReplayLabel = (policy: ReasoningReplayPolicy): string => {
  switch (policy) {
    case 'all':
      return t('option.reasoningReplay.all')
    case 'last-turn':
      return t('option.reasoningReplay.last-turn')
    case 'last-assistant':
      return t('option.reasoningReplay.last-assistant')
    case 'none':
      return t('option.reasoningReplay.none')
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** dsc 的家目录（关于分区）。 */
const DSC_HOME = dscPath()

/** 读一个包版本号（失败返回 unknown，绝不因为读版本而崩）。 */
function packageVersion(): string {
  return DSC_VERSION
}

export const settingsPlugin: Plugin.Object<DscCoreConfig> = {
  name: 'settings',
  provide: 'settings',
  inject: ['llm', 'approval', 'transcript'],
  apply(ctx, config) {
    /** 分区注册表（id → 声明）。 */
    const sections = new Map<string, SettingsSectionSpec>()
    /** 内核自己注册的分区（UI 上标「内置」，插件贡献的不标）。 */
    const builtinIds = new Set<string>()
    /** 偏好快照（读盘一次，写盘后更新）。 */
    let prefs = readPrefs()
    /** 偏好写盘后的监听者（远程控制这类「改了就起停服务」的功能点）。 */
    const prefListeners = new Set<(prefs: DscPrefs) => void>()

    /**
     * 写盘并广播。所有偏好写入都走这里，别直接调 writePrefs：
     * 绕过去的话监听者收不到通知，界面上改了开关而服务没跟着起停。
     */
    function savePrefs(patch: Partial<DscPrefs>): DscPrefs {
      prefs = writePrefs(patch)
      for (const listener of [...prefListeners]) {
        try {
          listener(prefs)
        } catch (error) {
          // 监听者是别人家的功能点，它自己炸了不能把「保存设置」这条链带下水
          ctx.transcript.system(`偏好变更处理失败：${err(error)}`)
        }
      }
      return prefs
    }

    /** 把磁盘上的模型配置刷进 llm 插件持有的那个对象。 */
    function reloadLive(): void {
      const fresh = readConfig()
      for (const name of Object.keys(config.providers)) delete config.providers[name]
      Object.assign(config.providers, fresh.providers)
      config.defaultProvider = fresh.defaultProvider
      config.defaultModel = fresh.defaultModel
      config.temperature = fresh.temperature
      const current = config.providers[ctx.llm.provider]
      const stillUsable = current !== undefined && current.models.some((model) => model.id === ctx.llm.model)
      if (!stillUsable && fresh.defaultProvider !== '') {
        try {
          ctx.llm.setModel(fresh.defaultProvider, fresh.defaultModel)
        } catch (error) {
          ctx.transcript.system(`模型配置已更新，但当前模型不可用了：${err(error)}`)
        }
      }
    }

    /**
     * 动作（`action()`）与 `saveProvider()` 共用的那一条：`work()` 的返回值就是成功提示。
     *
     * 两种形状：
     *   - 字符串：当提示条文案（老路，绝大多数动作都走这条）；
     *   - 对象 `{ notice, data }`：文案之外再带一份结构化数据给界面（例如「连接手机」
     *     的配对码与二维码地址——界面要拿它弹窗，光有文案只能闪一条通知）。
     */
    async function mutate(
      work: () => string | void | SettingsMutationOk | Promise<string | void | SettingsMutationOk>,
    ): Promise<SettingsMutation> {
      try {
        const result = await work()
        if (result !== null && typeof result === 'object') {
          return {
            ok: true,
            notice: typeof result.notice === 'string' && result.notice !== '' ? result.notice : undefined,
            data: result.data,
          }
        }
        return { ok: true, notice: typeof result === 'string' && result !== '' ? result : undefined }
      } catch (error) {
        return { ok: false, error: err(error) }
      }
    }

    /**
     * 分区 `save()` 专用的那一条：返回字符串 = 失败原因（老契约，插件分区都在用），
     * 返回 {@link SettingsMutationOk} = 成功（`notice` 是给用户看的回执文案），
     * 抛错同样是失败，void = 成功且无回执。
     *
     * 历史包袱：general 分区曾把成功文案直接 return（老契约下进了 error 字段），
     * 桌面端将错就错把它当反馈显示（红色 toast）。0.6.61 起成功回执走 notice，
     * 两端都显示成正常提示。
     */
    async function mutateSave(
      work: () => string | void | SettingsMutationOk | Promise<string | void | SettingsMutationOk>,
    ): Promise<SettingsMutation> {
      try {
        const result = await work()
        if (result !== null && typeof result === 'object') {
          return {
            ok: true,
            notice: typeof result.notice === 'string' && result.notice !== '' ? result.notice : undefined,
          }
        }
        if (typeof result === 'string' && result !== '') return { ok: false, error: result }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: err(error) }
      }
    }

    // ── 内置分区：通用 ────────────────────────────────────────────────────────
    const general: SettingsSectionSpec = {
      id: 'general',
      title: t('section.general.title'),
      subtitle: t('section.general.subtitle'),
      order: 0,
      fields(): SettingsField[] {
        return [
          // 打包预设是「一次定三个」的唯一入口（2026-11-06 用户要求）：它已经把沙箱、
          // 权限模式、审阅者捆在一起，下面再摆两个单旋钮只是同一件事的第二种说法。
          // 要拼预设外的组合，走 /policy 与 /reviewer 命令（能力没丢，入口收了）。
          {
            type: 'select',
            key: 'permissionPreset',
            label: t('field.permissionPreset.label'),
            options: ctx.get('permissionPresets')?.surface().options.map((item) => ({ value: item.name, label: item.label })) ?? [],
            // 三项拼不成任何预设时是派生值 `custom`：它不是可选项，这一行会置灰只读，
            // 显示名由 values 的 permissionPresetName 给（AI 复核 → 「AI 审查」，其余 → 「自定义」）。
            derivedLabelKey: 'permissionPresetName',
            help: t('field.permissionPreset.help'),
          },
          { type: 'select', key: 'effort', label: t('field.effort.label'), options: effortOptions(), help: t('field.effort.help') },
          { type: 'select', key: 'temperature', label: t('field.temperature.label'), options: temperatureOptions(), help: t('field.temperature.help') },
          {
            type: 'switch',
            key: 'closeToTray',
            label: t('field.closeToTray.label'),
            help: t('field.closeToTray.help'),
          },
          {
            type: 'info',
            label: t('field.configFile.label'),
            text: activeConfigFile(),
            mono: true,
            copyable: true,
            help: t('field.configFile.help'),
            actions: [
              { id: 'switch-config-file', label: t('field.configFile.switch.label'), tip: t('field.configFile.switch.tip') },
              // 只有换过之后才给「恢复默认」：没换过时那条路等于原地不动，画出来只会让人多点一下
              ...(readPrefs().configFile === '' ? [] : [{ id: 'reset-config-file', label: t('field.configFile.reset.label'), tip: t('field.configFile.reset.tip', { file: DEFAULT_CONFIG_FILE }) }]),
            ],
          },
        ]
      },
      values(): Values {
        const presetName = ctx.get('permissionPresets')?.name ?? 'custom'
        return {
          permissionPreset: presetName,
          // 派生状态的显示名：命中出厂预设时留空（下拉照常显示预设名）；没命中时给个人话名字
          // （审阅者是 AI 复核 → 「AI 审查」，其余 → 「自定义」；规则住在预设表那边）。
          permissionPresetName: presetName === 'custom' ? derivedPresetLabel(ctx.approval.reviewer) : '',
          effort: ctx.llm.effort,
          temperature: config.temperature === undefined ? 'follow' : String(config.temperature),
          closeToTray: prefs.closeToTray,
        }
      },
      async save(key, value) {
        if (key === 'permissionPreset') {
          const presets = ctx.get('permissionPresets')
          if (presets === undefined) throw new Error('权限预设服务不可用，请检查插件是否已启用。')
          return { notice: presets.use(String(value)) }
        }
        // policy / reviewer 两个分支保留：设置页已没有这两个控件，但旧版界面或脚本
        // 仍可能按 key 调过来。入口收了，底层能力（approval.setPolicy / setReviewer）不动。
        if (key === 'policy') {
          const policy = String(value) as ApprovalPolicy
          if (!policyOptions().some((option) => option.value === policy)) throw new Error(`不支持的权限模式：${value}`)
          // 只改当前会话（2026-10-28）：新会话默认值由「权限预设」的默认档决定。
          ctx.approval.setPolicy(policy)
          return { notice: t('save.policy', { label: policyOptions().find((option) => option.value === policy)?.label ?? policy }) }
        }
        if (key === 'reviewer') {
          const reviewer = String(value) as ApprovalReviewer
          if (!reviewerOptions().some((option) => option.value === reviewer)) throw new Error(`不支持的审阅者：${value}`)
          ctx.approval.setReviewer(reviewer)
          return { notice: t('save.reviewer', { label: reviewerOptions().find((option) => option.value === reviewer)?.label ?? reviewer }) }
        }
        if (key === 'effort') {
          const effort = String(value) as EffortLevel
          if (!effortOptions().some((option) => option.value === effort)) throw new Error(`不支持的思考强度：${value}`)
          // 只改当前会话；同时记成「新会话默认」（setPrefs 只写偏好，不动当前会话）。
          ctx.llm.setEffort(effort)
          savePrefs({ defaultEffort: effort })
          return { notice: t('save.effort', { label: effortOptions().find((option) => option.value === effort)?.label ?? effort }) }
        }
        if (key === 'temperature') {
          writeTemperature(value === 'follow' ? null : Number(value))
          reloadLive()
          return { notice: value === 'follow' ? t('save.temperatureFollow') : t('save.temperature', { value: String(value) }) }
        }
        if (key === 'closeToTray') {
          savePrefs({ closeToTray: value === true })
          return {
            notice: value === true
              ? t('save.closeToTrayOn')
              : t('save.closeToTrayOff'),
          }
        }
        throw new Error(`未知的设置项：${key}`)
      },
    }

    // ── 内置分区：模型（结构化界面由桌面端画） ─────────────────────────────────
    const models: SettingsSectionSpec = {
      id: 'models',
      title: t('section.models.title'),
      subtitle: t('section.models.subtitle'),
      order: 10,
      custom: true,
      fields: () => [],
      values: () => ({}),
    }

    // ── 内置分区：模式（卡片列表与编辑弹窗由桌面端画，数据走 listPresets 等方法） ──
    const presetsSection: SettingsSectionSpec = {
      id: 'presets',
      title: t('section.presets.title'),
      subtitle: t('section.presets.subtitle'),
      order: 15,
      custom: true,
      fields: () => [],
      values: () => ({}),
    }

    // ── 内置分区：技能（同上，数据走 SkillService） ────────────────────────────
    const skillsSection: SettingsSectionSpec = {
      id: 'skills',
      title: t('section.skills.title'),
      subtitle: t('section.skills.subtitle'),
      order: 20,
      custom: true,
      fields: () => [],
      values: () => ({}),
    }

    // ── 内置分区：归档（会话恢复与永久删除由桌面端画，数据走 session 服务） ────
    const archiveSection: SettingsSectionSpec = {
      id: 'archive',
      title: t('section.archive.title'),
      subtitle: t('section.archive.subtitle'),
      order: 30,
      custom: true,
      fields: () => [],
      values: () => ({}),
    }

    // ── 内置分区：用量统计（热力图 / 趋势 / 模型占比由桌面端画，数据走 usageStats） ──
    const usageSection: SettingsSectionSpec = {
      id: 'usage',
      title: t('section.usage.title'),
      subtitle: t('section.usage.subtitle'),
      order: 25,
      custom: true,
      fields: () => [],
      values: () => ({}),
    }

    // ── 内置分区：终端界面（TUI 自己的显示偏好；桌面端不消费这些键） ────────────
    /** 状态栏段开关的声明表：key 即 prefs.ui.statusBar 的键（0.6.62）。 */
    const STATUS_BAR_TOGGLE_META: { key: keyof StatusBarPrefsView; label: string; help?: string }[] = [
      { key: 'model', label: t('field.statusBar.model.label') },
      { key: 'effort', label: t('field.statusBar.effort.label'), help: t('field.statusBar.effort.help') },
      { key: 'cache', label: t('field.statusBar.cache.label') },
      { key: 'tokens', label: t('field.statusBar.tokens.label'), help: t('field.statusBar.tokens.help') },
      { key: 'cost', label: t('field.statusBar.cost.label'), help: t('field.statusBar.cost.help') },
      { key: 'mode', label: t('field.statusBar.mode.label') },
      { key: 'policy', label: t('field.statusBar.policy.label') },
      { key: 'ctx', label: t('field.statusBar.ctx.label') },
      { key: 'cwd', label: t('field.statusBar.cwd.label') },
      { key: 'session', label: t('field.statusBar.session.label') },
    ]

    const tuiSection: SettingsSectionSpec = {
      id: 'tui',
      title: t('section.tui.title'),
      subtitle: t('section.tui.subtitle'),
      order: 35,
      groups: [
        {
          id: 'status-bar',
          title: t('group.statusBar.title'),
          description: t('group.statusBar.description'),
        },
        {
          id: 'motion',
          title: t('group.motion.title'),
          description: t('group.motion.description'),
        },
      ],
      fields(): SettingsField[] {
        return [
          {
            type: 'switch',
            key: 'reasoningDefaultOpen',
            label: t('field.reasoningDefaultOpen.label'),
            help: t('field.reasoningDefaultOpen.help'),
          },
          {
            type: 'switch',
            key: 'toolDefaultOpen',
            label: t('field.toolDefaultOpen.label'),
            help: t('field.toolDefaultOpen.help'),
          },
          {
            type: 'select',
            key: 'processFold',
            label: t('field.processFold.label'),
            help: t('field.processFold.help'),
            options: [
              { value: 'compact', label: t('option.processFold.compact') },
              { value: 'standard', label: t('option.processFold.standard') },
              { value: 'detailed', label: t('option.processFold.detailed') },
              { value: 'verbose', label: t('option.processFold.verbose') },
            ],
          },
          {
            type: 'select',
            key: 'collapseTiming',
            label: t('field.collapseTiming.label'),
            help: t('field.collapseTiming.help'),
            options: [
              { value: 'completion', label: t('option.collapseTiming.completion') },
              { value: 'next-input', label: t('option.collapseTiming.nextInput') },
            ],
          },
          {
            type: 'select',
            key: 'foldedReplies',
            label: t('field.foldedReplies.label'),
            help: t('field.foldedReplies.help'),
            options: [
              { value: 'all', label: t('option.foldedReplies.all') },
              { value: 'final', label: t('option.foldedReplies.final') },
            ],
          },
          {
            type: 'switch',
            key: 'turnCompleteSound',
            label: t('field.turnCompleteSound.label'),
            help: t('field.turnCompleteSound.help'),
          },
          // 动效总开关与星光场：与桌面端共用 ui.motion，TUI 在会话内即时生效。
          {
            type: 'switch',
            key: 'motion.animations',
            label: t('field.motion.animations.label'),
            help: t('field.motion.animations.help'),
            group: 'motion',
          },
          {
            type: 'switch',
            key: 'motion.starfield',
            label: t('field.motion.starfield.label'),
            help: t('field.motion.starfield.help'),
            group: 'motion',
          },
          // 状态栏段开关用 statusBar.<段> 点号键：SettingsValues 本就是 Record，
          // 组只是展示层收拢（TUI 子页 / 桌面组头），保存链路与顶层字段零差别。
          ...STATUS_BAR_TOGGLE_META.map((meta) => ({
            type: 'switch' as const,
            key: `statusBar.${meta.key}`,
            label: meta.label,
            ...(meta.help === undefined ? {} : { help: meta.help }),
            group: 'status-bar',
          })),
        ]
      },
      values(): Values {
        return {
          reasoningDefaultOpen: prefs.ui.reasoningDefaultOpen,
          toolDefaultOpen: prefs.ui.toolDefaultOpen,
          processFold: prefs.ui.processFold,
          collapseTiming: prefs.ui.collapseTiming,
          foldedReplies: prefs.ui.foldedReplies,
          turnCompleteSound: prefs.ui.turnCompleteSound,
          'motion.animations': prefs.ui.motion.animations,
          'motion.starfield': prefs.ui.motion.starfield,
          ...Object.fromEntries(
            STATUS_BAR_TOGGLE_META.map((meta) => [`statusBar.${meta.key}`, prefs.ui.statusBar[meta.key]]),
          ),
        }
      },
      async save(key, value) {
        if (key === 'reasoningDefaultOpen') {
          // UiPrefsView 是必填字段的整对象契约，这里整份展开只换目标键，
          // writePrefs 落盘时对 ui 层做合并。成功回执走 { notice }（save 的
          // 老契约里返回字符串是失败原因，不能拿来当提示文案）。
          savePrefs({ ui: { ...prefs.ui, reasoningDefaultOpen: value === true } })
          return {
            notice: value === true ? t('save.reasoningOpen') : t('save.reasoningClosed'),
          }
        }
        if (key === 'toolDefaultOpen' || key === 'turnCompleteSound') {
          const field = key as 'toolDefaultOpen' | 'turnCompleteSound'
          savePrefs({ ui: { ...prefs.ui, [field]: value === true } })
          return {
            // 显式写两个键：动态模板 `save.${key}` 会让本地化闸认不出它们在用。
            notice: field === 'toolDefaultOpen' ? t('save.toolDefaultOpen') : t('save.turnCompleteSound'),
          }
        }
        if (key === 'processFold' || key === 'collapseTiming' || key === 'foldedReplies') {
          const raw = String(value)
          if (key === 'processFold' && !['compact', 'standard', 'detailed', 'verbose'].includes(raw)) {
            throw new Error(`无效的过程折叠档位 ${raw}`)
          }
          if (key === 'collapseTiming' && raw !== 'completion' && raw !== 'next-input') {
            throw new Error(`无效的折叠时机 ${raw}`)
          }
          if (key === 'foldedReplies' && raw !== 'all' && raw !== 'final') {
            throw new Error(`无效的回复保留档位 ${raw}`)
          }
          savePrefs({
            ui: {
              ...prefs.ui,
              [key]: raw,
            } as typeof prefs.ui,
          })
          return { notice: t('save.generic') }
        }
        if (key === 'motion.animations' || key === 'motion.starfield') {
          const field = key.slice('motion.'.length) as 'animations' | 'starfield'
          savePrefs({
            ui: { ...prefs.ui, motion: { ...prefs.ui.motion, [field]: value === true } },
          })
          return
        }
        if (key.startsWith('statusBar.')) {
          const segment = key.slice('statusBar.'.length)
          if (STATUS_BAR_TOGGLE_META.some((meta) => meta.key === segment)) {
            // 返回 void = 静默成功：开关在页面上当场翻面，状态栏在页后即时生效
            // （App 就地改 state），一条条弹回执反而吵。
            savePrefs({
              ui: { ...prefs.ui, statusBar: { ...prefs.ui.statusBar, [segment]: value === true } },
            })
            return
          }
        }
        throw new Error(`未知的设置项：${key}`)
      },
    }

    // ── 内置分区：上下文（门控参数与历史思考重放，落 config.yaml） ──────────────
    const contextSection: SettingsSectionSpec = {
      id: 'context',
      title: t('section.context.title'),
      subtitle: t('section.context.subtitle'),
      order: 37,
      fields(): SettingsField[] {
        return [
          {
            type: 'switch',
            key: 'enabled',
            label: t('field.context.enabled.label'),
            help: t('field.context.enabled.help'),
          },
          {
            type: 'number',
            key: 'pressureRatio',
            label: t('field.context.pressureRatio.label'),
            min: CONTEXT_TUNING_RANGES.pressureRatio.min,
            max: CONTEXT_TUNING_RANGES.pressureRatio.max,
            step: 0.01,
            advanced: false,
            help: t('field.context.pressureRatio.help'),
          },
          {
            type: 'number',
            key: 'idleMinutes',
            label: t('field.context.idleMinutes.label'),
            min: CONTEXT_TUNING_RANGES.idleMinutes.min,
            max: CONTEXT_TUNING_RANGES.idleMinutes.max,
            step: 1,
            advanced: false,
            help: t('field.context.idleMinutes.help'),
          },
          {
            type: 'number',
            key: 'pressureAdvanceChars',
            label: t('field.context.pressureAdvanceChars.label'),
            min: CONTEXT_TUNING_RANGES.pressureAdvanceChars.min,
            max: CONTEXT_TUNING_RANGES.pressureAdvanceChars.max,
            step: 1024,
            advanced: false,
            help: t('field.context.pressureAdvanceChars.help'),
          },
          {
            type: 'select',
            key: 'reasoningReplay',
            label: t('field.context.reasoningReplay.label'),
            options: REASONING_REPLAY_POLICIES.map((policy) => ({
              value: policy,
              label: reasoningReplayLabel(policy),
            })),
            help: t('field.context.reasoningReplay.help'),
          },
        ]
      },
      values(): Values {
        const tuning = readContextTuning()
        return {
          enabled: tuning.enabled,
          pressureRatio: tuning.pressureRatio,
          idleMinutes: tuning.idleMinutes,
          pressureAdvanceChars: tuning.pressureAdvanceChars,
          reasoningReplay: readReasoningReplay(),
        }
      },
      async save(key, value) {
        const doc = readConfigDoc() as unknown as Record<string, unknown>
        if (key === 'reasoningReplay') {
          const policy = String(value).trim() as ReasoningReplayPolicy
          if (!REASONING_REPLAY_POLICIES.includes(policy)) {
            throw new Error(`不支持的思考重放策略：${String(value)}`)
          }
          const llm = isRecord(doc['llm']) ? { ...doc['llm'] } : {}
          llm['reasoningReplay'] = policy
          doc['llm'] = llm
          writeConfigDoc(doc as unknown as ReturnType<typeof readConfigDoc>)
          invalidateConfigTuningCaches()
          return { notice: t('save.context') }
        }

        let nextValue: boolean | number
        if (key === 'enabled') {
          if (typeof value === 'boolean') nextValue = value
          else if (value === 'true' || value === 'false') nextValue = value === 'true'
          else throw new Error(`无效的开关值：${String(value)}`)
        } else if (key === 'pressureRatio' || key === 'idleMinutes' || key === 'pressureAdvanceChars') {
          const raw =
            typeof value === 'number'
              ? value
              : typeof value === 'string' && value.trim() !== ''
                ? Number(value)
                : Number.NaN
          if (!Number.isFinite(raw)) throw new Error(`无效的数值：${String(value)}`)
          const integer = key !== 'pressureRatio'
          const normalized = integer ? Math.round(raw) : raw
          const range = CONTEXT_TUNING_RANGES[key]
          if (normalized < range.min || normalized > range.max) {
            throw new Error(`超出合法区间 ${String(range.min)}–${String(range.max)}：${String(value)}`)
          }
          nextValue = normalized
        } else {
          throw new Error(`未知的设置项：${key}`)
        }

        const context = isRecord(doc['context']) ? { ...doc['context'] } : {}
        context[key] = nextValue
        doc['context'] = context
        writeConfigDoc(doc as unknown as ReturnType<typeof readConfigDoc>)
        invalidateConfigTuningCaches()
        return { notice: t('save.context') }
      },
    }

    // ── 内置分区：关于 ────────────────────────────────────────────────────────
    const about: SettingsSectionSpec = {
      id: 'about',
      title: t('section.about.title'),
      subtitle: t('section.about.subtitle'),
      order: 900,
      fields(): SettingsField[] {
        return [
          { type: 'info', label: t('field.version.label'), text: packageVersion() },
          {
            type: 'button',
            label: t('field.checkUpdate.label'),
            help: t('field.checkUpdate.help'),
            action: 'check-update',
          },
          {
            type: 'select',
            key: 'updateCheck',
            label: t('field.updateCheck.label'),
            options: updateCheckOptions(),
            help: t('field.updateCheck.help'),
          },
          {
            type: 'info',
            label: t('field.updateSource.label'),
            text: UPDATE_CHECK_URL,
            mono: true,
            copyable: true,
            help: t('field.updateSource.help'),
          },
          { type: 'info', label: t('field.kernelApiVersion.label'), text: String(KERNEL_API_VERSION), help: t('field.kernelApiVersion.help') },
          { type: 'info', label: t('field.configDir.label'), text: DSC_HOME, mono: true, copyable: true },
          { type: 'info', label: t('field.modelConfig.label'), text: activeConfigFile(), mono: true, copyable: true },
          { type: 'info', label: t('field.credentials.label'), text: CREDENTIALS_FILE, mono: true, copyable: true, help: t('field.credentials.help') },
          { type: 'info', label: t('field.skillsDir.label'), text: DSC_SKILLS_DIR, mono: true, copyable: true },
          { type: 'info', label: t('field.pluginsDir.label'), text: DSC_PLUGINS_DIR, mono: true, copyable: true },
        ]
      },
      values: () => ({ updateCheck: prefs.updateCheck }),
      async save(key, value) {
        if (key !== 'updateCheck') throw new Error(`未知的设置项：${key}`)
        const mode = String(value) as UpdateCheckMode
        if (!UPDATE_CHECK_MODES.includes(mode)) throw new Error(`不支持的检查时机：${value}`)
        savePrefs({ updateCheck: mode })
        // 桌面主进程每次排期都现读这个文件，所以这里不用通知它——改完下一拍就生效。
        return { notice: mode === 'off' ? t('save.updateCheckOff') : t('save.updateCheckOn', { label: updateCheckOptions().find((option) => option.value === mode)?.label ?? mode }) }
      },
      async action(name) {
        // 口径照其它分区：失败抛错（mutate 接住变成 { ok:false, error }），成功返回文案 + 可选载荷。
        if (name !== 'check-update') throw new Error(`关于分区不支持操作：${name}`)
        const result = await fetchLatestRelease()
        if (!result.ok) throw new Error(result.error)
        if (!result.update) return { notice: t('action.latest', { version: DSC_VERSION }) }
        const notice = t('action.newVersion', { version: result.info.version, current: DSC_VERSION })
        // 挑得出安装器就让界面给「立即更新」；挑不出（自托管源没有 assets、或资产名不合规）
        // 才退回打开发布页——别给一颗按下去没反应的按钮。
        const installer = pickInstaller(result.info.assets, result.info.version)
        if (installer === null) {
          return { notice, data: result.info.pageUrl === '' ? undefined : { kind: 'url', url: result.info.pageUrl } }
        }
        return { notice, data: { kind: 'update', version: result.info.version } }
      },
    }

    function register(section: SettingsSectionSpec, builtin: boolean): () => void {
      sections.set(section.id, section)
      if (builtin) builtinIds.add(section.id)
      ctx.transcript.touch()
      return () => {
        if (sections.get(section.id) === section) sections.delete(section.id)
        builtinIds.delete(section.id)
      }
    }

    for (const section of [general, models, presetsSection, skillsSection, archiveSection, usageSection, tuiSection, contextSection, about]) {
      register(section, true)
    }

    const service: SettingsService = {
      kernelApiVersion: KERNEL_API_VERSION,
      registerSection(section, options) {
        if (builtinIds.has(section.id)) {
          ctx.transcript.system(`插件试图覆盖内置设置分区 ${section.id}，已忽略`)
          return () => {}
        }
        // 第二参是「进桌面端设置页」的声明：落在分区自己的 inSettings 上（投影只认这一位），
        // 不覆盖插件传进来的对象，只做一份带上该位的浅拷贝。
        const spec = options?.inSettings === true ? { ...section, inSettings: true } : section
        return register(spec, false)
      },
      sections(): SettingsSectionView[] {
        return [...sections.values()]
          .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title))
          .map((section) => ({
            id: section.id,
            title: section.title,
            subtitle: section.subtitle,
            order: section.order ?? 100,
            groups: section.groups,
            builtin: section.inSettings === true || builtinIds.has(section.id),
            custom: section.custom === true,
            fields: section.fields(),
            // 并进父页的分区（终端环境）：只在声明了 parent 时才多这一位，其余分区的
            // 投影形状不变（界面通道的字段表是按名单核对的，不能给所有分区无谓加键）。
            ...(section.parent === undefined ? {} : { parent: section.parent }),
          }))
      },
      async values(id) {
        const section = sections.get(id)
        if (section === undefined) throw new Error(`设置分区不存在：${id}`)
        return section.values()
      },
      async save(id, key, value) {
        const section = sections.get(id)
        if (section === undefined) return { ok: false, error: `设置分区不存在：${id}` }
        if (builtinIds.has(id) && section.save === undefined) return { ok: false, error: `该设置分区不支持保存：${id}` }
        if (section.save === undefined) return { ok: false, error: `该设置分区不支持保存：${section.title}` }
        return mutateSave(async () => {
          const result = await section.save?.(key, value)
          ctx.transcript.touch()
          return result
        })
      },
      async action(id, name) {
        const section = sections.get(id)
        if (section === undefined) return { ok: false, error: `设置分区不存在：${id}` }
        if (section.action === undefined) return { ok: false, error: `该设置分区不支持操作：${section.title} / ${name}` }
        return mutate(async () => {
          const result = await section.action?.(name)
          ctx.transcript.touch()
          return result
        })
      },
      modelConfig(): ModelConfigView {
        return readModelConfig()
      },
      async discoverModels(provider: string): Promise<string[]> {
        const entry = config.providers[provider]
        if (entry === undefined) throw new Error(`端点不存在：${provider}`)
        return discoverModels(entry.baseUrl, entry.apiKey)
      },
      async testConnection(provider: string, model?: string): Promise<ConnectionTestView> {
        const entry = config.providers[provider]
        if (entry === undefined) throw new Error(`端点不存在：${provider}`)
        if (entry.apiKey === '') {
          throw new Error(`端点 ${provider} 未配置可用的 API key，请先填写后再测试连接。`)
        }
        const pick = pickProbeModel(provider, entry.models, model, {
          provider: config.defaultProvider,
          model: config.defaultModel,
        })
        if (pick === '') throw new Error(`端点 ${provider} 暂无模型，请先添加模型后再测试连接。`)
        // 路由按这个端点平时那份组（档位取「默认」）：测试要回答的是「现在能不能通」，
        // 不是「某个思考档位能不能通」——档位另有一套失败理由，那属于另一个问题。
        const route = ctx.llm.routeTo(provider, pick, 'default')
        // 走 llm 服务派发：与正常对话同一个适配器、同一份归因头（端点要什么头就带什么头），
        // 所以这次测试的结论就是「发一条消息会不会失败」的结论。
        const outcome = await testConnection(route, (api, request, handlers) =>
          ctx.llm.stream(api, request, handlers),
        )
        return { ...outcome, model: pick }
      },

      saveProvider(draft: ProviderDraft): SettingsMutation {
        return mutateWith(() => {
          const name = upsertProvider(draft.oldName, draft)
          reloadLive()
          return draft.oldName === null ? `已添加端点 ${name}` : `已保存端点 ${name}`
        })
      },
      removeProvider(name: string): SettingsMutation {
        return mutateWith(() => {
          deleteProvider(name)
          reloadLive()
          return `已删除端点 ${name}`
        })
      },
      setProviderKey(name: string, apiKey: string | null): SettingsMutation {
        return mutateWith(() => {
          const doc = readModelConfig().providers.find((entry) => entry.name === name)
          if (doc === undefined) throw new Error(`端点不存在：${name}`)
          const notice = writeProviderKey(doc.keyRef, apiKey)
          reloadLive()
          return notice
        })
      },
      setConfigFile(path: string): SettingsMutation {
        return mutateWith(() => {
          // 空串 = 回出厂那份（设置页那条「恢复默认」走这里）
          if (path.trim() === '') {
            savePrefs({ configFile: '' })
            invalidateActiveConfigFile()
            reloadLive()
            return `已恢复默认配置：${DEFAULT_CONFIG_FILE}`
          }
          if (!isAbsolute(path)) throw new Error('请选择绝对路径的配置文件。')
          if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`无法读取文件：${path}`)
          // 用与读配置同一支容错解析（`!!` 之类的标签它会剥掉再试）：能解析但没 providers 与
          // 压根解析不出内容，是两种毛病，分别给一句能对症的话。
          const doc = parseTolerantYaml(readFileSync(path, 'utf8'))
          const providers = (doc as { providers?: unknown }).providers
          if (typeof providers !== 'object' || providers === null || Object.keys(providers).length === 0) {
            throw new Error(
              Object.keys(doc).length === 0
                ? '无法解析该文件：它不是有效的 YAML，或文件为空。'
                : '该文件缺少 providers 配置，不是有效的模型配置文件。',
            )
          }
          // 校验全过才落偏好：写失败/写坏的文件不许换上去（换了会让端点整份空掉）
          savePrefs({ configFile: path })
          invalidateActiveConfigFile()
          reloadLive()
          return `已切换配置文件：${path}`
        })
      },
      setDefaultModel(provider: string, model: string): SettingsMutation {
        return mutateWith(() => {
          // 先在运行期校验并切换当前会话，成功后才落盘：没配密钥的端点不进运行期
          // （core/config.ts 的 toProvider 拦下），反过来先写文件会留下
          // 「回执说失败、config.yaml 却已改」的残局（旧界面同样能触发）。
          ctx.llm.setModel(provider, model)
          writeDefaultModel(provider, model)
          reloadLive()
          return `默认模型已设为 ${provider}/${model}`
        })
      },
      prefs() {
        return prefs
      },
      setPrefs(patch: Partial<DscPrefs>) {
        const next = savePrefs(patch)
        // 权限两项只写「新会话默认」，绝不动当前会话（2026-10-28 按会话隔离）：
        // 写偏好顺手改当前会话，等于把「改默认」变成「改这一条会话」。
        if (patch.defaultEffort !== undefined && patch.defaultEffort !== null) {
          ctx.llm.setEffort(next.defaultEffort ?? 'default')
        }
        return next
      },
      watchPrefs(listener: (prefs: DscPrefs) => void) {
        prefListeners.add(listener)
        return () => {
          prefListeners.delete(listener)
        }
      },
      about() {
        return {
          version: packageVersion(),
          apiVersion: KERNEL_API_VERSION,
          home: DSC_HOME,
          skillsDir: DSC_SKILLS_DIR,
          pluginsDir: DSC_PLUGINS_DIR,
        }
      },
    }

    /** 同步 mutate（契约里模型方法返回同步值，内部仍要兜住异常）。 */
    function mutateWith(work: () => string): SettingsMutation {
      try {
        const notice = work()
        ctx.transcript.touch()
        return { ok: true, notice }
      } catch (error) {
        return { ok: false, error: err(error) }
      }
    }

    // 权限模式与审阅者不再在启动时写成全局值（2026-10-28）：它们按会话存，
    // 偏好里的 defaultPolicy/defaultReviewer 只给「还没钉过的会话」当默认值，
    // 由 approval / permission-presets 在第一次读取时钉进会话。
    // 思考强度也按会话存（2026-10-28 同批）：偏好里的 defaultEffort 只给新会话当默认值，
    // 启动时不再把它写成当前会话的档位。
    if (prefs.marketSources.length === 0) {
      // 首次使用给一份默认市场源，技能中心的「市场」tab 才不是空的
      savePrefs({ marketSources: [...DEFAULT_MARKET_SOURCES] })
    }

    ctx.provide('settings', service)
  },
}
