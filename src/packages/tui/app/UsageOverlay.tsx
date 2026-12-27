/**
 * `/usage` 用量统计浮层（H6）：把 `runtime.usageStats()` 的聚合结果画成卡片而不是一条
 * 文本 notice——总输入/输出、缓存命中率、轮数、活跃天数/连续天数、峰值日、按模型分布、
 * 最近若干天趋势、估算费用。纯展示，数据由 App 拉取后传入；Esc 关闭。
 *
 * @module dsc-tui/app/UsageOverlay
 */
import { Box, Text } from 'ink'
import type { JSX } from 'react'
import type { UsageStatsView } from '@pneuma/runtime/contract.js'
import { PickerFrame } from './PickerFrame.js'
import { ACCENT, BORDER, TEXT, STATUS_COLOR } from './theme.js'

/** 紧凑 token 数（1.2k / 3.4M）。 */
export function compactCount(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

/** 缓存命中率（0–100，未上报明细返回 null）。 */
export function cacheHitRate(hit: number, miss: number): number | null {
  const total = hit + miss
  if (total <= 0) return null
  return Math.round((hit / total) * 1000) / 10
}

/** 用量卡片的纯文本行（测试与截断共用）。 */
export function usageCardLines(stats: UsageStatsView, width = 80): string[] {
  const lines: string[] = []
  const max = Math.max(20, width)
  const fit = (text: string): string => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text)
  if (stats.totalTurns === 0) {
    lines.push('还没有用量记录（~/.dsc/usage/usage.jsonl 里一条都没有）。')
    return lines
  }
  lines.push(
    fit(
      `总轮数 ${stats.totalTurns} · 输入 ${compactCount(stats.totalInputTokens)} tok · 输出 ${compactCount(stats.totalOutputTokens)} tok`,
    ),
  )
  const hitRate = cacheHitRate(stats.totalCacheHitTokens, stats.totalCacheMissTokens)
  lines.push(
    hitRate === null
      ? '前缀缓存：端点未上报明细'
      : `前缀缓存命中 ${hitRate.toFixed(1)}%（命中 ${compactCount(stats.totalCacheHitTokens)} / 未命中 ${compactCount(stats.totalCacheMissTokens)}）`,
  )
  lines.push(
    `活跃 ${stats.activeDays} 天 · 当前连续 ${stats.currentStreakDays} 天 · 最长 ${stats.longestStreakDays} 天` +
      (stats.totalCostCny === undefined ? '' : ` · 累计约 ¥${stats.totalCostCny.toFixed(2)}`),
  )
  if (stats.peakDay !== null) {
    lines.push(
      fit(
        `峰值日 ${stats.peakDay.date}：${compactCount(stats.peakDay.inputTokens + stats.peakDay.outputTokens)} tok（${stats.peakDay.turns} 轮）`,
      ),
    )
  }
  if (stats.models.length > 0) {
    lines.push('按模型：')
    for (const model of stats.models.slice(0, 6)) {
      const total = model.inputTokens + model.outputTokens
      const rate = cacheHitRate(model.cacheHitTokens, model.cacheMissTokens)
      lines.push(
        fit(
          `  ${model.key} · ${compactCount(total)} tok · ${model.turns} 轮${rate === null ? '' : ` · 缓存 ${rate.toFixed(0)}%`}`,
        ),
      )
    }
  }
  const recent = stats.days.slice(-7)
  if (recent.length > 0) {
    lines.push('最近 7 天：')
    for (const day of recent) {
      const total = day.inputTokens + day.outputTokens
      const cost = day.costCny === undefined ? '' : ` · ¥${day.costCny.toFixed(2)}`
      lines.push(fit(`  ${day.date}  ${compactCount(total)} tok · ${day.turns} 轮${cost}`))
    }
  }
  return lines
}

export function UsageOverlay({
  stats,
  loading = false,
  error = null,
  width = 80,
  scroll = 0,
  viewportLines,
}: {
  stats: UsageStatsView | null
  loading?: boolean
  error?: string | null
  width?: number
  /** 行滚动偏移（0 基；越界由组件夹住）。 */
  scroll?: number
  /** 可见内容行数（省略 = 全量显示）。 */
  viewportLines?: number
}): JSX.Element {
  const lines = stats === null ? [] : usageCardLines(stats, Math.max(20, width - 4))
  const total = lines.length
  const viewport =
    viewportLines !== undefined && Number.isFinite(viewportLines) && viewportLines > 0
      ? Math.max(1, Math.floor(viewportLines))
      : total
  const maxScroll = Math.max(0, total - viewport)
  const rawScroll = Number.isFinite(scroll) ? Math.floor(scroll) : 0
  const start = Math.max(0, Math.min(rawScroll, maxScroll))
  const visible = lines.slice(start, start + viewport)
  const overflow = total > viewport
  return (
    <PickerFrame>
      <Box>
        <Text {...TEXT.label} color={ACCENT}>
          📊 用量统计
        </Text>
        <Text {...TEXT.secondary}>
          {' '}
          · Esc 关闭{overflow ? ` · 第 ${start + 1}–${start + visible.length}/${total} 行 · ↑↓ PgUp/PgDn 滚动` : ''}
        </Text>
      </Box>
      {loading ? <Text {...TEXT.secondary}>正在读取用量…</Text> : null}
      {error !== null && error !== '' ? (
        <Text {...TEXT.label} color={STATUS_COLOR.failed} wrap="truncate-end">
          {error}
        </Text>
      ) : null}
      {visible.map((line, index) => (
        <Text key={start + index} {...TEXT.body} wrap="truncate-end">
          {line}
        </Text>
      ))}
    </PickerFrame>
  )
}
