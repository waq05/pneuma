/**
 * P7：sandbox `evaluateCommand` 接入 `.rules` 文档（forbidden/prompt/allow 优先级）。
 *
 * @module dsc/packages/sandbox/tests/execpolicy-rules.spec
 */
import { describe, expect, test } from 'vitest'
import { parseRulesSource } from '../../../core/security/rules.js'
import { evaluateCommand } from '../execpolicy.js'

const checkOk = () => ({ allowed: true as const, rule: 'inside-root' as never, reason: 'ok', resolved: '/w' })

function run(command: string, rulesText: string) {
  return evaluateCommand(command, {
    networkAccess: true,
    checkWrite: checkOk,
    win32: true,
    rulesDocument: parseRulesSource(rulesText, 'test.rules'),
  })
}

describe('.rules 接入沙箱命令围栏', () => {
  test('forbidden 规则硬拒，优先于内置 allow 与普通段', () => {
    const verdict = run('custom --danger', 'prefix_rule(pattern=["custom", "--danger"], decision="forbidden", justification="危险")')
    expect(verdict).toMatchObject({ decision: 'forbidden', rule: 'execpolicy' })
    expect(verdict.reason).toContain('危险')
  })

  test('allow 规则让命令通过；prompt/prompt-user 落回 prompt', () => {
    expect(run('customtool run --x', 'prefix_rule(pattern=["customtool", "run"], decision="allow")').decision).toBe('allow')
    expect(run('needsask x', 'prefix_rule(pattern=["needsask"], decision="prompt")').decision).toBe('prompt')
    expect(run('needsask x', 'prefix_rule(pattern=["needsask"], decision="prompt-user")').decision).toBe('prompt')
  })

  test('最严决定胜出 + 结构不可验证的段不走 allow', () => {
    const doc = [
      'prefix_rule(pattern=["tool"], decision="allow")',
      'prefix_rule(pattern=["tool", "rm"], decision="forbidden")',
    ].join('\n')
    expect(run('tool rm x', doc).decision).toBe('forbidden')
    expect(run('tool run > out.txt', 'prefix_rule(pattern=["tool"], decision="allow")').decision).toBe('prompt')
  })

  test('内置 forbidden 仍然压过 .rules allow', () => {
    const verdict = run('schtasks /query', 'prefix_rule(pattern=["schtasks"], decision="allow")')
    expect(verdict).toMatchObject({ decision: 'forbidden', rule: 'schtasks' })
  })
})
