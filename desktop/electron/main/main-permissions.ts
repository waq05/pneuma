/**
 * 主窗口权限判定的纯逻辑（可单测，不依赖 Electron）。
 *
 * 放行面只有三样，且只对主窗口：
 * - `media`：仅麦克风（`audio`），按请求里的 `mediaTypes` / `mediaType` 判定；摄像头
 *   （`video`）或未知类型一律拒绝；
 * - `display-capture`：实时看屏的 `getDisplayMedia`（选源由 index.ts 的
 *   `setDisplayMediaRequestHandler` 自动选主屏 / 轮转屏）；
 * - `clipboard-sanitized-write`：复制按钮的 `navigator.clipboard.writeText`。
 *
 * 其它权限（地理、通知、剪贴板读取等）都走不到这里或直接拒绝。
 *
 * @module desktop/main/main-permissions
 */

/** 允许主窗口申请的非媒体权限。 */
const ALLOWED_NON_MEDIA_PERMISSIONS: ReadonlySet<string> = new Set([
  'display-capture',
  'clipboard-sanitized-write',
])

/**
 * `media` 权限的最小集合：请求必须至少包含一种媒体类型，且全部是 `audio`。
 * 空数组 / undefined（拿不到类型）同样拒绝——宁可不放，也不把摄像头捎带出去。
 */
function mediaAllowed(media: string | readonly string[] | null | undefined): boolean {
  if (typeof media === 'string') return media === 'audio'
  if (!Array.isArray(media) || media.length === 0) return false
  return media.every((kind) => kind === 'audio')
}

/**
 * 主窗口某个权限是否放行。
 * @param permission - Electron 权限名（`media` / `display-capture` / 等）
 * @param media - 请求里的 `mediaTypes`（请求处理器）或 `mediaType`（检查处理器）
 */
export function mainWindowPermissionAllowed(
  permission: string,
  media: string | readonly string[] | null | undefined = undefined,
): boolean {
  if (permission === 'media') return mediaAllowed(media)
  return ALLOWED_NON_MEDIA_PERMISSIONS.has(permission)
}
