/**
 * P7：`.rules` 目录规则接入 `command-policy.readRules()`（旧 JSON 仍兼容）。
 *
 * @module dsc/core/command-policy-rules.spec
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'

const HOME = mkdtempSync(join(tmpdir(), 'dsc-command-policy-rules-'))
process.env['DSC_HOME'] = HOME

let policy: typeof import('./command-policy.js')

beforeAll(async () => {
  policy = await import('./command-policy.js')
})

afterAll(() => {
  delete process.env['DSC_HOME']
  rmSync(HOME, { recursive: true, force: true })
})

test('默认 readRules 合并 .rules 目录与旧 policy.rules，classifyCommand 能用到', () => {
  mkdirSync(join(HOME, 'rules'), { recursive: true })
  writeFileSync(
    join(HOME, 'rules', 'default.rules'),
    [
      'prefix_rule(pattern=["customtool", "run"], decision="allow", justification="允许")',
      'prefix_rule(pattern=["badcmd"], decision="forbidden", justification="禁止坏命令")',
      'prefix_rule(pattern=["git", "status"], decision="prompt", justification="只读也要确认")',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(
    join(HOME, 'policy.rules'),
    JSON.stringify({ rules: [{ pattern: ['legacytool'], decision: 'deny', justification: '旧规则' }] }),
    'utf8',
  )
  const loaded = policy.reloadActiveRules()
  expect(loaded.problems).toEqual([])
  const decisions = loaded.rules.map((rule) => `${rule.pattern.join(' ')}:${rule.decision}`).sort()
  expect(decisions).toEqual(
    expect.arrayContaining(['customtool run:allow', 'badcmd:deny', 'legacytool:deny']),
  )
  const rules = policy.activeRules()
  expect(policy.classifyCommand('badcmd --x', { rules }).decision).toBe('deny')
  expect(policy.classifyCommand('customtool run --x', { rules }).decision).toBe('allow')
  expect(policy.classifyCommand('legacytool --x', { rules }).decision).toBe('deny')
  // 只读命令命中 .rules prompt 也必须问人，不能被只读默认放行绕过。
  expect(policy.classifyCommand('git status', { rules }).decision).toBe('ask')

  // appendRule 只读写 legacy JSON，不把 .rules 目录规则复制进 JSON。
  policy.appendRule({ pattern: ['newtool'], decision: 'allow', justification: '新规则' })
  const legacy = JSON.parse(readFileSync(join(HOME, 'policy.rules'), 'utf8')) as {
    rules: Array<{ pattern: string[] }>
  }
  expect(legacy.rules.some((rule) => rule.pattern[0] === 'newtool')).toBe(true)
  expect(legacy.rules.some((rule) => rule.pattern[0] === 'customtool')).toBe(false)
})
