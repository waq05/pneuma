/**
 * TUI 私有偏好（主题 / 选区 / 滚轮 / 键位覆盖）：存在 `$DSC_HOME/tui-prefs.json`。
 *
 * 为什么不放进共享 `ui` prefs：这些是终端界面自己的表现项，桌面端不消费；共享
 * `UiPrefsView` 的字段由 settings 插件统一校验与同步，终端壳在这里单开一文件，
 * 避免为一个 TUI 主题 id 改核心读档契约。读写都吞异常（坏档/没权限按默认，不挡启动）。
 *
 * @module dsc-tui/app/tui-prefs
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface TuiLocalPrefs {
  /** 主题 id（见 `theme-presets.ts`）。 */
  theme?: string
  /** 鼠标拖选后自动复制（默认关；Ctrl+C 仍可复制）。 */
  copyOnSelect?: boolean
  /** 滚轮一格滚几行（1–10，默认 3）。 */
  mouseScrollSpeed?: number
  /** 键位覆盖（动作 id → combo / combo[] / null 解绑）。 */
  keybindingOverrides?: Record<string, string | string[] | null>
  /** 终端通知方式与条件（`notifications.ts` 同名取值）。 */
  notificationMethod?: string
  notificationCondition?: string
  /** 终端标题显示开关。 */
  terminalTitle?: boolean
  /** Vim 输入模式（/vim 或 Alt+M 切换）。 */
  vimMode?: boolean
  /** 主题是否跟随终端明暗自动选择（/theme auto）。 */
  themeAuto?: boolean
  /** 用户导入的自定义主题（serializeTheme 后的 JSON 字符串清单）。 */
  customThemes?: string[]
  /** 状态栏配置（statusline-config 序列化 JSON 字符串）。 */
  statusLine?: string
  /** 悬停链接/按钮时是否发 OSC 22 指针形状（缺省 true）。 */
  pointerShape?: boolean
  /** 是否启用 BiDi 隔离处理（缺省 false，只剥离危险控制符）。 */
  bidiIsolation?: boolean
  /** 图片预览协议偏好（缺省 auto）。 */
  imageProtocol?: 'auto' | 'kitty' | 'sixel' | 'iterm2' | 'halfblock'
  /** 输入框鼠标点选/拖选（缺省 true）。 */
  mouseSelection?: boolean
  /** 右键空白处/无选区时粘贴（缺省 true）。 */
  rightClickPaste?: boolean
  /** 中键粘贴（缺省 true）。 */
  middleClickPaste?: boolean
}

function prefsFile(): string {
  const home = process.env.DSC_HOME ?? join(homedir(), '.dsc')
  return join(home, 'tui-prefs.json')
}

/** 读 TUI 私有偏好；文件缺失/坏档/字段类型不对一律回空对象。 */
export function readTuiPrefs(): TuiLocalPrefs {
  try {
    const file = prefsFile()
    if (!existsSync(file)) return {}
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return {}
    const source = parsed as Record<string, unknown>
    const out: TuiLocalPrefs = {}
    if (typeof source.theme === 'string' && source.theme !== '') out.theme = source.theme
    if (typeof source.copyOnSelect === 'boolean') out.copyOnSelect = source.copyOnSelect
    if (typeof source.mouseScrollSpeed === 'number' && Number.isFinite(source.mouseScrollSpeed)) {
      out.mouseScrollSpeed = Math.max(1, Math.min(10, Math.round(source.mouseScrollSpeed)))
    }
    if (typeof source.keybindingOverrides === 'object' && source.keybindingOverrides !== null) {
      const overrides: Record<string, string | string[] | null> = {}
      for (const [key, value] of Object.entries(source.keybindingOverrides as Record<string, unknown>)) {
        if (typeof value === 'string' || value === null) overrides[key] = value
        else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
          overrides[key] = value as string[]
        }
      }
      if (Object.keys(overrides).length > 0) out.keybindingOverrides = overrides
    }
    if (typeof source.notificationMethod === 'string') out.notificationMethod = source.notificationMethod
    if (typeof source.notificationCondition === 'string') out.notificationCondition = source.notificationCondition
    if (typeof source.terminalTitle === 'boolean') out.terminalTitle = source.terminalTitle
    if (typeof source.vimMode === 'boolean') out.vimMode = source.vimMode
    if (typeof source.themeAuto === 'boolean') out.themeAuto = source.themeAuto
    if (Array.isArray(source.customThemes)) {
      const themes = source.customThemes
        .filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 64 * 1024)
        .slice(0, 16)
      if (themes.length > 0) out.customThemes = themes
    }
    if (typeof source.statusLine === 'string' && source.statusLine.length <= 64 * 1024) out.statusLine = source.statusLine
    if (typeof source.pointerShape === 'boolean') out.pointerShape = source.pointerShape
    if (typeof source.bidiIsolation === 'boolean') out.bidiIsolation = source.bidiIsolation
    if (
      source.imageProtocol === 'auto' ||
      source.imageProtocol === 'kitty' ||
      source.imageProtocol === 'sixel' ||
      source.imageProtocol === 'iterm2' ||
      source.imageProtocol === 'halfblock'
    ) {
      out.imageProtocol = source.imageProtocol
    }
    if (typeof source.mouseSelection === 'boolean') out.mouseSelection = source.mouseSelection
    if (typeof source.rightClickPaste === 'boolean') out.rightClickPaste = source.rightClickPaste
    if (typeof source.middleClickPaste === 'boolean') out.middleClickPaste = source.middleClickPaste
    return out
  } catch {
    return {}
  }
}

/** 合并写回 TUI 私有偏好；失败静默（下次启动仍能起，不让偏好挡住界面）。 */
export function saveTuiPrefs(patch: Partial<TuiLocalPrefs>): void {
  try {
    const file = prefsFile()
    const current = readTuiPrefs()
    const next: TuiLocalPrefs = { ...current, ...patch }
    if (next.theme === undefined) delete next.theme
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    // 偏好不是关键路径：写不进就用默认，不抛给界面
  }
}
