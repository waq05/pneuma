/**
 * 主题选择器（/theme）：整屏 PickerFrame 列表，↑↓ 实时预览、Enter 保存、Esc 还原。
 * 列表/预览状态在 App；本组件纯展示。
 *
 * @module dsc-tui/app/ThemePicker
 */
import { Text } from 'ink'
import type { JSX } from 'react'
import type { ThemeTokens } from './theme-presets.js'
import { PickerFrame } from './PickerFrame.js'
import { ACCENT, MARK, PALETTE, STATUS_COLOR, TEXT } from './theme.js'

export function ThemePicker({
  themes,
  index,
  activeId,
  previewing,
}: {
  themes: readonly ThemeTokens[]
  index: number
  activeId: string
  previewing: boolean
}): JSX.Element {
  const safe = Math.max(0, Math.min(index, themes.length - 1))
  return (
    <PickerFrame>
      <Text {...TEXT.label} color={ACCENT} wrap="truncate-end">
        主题 · 共 {themes.length} 套{previewing ? '（实时预览中）' : ''}
      </Text>
      {themes.map((theme, position) => {
        const selected = position === safe
        const current = theme.id === activeId
        const swatches = [
          theme.palette.text,
          theme.palette.accent,
          theme.palette.success,
          theme.palette.error,
          theme.palette.warning,
          theme.palette.permission,
        ]
        return (
          <Text key={theme.id} wrap="truncate-end">
            <Text color={selected ? ACCENT : undefined}>{selected ? MARK.selected : MARK.idle}</Text>
            <Text {...(selected ? { bold: true } : TEXT.secondary)}>
              {theme.label}
            </Text>
            <Text {...TEXT.secondary}>
              {' '}
              · {theme.id} · {theme.mode}
            </Text>
            {current ? (
              <Text {...TEXT.label} color={STATUS_COLOR.done}>
                {' '}
                ✓ 当前
              </Text>
            ) : null}
            <Text {...TEXT.secondary}> · {theme.description}</Text>
            {swatches.map((color, swatchIndex) => (
              <Text key={swatchIndex} color={color}>
                {' ■'}
              </Text>
            ))}
          </Text>
        )
      })}
      <Text {...TEXT.secondary} wrap="truncate-end">
        ↑↓ 实时预览 · Enter 保存 · Esc 取消并还原 · 鼠标暂不处理
      </Text>
    </PickerFrame>
  )
}
