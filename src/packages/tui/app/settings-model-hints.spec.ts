/**
 * 设置页 custom 分区指引：local-asr 不再空卡片；TUI 中英文 locale 键成对。
 *
 * @module dsc-tui/app/settings-model-hints.spec
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { buildSettingsRows } from './settings-model.js'

describe('CUSTOM_HINTS local-asr', () => {
  test('本地语音识别分区有指引行（去桌面端配置 / 下载模型）', () => {
    const section = {
      id: 'local-asr',
      title: '本地语音识别',
      subtitle: '离线模型',
      order: 16,
      builtin: false,
      custom: true,
      fields: [],
    }
    const rows = buildSettingsRows([section], 'local-asr')
    const hints = rows.filter((row) => row.kind === 'hint').map((row) => ('text' in row ? row.text : ''))
    expect(hints.length).toBeGreaterThanOrEqual(2)
    const joined = hints.join('\n')
    expect(joined).toMatch(/桌面端|desktop/i)
    expect(joined).toMatch(/下载|download/i)
    expect(joined).not.toContain('undefined')
  })

  test('tui locale ui.zh.json / ui.en.json 键成对、英文无汉字', () => {
    const dir = join(import.meta.dirname, '..', 'locale')
    const zh = JSON.parse(readFileSync(join(dir, 'ui.zh.json'), 'utf8')) as Record<string, string>
    const en = JSON.parse(readFileSync(join(dir, 'ui.en.json'), 'utf8')) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    for (const key of Object.keys(zh)) {
      expect(zh[key]!.trim()).not.toBe('')
      expect(en[key]!.trim()).not.toBe('')
      expect(/[\u4e00-\u9fff]/u.test(en[key]!), key).toBe(false)
    }
    expect(typeof zh['settings.customHint.localAsr.1']).toBe('string')
  })
})
