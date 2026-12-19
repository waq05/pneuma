/**
 * 「外观」与「交互与通知」两页（从原来塞在「通用」页尾的 `AppearanceRows` 拆出来）。
 *
 * 两页都只改壳的界面偏好（`getUiPrefs` / `setUiPrefs`），不新增宿主分区 id：
 *   - 外观：主题、正文字体、代码字体、字号、密度；
 *   - 交互与通知：过程折叠、折叠时机、收起后回复、思考行/工具卡默认态、任务提醒。
 *
 * 每一行都挂 `SearchRow`：搜索跳转后滚动到行、拿焦点并高亮约 2 秒（见 search-target.tsx）。
 * 主题选择器只有一个下拉（跟随系统 / 浅色 / 深色 / Claude），选项来自契约主题表；
 * 以后加主题只改 `contract/theme.ts` 与 `tokens.css`，这里的列表自动多一项。
 *
 * @module dsc-ui-shell/plugins/settings/appearance
 */
import { useEffect, useState, type ReactNode } from 'react'
import {
  FONT_LIST_MAX_CHARS,
  FONT_SIZE_PX_DEFAULT,
  FONT_SIZE_PX_MAX,
  FONT_SIZE_PX_MIN,
  THEME_IDS,
  createT,
  normalizeFontList,
  normalizeMotionPrefs,
  normalizeTextSizePx,
  normalizeThemeMode,
  textSizePxFromLegacy,
  requestAppearance,
  useHostChannel,
  type AppearancePatch,
  type ThemeMode,
  type UiPrefsView,
} from '@dsc/ui'
import {
  COMPLETION_SOUND_VARIANTS,
  Select,
  errText as text,
  playCompletionSound,
} from '@dsc/ui-primitives'
import { SearchRow } from './search-target'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 面板里那几项的本地形态（归一化的权威在壳的 appearance.ts，这里只为自己画控件）。 */
interface Appearance {
  themeMode: ThemeMode
  /** 正文字号（px，10–22）——字号的真源；`fontSize` 倍率由它派生，这里不再写。 */
  textSizePx: number
  /** 正文字体列表（已归一；空串 = 用内置栈）。 */
  textFontFamily: string
  /** 代码字体列表（已归一；空串 = 用内置栈）。 */
  codeFontFamily: string
  density: 'compact' | 'standard' | 'roomy'
  /** 动效总开关与星光场开关（与宿主 ui.motion 同形）。 */
  motion: UiPrefsView['motion']
  /** 过程折叠程度（紧凑/标准/详细/完全展开）——消息流整轮折叠的能力表。 */
  processFold: 'compact' | 'standard' | 'detailed' | 'verbose'
  /** 折叠时机：跑完立刻收起，还是等下次发言、它不再是最后一轮时才收起。 */
  collapseTiming: UiPrefsView['collapseTiming']
  /** 收起后还显示哪些助手回复：全部，还是只留这一轮的最终回答。 */
  foldedReplies: UiPrefsView['foldedReplies']
  /** 定稿的思考行默认展开吗。 */
  reasoningOpen: boolean
  /** 工具卡默认展开吗。 */
  toolOpen: boolean
  /** 一轮结束（完成 / 失败 / 停下来等人）响一声提示音吗。 */
  turnCompleteSound: boolean
  /** 提示音的音色编号（下拉选项来自发声表的 `COMPLETION_SOUND_VARIANTS`）。 */
  turnCompleteSoundVariant: number
  /** 窗口不在前台时，一轮结束弹一条系统通知吗。 */
  turnCompleteNotify: boolean
}

/**
 * 把宿主回读的偏好归一成这一份。
 *
 * 为什么在这里再归一一次、而不 import 壳的 `appearance.ts`：那个模块被插件 bundle 内联
 * 一份就会多出一组模块级状态（见 plugin-api 里 `requestAppearance` 的注释）。
 * 归一规则本身从契约层取，这里只做「缺哪个字段、兜哪个默认」。
 */
function normalizePrefs(prefs: Partial<UiPrefsView> | null | undefined): Appearance {
  return {
    themeMode: normalizeThemeMode(prefs?.themeMode),
    // 新档存 px；旧档只有倍率（`fontSize`），按 14px 基准换算，认不出就用默认。
    textSizePx:
      typeof prefs?.textSizePx === 'number'
        ? normalizeTextSizePx(prefs.textSizePx)
        : (textSizePxFromLegacy(prefs?.fontSize) ?? FONT_SIZE_PX_DEFAULT),
    textFontFamily: normalizeFontList(prefs?.textFontFamily),
    codeFontFamily: normalizeFontList(prefs?.codeFontFamily),
    density: prefs?.density === 'compact' || prefs?.density === 'roomy' ? prefs.density : 'standard',
    motion: normalizeMotionPrefs(prefs?.motion),
    processFold:
      prefs?.processFold === 'compact' || prefs?.processFold === 'detailed' || prefs?.processFold === 'verbose'
        ? prefs.processFold
        : 'standard',
    // 兜底口径与宿主一致：时机回落 completion，收起后回落 all（不是 final）。
    collapseTiming: prefs?.collapseTiming === 'next-input' ? 'next-input' : 'completion',
    foldedReplies: prefs?.foldedReplies === 'final' ? 'final' : 'all',
    reasoningOpen: prefs?.reasoningDefaultOpen === true,
    toolOpen: prefs?.toolDefaultOpen === true,
    // 任务提醒三项：兜底口径与宿主（core/prefs.ts）一致——两个开关默认开、音色回落 1；
    // 音色只认有限的数字，坏值（NaN / Infinity / 字符串）一律回落 1。
    turnCompleteSound: prefs?.turnCompleteSound !== false,
    turnCompleteSoundVariant:
      typeof prefs?.turnCompleteSoundVariant === 'number' && Number.isFinite(prefs.turnCompleteSoundVariant)
        ? prefs.turnCompleteSoundVariant
        : 1,
    turnCompleteNotify: prefs?.turnCompleteNotify !== false,
  }
}

/**
 * 共用状态：读一次偏好、改一项先落界面再写宿主、失败回滚并提示。
 *
 * 两页各自挂载时各读一次；切换页面会重新读最新偏好（写成功广播 `shell.uiprefs`）。
 */
function useAppearancePreferences(): {
  appearance: Appearance | null
  note: string
  change: (patch: Partial<Appearance> & Record<string, unknown>) => void
} {
  const channel = useHostChannel()
  const [appearance, setAppearance] = useState<Appearance | null>(null)
  const [note, setNote] = useState('')

  useEffect(() => {
    let alive = true
    setNote('')
    void channel
      .invoke<UiPrefsView>('getUiPrefs')
      .then((prefs) => {
        if (alive) setAppearance(normalizePrefs(prefs))
      })
      .catch((error: unknown) => {
        if (alive) setNote(t('settings.ui.appearanceFailed', { message: text(error) }))
      })
    return () => {
      alive = false
    }
  }, [channel])

  /**
   * 改一项：**先落到界面上再写宿主**——外观是"跟手"的设置，等写入回来才变会有一顿。
   * 写失败就回滚显示并说明原因（不能显示成一个没生效的值）。
   * 写成功后广播 `shell.uiprefs`：消息流那边自己读一次。
   */
  const change = (patch: Partial<Appearance> & Record<string, unknown>): void => {
    if (appearance === null) return
    const next = { ...appearance, ...patch }
    setAppearance(next)
    const appearanceKeys = [
      'themeMode',
      'textSizePx',
      'textFontFamily',
      'codeFontFamily',
      'density',
      'motion',
    ] as const
    const appearanceOnly = Object.fromEntries(
      Object.entries(patch).filter(([key]) => (appearanceKeys as readonly string[]).includes(key)),
    )
    if (Object.keys(appearanceOnly).length > 0) requestAppearance(appearanceOnly as AppearancePatch)
    void channel
      .invoke('setUiPrefs', [patch])
      .then(() => {
        window.dispatchEvent(new CustomEvent('shell.uiprefs'))
      })
      .catch((error: unknown) => {
        setAppearance(appearance)
        requestAppearance(appearance)
        setNote(t('settings.ui.writeFailed', { message: text(error) }))
      })
  }

  return { appearance, note, change }
}

/** 主题下拉的选项：跟随系统在最先，其余按「浅色 → 深色 → 其它主题」排。 */
const THEME_ORDER: readonly ThemeMode[] = [
  'system',
  'light',
  'dark',
  ...THEME_IDS.filter((id) => id !== 'light' && id !== 'dark'),
]

function themeOptionLabel(mode: ThemeMode): string {
  if (mode === 'system') return t('settings.ui.theme.system')
  if (mode === 'light') return t('settings.ui.theme.light')
  if (mode === 'dark') return t('settings.ui.theme.dark')
  return t('settings.ui.theme.claude')
}

/**
 * 提醒音的音色下拉：名字直接取发声参数表那一份（`COMPLETION_SOUND_VARIANTS` 的 `name`），
 * 不另抄一张表——加一个音色只改发声模块，设置页跟着多一项。
 */
const SOUND_VARIANT_OPTIONS = COMPLETION_SOUND_VARIANTS.map((variant) => ({
  value: String(variant.id),
  label: variant.name,
}))

/**
 * 一行字体输入框：本地草稿 + 失焦 / 回车提交。
 *
 * 为什么不能把 `value` 直接绑到 appearance 上：外观是「改完即时落到 `<html>`」的，
 * 每敲一个字母都会走一次 `setUiPrefs` 落盘，输入一个字体名要写十几次档。所以这里
 * 打字只改草稿，失焦或回车才归一（`normalizeFontList`：去重、加引号、超长回空）并提交，
 * 归一结果同时回填草稿——用户看到的正是真正生效的那串。Escape 丢掉草稿，显示回当前值。
 *
 * 空串是合法值（= 用内置字体栈），不拦。
 */
function FontRow(props: {
  searchId: string
  label: string
  help: string
  placeholder: string
  value: string
  onCommit: (next: string) => void
}): ReactNode {
  const [draft, setDraft] = useState<string | null>(null)
  // 真值一变就把草稿丢掉，显示回 `value`：
  //   - 提交成功时归一结果就是 value，清成 null 显示的是同一个串，界面不跳；
  //   - 写盘失败回滚时 value 变回旧值，草稿跟着回落，输入框不会显示一串没生效的字。
  useEffect(() => {
    setDraft(null)
  }, [props.value])
  const commit = (typed: string): void => {
    const next = normalizeFontList(typed)
    setDraft(next)
    if (next !== props.value) props.onCommit(next)
  }
  return (
    <SearchRow id={props.searchId} className="setting-row">
      <div className="setting-text">
        <div className="setting-label">{props.label}</div>
        <div className="setting-help">{props.help}</div>
      </div>
      <div className="setting-control">
        <input
          className="setting-input"
          type="text"
          aria-label={props.label}
          placeholder={props.placeholder}
          spellCheck={false}
          autoComplete="off"
          maxLength={FONT_LIST_MAX_CHARS}
          value={draft ?? props.value}
          onChange={(event) => {
            setDraft(event.target.value)
          }}
          onBlur={(event) => {
            // 读 DOM 值而不是读草稿 state：回车触发的 blur 与最后一次输入的 setState
            // 可能在同一批里，读 state 会拿到上一帧的值。
            commit(event.currentTarget.value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.currentTarget.blur()
            } else if (event.key === 'Escape') {
              // 不 blur：清掉草稿后输入框显示回当前值，也不会触发一次多余的落盘。
              setDraft(null)
            }
          }}
        />
      </div>
    </SearchRow>
  )
}

/** 外观页：主题、正文字体、代码字体、字号、密度。 */
export function AppearancePage(): ReactNode {
  const { appearance, note, change } = useAppearancePreferences()
  if (appearance === null) {
    return <div className="settings-empty">{note === '' ? t('settings.ui.appearanceLoading') : note}</div>
  }
  return (
    <div className="settings-page-sections">
      <section className="settings-section-block">
        <div className="settings-group-title">{t('settings.ui.interfaceTitle')}</div>
        <div className="settings-fields settings-card">
          <SearchRow id="appearance:theme" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.theme')}</div>
              <div className="setting-help">{t('settings.ui.themeHelp')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.theme')}
                value={appearance.themeMode}
                options={THEME_ORDER.map((mode) => ({ value: mode, label: themeOptionLabel(mode) }))}
                onPick={(next) => {
                  if (next === appearance.themeMode) return
                  change({ themeMode: next })
                }}
              />
            </div>
          </SearchRow>
          <FontRow
            searchId="appearance:textFontFamily"
            label={t('settings.ui.fontFamily.text.label')}
            help={t('settings.ui.fontFamily.text.help')}
            placeholder={t('settings.ui.fontFamily.text.placeholder')}
            value={appearance.textFontFamily}
            onCommit={(next) => {
              change({ textFontFamily: next })
            }}
          />
          <FontRow
            searchId="appearance:codeFontFamily"
            label={t('settings.ui.fontFamily.code.label')}
            help={t('settings.ui.fontFamily.code.help')}
            placeholder={t('settings.ui.fontFamily.code.placeholder')}
            value={appearance.codeFontFamily}
            onCommit={(next) => {
              change({ codeFontFamily: next })
            }}
          />
          <SearchRow id="appearance:fontSize" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.fontSize')}</div>
              <div className="setting-help">{t('settings.ui.fontSizeHelp')}</div>
            </div>
            <div className="setting-control">
              <input
                className="font-scale-range"
                type="range"
                aria-label={t('settings.ui.fontSize')}
                min={FONT_SIZE_PX_MIN}
                max={FONT_SIZE_PX_MAX}
                step={1}
                value={appearance.textSizePx}
                onChange={(event) => {
                  change({ textSizePx: Number(event.target.value) })
                }}
              />
              <span className="font-scale-value">{appearance.textSizePx} px</span>
            </div>
          </SearchRow>
          <SearchRow id="appearance:density" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.density')}</div>
              <div className="setting-help">{t('settings.ui.densityHelp')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.density')}
                value={appearance.density}
                options={[
                  { value: 'compact', label: t('settings.ui.option.compact') },
                  { value: 'standard', label: t('settings.ui.option.standard') },
                  { value: 'roomy', label: t('settings.ui.option.roomy') },
                ]}
                onPick={(next) => {
                  change({ density: next })
                }}
              />
            </div>
          </SearchRow>
        </div>
      </section>
      <section className="settings-section-block">
        <div className="settings-group-title">{t('settings.ui.motionTitle')}</div>
        <div className="settings-fields settings-card">
          <SearchRow id="appearance:motionAnimations" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.motion.animations')}</div>
              <div className="setting-help">{t('settings.ui.motion.animationsHelp')}</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                className={`switch${appearance.motion.animations ? ' on' : ''}`}
                role="switch"
                aria-checked={appearance.motion.animations}
                aria-label={t('settings.ui.motion.animations')}
                onClick={() => {
                  change({ motion: { ...appearance.motion, animations: !appearance.motion.animations } })
                }}
              />
            </div>
          </SearchRow>
          <SearchRow id="appearance:motionStarfield" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.motion.starfield')}</div>
              <div className="setting-help">{t('settings.ui.motion.starfieldHelp')}</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                className={`switch${appearance.motion.starfield ? ' on' : ''}`}
                role="switch"
                aria-checked={appearance.motion.starfield}
                aria-label={t('settings.ui.motion.starfield')}
                onClick={() => {
                  change({ motion: { ...appearance.motion, starfield: !appearance.motion.starfield } })
                }}
              />
            </div>
          </SearchRow>
        </div>
      </section>
      {note === '' ? null : <div className="settings-note error">{note}</div>}
    </div>
  )
}

/** 交互与通知页：对话折叠 + 任务提醒。 */
export function InteractionPage(): ReactNode {
  const { appearance, note, change } = useAppearancePreferences()
  if (appearance === null) {
    return <div className="settings-empty">{note === '' ? t('settings.ui.appearanceLoading') : note}</div>
  }
  return (
    <div className="settings-page-sections">
      <section className="settings-section-block">
        <div className="settings-group-title">{t('settings.ui.foldTitle')}</div>
        <div className="settings-fields settings-card">
          <SearchRow id="interaction:processFold" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.fold.label')}</div>
              <div className="setting-help">{t('settings.ui.fold.help')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.fold.label')}
                value={appearance.processFold}
                options={[
                  { value: 'compact', label: t('settings.ui.option.compact') },
                  { value: 'standard', label: t('settings.ui.option.standard') },
                  { value: 'detailed', label: t('settings.ui.option.detailed') },
                  { value: 'verbose', label: t('settings.ui.option.verbose') },
                ]}
                onPick={(next) => {
                  change({ processFold: next })
                }}
              />
            </div>
          </SearchRow>
          <SearchRow id="interaction:collapseTiming" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.collapseTiming.label')}</div>
              <div className="setting-help">{t('settings.ui.collapseTiming.help')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.collapseTiming.label')}
                value={appearance.collapseTiming}
                options={[
                  { value: 'completion', label: t('settings.ui.collapseTiming.option.completion') },
                  { value: 'next-input', label: t('settings.ui.collapseTiming.option.nextInput') },
                ]}
                onPick={(next) => {
                  change({ collapseTiming: next })
                }}
              />
            </div>
          </SearchRow>
          <SearchRow id="interaction:foldedReplies" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.foldedReplies.label')}</div>
              <div className="setting-help">{t('settings.ui.foldedReplies.help')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.foldedReplies.label')}
                value={appearance.foldedReplies}
                options={[
                  { value: 'all', label: t('settings.ui.foldedReplies.option.all') },
                  { value: 'final', label: t('settings.ui.foldedReplies.option.final') },
                ]}
                onPick={(next) => {
                  change({ foldedReplies: next })
                }}
              />
            </div>
          </SearchRow>
          <SearchRow id="interaction:reasoning" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.reasoning.label')}</div>
              <div className="setting-help">{t('settings.ui.reasoning.help')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.reasoning.aria')}
                value={appearance.reasoningOpen ? 'open' : 'folded'}
                options={[
                  { value: 'folded', label: t('settings.ui.option.folded') },
                  { value: 'open', label: t('settings.ui.option.open') },
                ]}
                onPick={(next) => {
                  change({ reasoningDefaultOpen: next === 'open' })
                }}
              />
            </div>
          </SearchRow>
          <SearchRow id="interaction:tools" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.tools.label')}</div>
              <div className="setting-help">{t('settings.ui.tools.help')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.tools.aria')}
                value={appearance.toolOpen ? 'open' : 'folded'}
                options={[
                  { value: 'folded', label: t('settings.ui.option.folded') },
                  { value: 'open', label: t('settings.ui.option.open') },
                ]}
                onPick={(next) => {
                  change({ toolDefaultOpen: next === 'open' })
                }}
              />
            </div>
          </SearchRow>
        </div>
      </section>
      <section className="settings-section-block">
        <div className="settings-group-title">{t('settings.ui.notifyTitle')}</div>
        <div className="settings-fields settings-card">
          <SearchRow id="interaction:notifySound" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.notifySound.label')}</div>
              <div className="setting-help">{t('settings.ui.notifySound.help')}</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                className={`switch${appearance.turnCompleteSound ? ' on' : ''}`}
                role="switch"
                aria-checked={appearance.turnCompleteSound}
                aria-label={t('settings.ui.notifySound.label')}
                onClick={() => {
                  change({ turnCompleteSound: !appearance.turnCompleteSound })
                }}
              />
            </div>
          </SearchRow>
          <SearchRow id="interaction:notifyVariant" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.notifyVariant.label')}</div>
              <div className="setting-help">{t('settings.ui.notifyVariant.help')}</div>
            </div>
            <div className="setting-control">
              <Select
                className="setting-select"
                ariaLabel={t('settings.ui.notifyVariant.aria')}
                value={String(appearance.turnCompleteSoundVariant)}
                options={SOUND_VARIANT_OPTIONS}
                onPick={(next) => {
                  const id = Number(next)
                  // 选中即试听：先响一声，再写偏好。不受上面那个开关管——关掉提醒音时也要能
                  // 挑音色（发声模块照响，开关判断在播放方，见 playCompletionSound 的注释）。
                  playCompletionSound(id)
                  change({ turnCompleteSoundVariant: id })
                }}
              />
            </div>
          </SearchRow>
          <SearchRow id="interaction:notifyBackground" className="setting-row">
            <div className="setting-text">
              <div className="setting-label">{t('settings.ui.notifyBackground.label')}</div>
              <div className="setting-help">{t('settings.ui.notifyBackground.help')}</div>
            </div>
            <div className="setting-control">
              <button
                type="button"
                className={`switch${appearance.turnCompleteNotify ? ' on' : ''}`}
                role="switch"
                aria-checked={appearance.turnCompleteNotify}
                aria-label={t('settings.ui.notifyBackground.label')}
                onClick={() => {
                  change({ turnCompleteNotify: !appearance.turnCompleteNotify })
                }}
              />
            </div>
          </SearchRow>
        </div>
      </section>
      {note === '' ? null : <div className="settings-note error">{note}</div>}
    </div>
  )
}
