/**
 * 键位路由：把 Ink 的按键事件按「当前界面上下文」解析成动作 id。
 *
 * `keybinding-model.ts` 负责注册表、解析、覆盖与冲突检测；这一层只做输入层真正需要的
 * 查表：同一上下文里具体动作优先于 global，多个命中按注册表顺序稳定取首个。
 * App / Composer 用 `routeKey` 取代硬编码的 `if (key.ctrl && input === 'x')`，
 * 用户覆盖（`tui-prefs.json` 的 keybindingOverrides）才会真正改变输入行为。
 *
 * @module dsc-tui/app/key-router
 */
import { matchKeyCombo, type KeyContext, type KeyEventLike, type Keymap } from './keybinding-model.js'

/** Ink useInput 的按键字段里与键位匹配有关的那部分。 */
export interface InkKeyLike {
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
  return?: boolean
  escape?: boolean
  tab?: boolean
  backspace?: boolean
  delete?: boolean
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  pageUp?: boolean
  pageDown?: boolean
  home?: boolean
  end?: boolean
}

/** 把 Ink 事件转成 keybinding-model 认识的形状（不修改原对象）。 */
export function keyEventFromInk(input: string, key: InkKeyLike = {}): KeyEventLike {
  return {
    input,
    ...(key.ctrl === true ? { ctrl: true } : {}),
    // Ink 的 meta 位在 Windows/Linux 上就是 Alt（且裸 Esc 也会带 meta）：
    // 非裸 Esc 时映射成 alt，键位表里的 Alt+E/X/S 等才匹配得上；裸 Esc 丢弃 meta。
    ...(key.meta === true && key.escape !== true ? { alt: true } : {}),
    ...(key.shift === true ? { shift: true } : {}),
    ...(key.return === true ? { return: true } : {}),
    ...(key.escape === true ? { escape: true } : {}),
    ...(key.tab === true ? { tab: true } : {}),
    ...(key.backspace === true ? { backspace: true } : {}),
    ...(key.delete === true ? { delete: true } : {}),
    ...(key.upArrow === true ? { upArrow: true } : {}),
    ...(key.downArrow === true ? { downArrow: true } : {}),
    ...(key.leftArrow === true ? { leftArrow: true } : {}),
    ...(key.rightArrow === true ? { rightArrow: true } : {}),
    ...(key.pageUp === true ? { pageUp: true } : {}),
    ...(key.pageDown === true ? { pageDown: true } : {}),
    ...(key.home === true ? { home: true } : {}),
    ...(key.end === true ? { end: true } : {}),
  }
}

/** 一个事件在给定上下文里匹配到的全部动作（按优先级：具体上下文 → global → 注册表顺序）。 */
export function matchingActions(
  keymap: Keymap,
  contexts: readonly KeyContext[],
  event: KeyEventLike,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const context of contexts) {
    for (const pass of ['context', 'global'] as const) {
      for (const entry of keymap.entries) {
        if (entry.action.context !== (pass === 'context' ? context : 'global')) continue
        if (seen.has(entry.action.id)) continue
        if (matchKeyCombo(event, entry)) {
          seen.add(entry.action.id)
          out.push(entry.action.id)
        }
      }
    }
  }
  return out
}

/** 解析一次按键 → 动作 id（没有命中返回 null）。 */
export function routeKey(
  keymap: Keymap,
  contexts: KeyContext | readonly KeyContext[],
  input: string,
  key: InkKeyLike = {},
): string | null {
  const list = Array.isArray(contexts) ? contexts : [contexts as KeyContext]
  const matches = matchingActions(keymap, list, keyEventFromInk(input, key))
  return matches[0] ?? null
}

/** 动作是否命中（便捷判断；覆盖被解绑后自动返回 false）。 */
export function isAction(
  keymap: Keymap,
  contexts: KeyContext | readonly KeyContext[],
  actionId: string,
  input: string,
  key: InkKeyLike = {},
): boolean {
  return routeKey(keymap, contexts, input, key) === actionId
}

/** 读取某动作当前生效的键位展示串（给页脚提示用；未覆盖/解绑时按注册表）。 */
export function keyHintFor(keymap: Keymap, actionId: string, fallback: string): string {
  const entry = keymap.byId[actionId]
  if (entry === undefined || entry.labels.length === 0) return fallback
  return entry.labels[0] ?? fallback
}

/** 某个上下文里所有动作的键位提示（动作 id → 首选展示串），供动态页脚/帮助展示。 */
export function contextKeyHints(
  keymap: Keymap,
  contexts: readonly KeyContext[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const context of contexts) {
    for (const entry of keymap.entries) {
      if (entry.action.context !== context && entry.action.context !== 'global') continue
      const label = entry.labels[0]
      if (label !== undefined && out[entry.action.id] === undefined) out[entry.action.id] = label
    }
  }
  return out
}
