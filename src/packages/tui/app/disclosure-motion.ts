/**
 * 展开/收起的**行高补间**（纯函数，不碰 React / ink）。
 *
 * 终端没有 CSS transition；参考 Codex TUI 的 `PaneMotion`
 *（`codex-rs/tui/src/app/pane_motion.rs`）：180ms、smoothstep 缓动
 *（`p * p * (3 - 2 * p)`）。这里沿用同一套时长与曲线，把「行高」当连续量插值后
 * 取整成终端行数：展开时一行一行长出来，收起时一行一行收回去。
 *
 * 边界约定：起始帧（elapsed ≤ 0）恒等于起始行数，结束帧（elapsed ≥ duration）
 * 恒等于目标行数，中间夹在两者之间且单调——避免动画首帧就跳、末帧还差一行。
 *
 * @module dsc-tui/app/disclosure-motion
 */

/** 一次展开/收起补间的时长（毫秒，对齐 Codex PaneMotion 的 180ms）。 */
export const DISCLOSURE_DURATION_MS = 180

/** 补间帧间隔（毫秒，30fps；与 Ink 默认 maxFps=30 同拍）。 */
export const DISCLOSURE_FRAME_MS = 33

/** smoothstep：0→0、1→1，两端平缓、中段最快。 */
export function smoothstep(progress: number): number {
  const clamped = Math.max(0, Math.min(1, progress))
  return clamped * clamped * (3 - 2 * clamped)
}

/**
 * 补间到 elapsedMs 时的裁剪行数（整数，至少 1 行）。
 *
 * @param from - 起始行数。
 * @param to - 目标行数。
 * @param elapsedMs - 距动画开始的毫秒数。
 * @param durationMs - 时长；≤0 时直接返回目标（无动画降级）。
 */
export function disclosureHeight(
  from: number,
  to: number,
  elapsedMs: number,
  durationMs: number = DISCLOSURE_DURATION_MS,
): number {
  const start = Math.max(1, Math.round(from))
  const target = Math.max(1, Math.round(to))
  if (start === target) return target
  if (!Number.isFinite(durationMs) || durationMs <= 0) return target
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return start
  if (elapsedMs >= durationMs) return target
  const eased = smoothstep(elapsedMs / durationMs)
  const value = Math.round(start + (target - start) * eased)
  const low = Math.min(start, target)
  const high = Math.max(start, target)
  return Math.max(low, Math.min(high, value))
}

/** 补间是否已经到达终点。 */
export function disclosureFinished(
  elapsedMs: number,
  durationMs: number = DISCLOSURE_DURATION_MS,
): boolean {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return true
  return !Number.isFinite(elapsedMs) || elapsedMs >= durationMs
}
