/**
 * 语音文字的「受管区间」（纯函数，单测逐条钉住）。
 *
 * 实时识别时，服务端每来一条 `partial` 就用完整文本快照替换输入框里的「语音文字」；
 * 用户可能同时在打字（那时按钮进入识别中，最终结果只替换语音文字、保留用户输入）。
 * textarea 没有 Lexical 的节点，只能靠「起点 + 上次写入的文本 + 起点前的快照」定位：
 *
 * ```text
 * value = [起点前的 prefix][受管文字 written][用户后缀 / 其它内容]
 * ```
 *
 * 三条保守规则（宁可不写，也不在用户文字里乱插）：
 *   1. 起点之前的 `prefix` 不再原样匹配 → 用户改过语音文字之前的内容，锚点失效；
 *   2. 受管那段与 `written` 不再原样匹配 → 用户改过语音文字中间，最终结果不写入；
 *   3. 锚点失效时最终结果不追加到末尾（追加可能把整段话重复一遍），保留用户当前内容。
 *
 * @module dsc-ui-shell/composer/voice-text
 */

/** 一次录音在输入框里占用的受管区间。 */
export interface VoiceTextRegion {
  /** 受管文字的起点（= prefix.length）。 */
  start: number
  /** 录音开始那一刻起点之前的文本快照：用来判断锚点是否还成立。 */
  prefix: string
  /** 最近一次写进输入框的识别文本（空串 = 还没收到任何结果）。 */
  written: string
}

/** 一次改写的结果。`caret` 为 null 表示不要移动光标（用户接管时保留用户光标）。 */
export interface VoiceTextResult {
  value: string
  region: VoiceTextRegion
  caret: number | null
}

/** 录音开始：在光标处开一块空的受管区间。 */
export function beginVoiceText(value: string, caret: number): VoiceTextRegion {
  const start = Math.min(Math.max(caret, 0), value.length)
  return { start, prefix: value.slice(0, start), written: '' }
}

/** 受管区间是否仍然原样（起点前的内容与受管文字都没被用户改过）。 */
function regionIntact(value: string, region: VoiceTextRegion): boolean {
  if (!value.startsWith(region.prefix)) return false
  return value.slice(region.start, region.start + region.written.length) === region.written
}

/**
 * 写入一条中间结果（整段替换受管文字）。
 *
 * 锚点被用户动过就原样返回（`caret: null`），让调用方知道这条没写进去。
 */
export function applyVoiceText(value: string, region: VoiceTextRegion, next: string): VoiceTextResult {
  if (!regionIntact(value, region)) {
    return { value, region, caret: null }
  }
  const before = value.slice(0, region.start)
  const after = value.slice(region.start + region.written.length)
  const updated: VoiceTextRegion = { ...region, written: next }
  return {
    value: `${before}${next}${after}`,
    region: updated,
    caret: region.start + next.length,
  }
}

/**
 * 收尾：用最终文本替换受管文字（空串 = 删除这段）。
 *
 * @param options.userTookOver - 用户已经输入过：原先的 `written` 前缀若还在就只替换它，
 *   用户追加的后缀保留；光标不移动（`caret: null`）。用户改过受管文字中间则整段不写。
 */
export function settleVoiceText(
  value: string,
  region: VoiceTextRegion,
  finalText: string,
  options: { userTookOver?: boolean } = {},
): VoiceTextResult {
  const tookOver = options.userTookOver === true
  if (!regionIntact(value, region)) {
    return { value, region: { ...region, written: '' }, caret: null }
  }
  const before = value.slice(0, region.start)
  const after = value.slice(region.start + region.written.length)
  const settled: VoiceTextRegion = { ...region, written: finalText }
  return {
    value: `${before}${finalText}${after}`,
    region: settled,
    caret: tookOver ? null : region.start + finalText.length,
  }
}

/**
 * 取消：删掉受管文字，保留用户后缀（Escape 的语义）。
 *
 * 受管那段被用户改过（或锚点失效）就无法安全区分哪段是语音文字——此时原样保留，
 * 不冒险删用户的字。
 */
export function removeVoiceText(value: string, region: VoiceTextRegion): VoiceTextResult {
  if (!regionIntact(value, region)) {
    return { value, region: { ...region, written: '' }, caret: null }
  }
  const before = value.slice(0, region.start)
  const after = value.slice(region.start + region.written.length)
  return {
    value: `${before}${after}`,
    region: { ...region, written: '' },
    caret: region.start,
  }
}
