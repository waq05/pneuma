/**
 * `.rules` 仓库/迁移测试（P2）。
 *
 * @module dsc/core/security/rules-store.spec
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import {
  appendPrefixRule,
  formatPrefixRule,
  loadRulesDirectory,
  migrateLegacyJsonRules,
  rulesDirectory,
} from './rules-store.js'
import { evaluateRules, parseRulesSource } from './rules.js'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('loadRulesDirectory：按文件名字典序加载并合并', () => {
  test('目录不存在返回空集合；多个 .rules 合并、坏文件进 problems', () => {
    expect(loadRulesDirectory(join(tempDir('dsc-rules-missing-'), 'nope')).rules).toEqual([])

    const home = tempDir('dsc-rules-home-')
    const dir = rulesDirectory(home)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'b.rules'), 'prefix_rule(pattern=["cat"], decision="allow")\n', 'utf8')
    writeFileSync(join(dir, 'a.rules'), 'prefix_rule(pattern=["ls"], decision="prompt")\n', 'utf8')
    writeFileSync(join(dir, 'bad.rules'), 'prefix_rule(pattern=[])\n', 'utf8')
    writeFileSync(join(dir, 'ignored.txt'), 'prefix_rule(pattern=["no"])', 'utf8')

    const doc = loadRulesDirectory(dir)
    expect(doc.rules.map((rule) => rule.pattern[0])).toEqual(['ls', 'cat'])
    expect(doc.problems.join('\n')).toMatch(/bad\.rules.*pattern 必须是非空列表/)
  })
})

describe('formatPrefixRule / appendPrefixRule：codex 兼容文本往返', () => {
  test('序列化后能被 parseRulesSource 原样读回（含备选/自检/canonical）', () => {
    const text = formatPrefixRule({
      pattern: ['git', ['push', 'send-pack'], '--force'],
      decision: 'forbidden',
      justification: 'use --force-with-lease',
      canonicalMatching: true,
      match: [['git', 'push', '--force'], 'git send-pack --force'],
      notMatch: [['git', 'push']],
    })
    const doc = parseRulesSource(text, 'generated.rules')
    expect(doc.problems).toEqual([])
    expect(doc.rules).toHaveLength(1)
    expect(doc.rules[0]).toMatchObject({
      pattern: ['git', ['push', 'send-pack'], '--force'],
      decision: 'forbidden',
      justification: 'use --force-with-lease',
      canonicalMatching: true,
    })
  })

  test('appendPrefixRule 新建文件、追加保留原内容且无尾换行时补换行', () => {
    const dir = join(tempDir('dsc-rules-append-'), 'rules')
    const first = appendPrefixRule({ dir, rule: { pattern: ['git', 'status'], decision: 'allow' } })
    expect(first.text).toMatch(/^prefix_rule\(/)
    const second = appendPrefixRule({ dir, rule: { pattern: ['ls'], decision: 'allow' } })
    const doc = parseRulesSource(second.text, 'default.rules')
    expect(doc.problems).toEqual([])
    expect(doc.rules.map((rule) => rule.pattern[0])).toEqual(['git', 'ls'])
  })
})

describe('migrateLegacyJsonRules：旧 policy.rules JSON → .rules', () => {
  test('allow/ask/deny 映射到 allow/prompt/forbidden，保留 justification 与自检例子', () => {
    const legacy = JSON.stringify({
      rules: [
        { pattern: ['git', 'status'], decision: 'allow', justification: '只读' },
        { pattern: ['rm'], decision: 'deny', justification: '危险', match: ['rm -rf x'] },
        { pattern: ['cp'], decision: 'ask', match: [['cp', 'a', 'b']], notMatch: ['cpw'] },
      ],
    })
    const migrated = migrateLegacyJsonRules(legacy)
    expect(migrated.problems).toEqual([])
    expect(migrated.rules.map((rule) => rule.decision)).toEqual(['allow', 'forbidden', 'prompt'])
    const doc = parseRulesSource(migrated.text, 'migrated.rules')
    expect(doc.problems).toEqual([])
    expect(evaluateRules(['rm', '-rf', 'x'], doc).decision).toBe('forbidden')
    expect(evaluateRules(['cp', 'a'], doc).decision).toBe('prompt')
    expect(evaluateRules(['cpw'], doc).decision).toBeNull()
  })

  test('坏 JSON / 坏规则进 problems；自检例子不命中的旧规则被解析器拦下', () => {
    expect(migrateLegacyJsonRules('{').problems.join('\n')).toMatch(/不是合法 JSON/)
    const bad = migrateLegacyJsonRules(JSON.stringify({
      rules: [
        'oops',
        { pattern: [], decision: 'allow' },
        { pattern: ['ls'], decision: 'ask' },
        { pattern: ['ls'], decision: 'deny', match: ['cat x'] },
      ],
    }))
    expect(bad.problems.join('\n')).toMatch(/不是对象/)
    expect(bad.problems.join('\n')).toMatch(/缺合法 pattern/)
    expect(bad.problems.join('\n')).toMatch(/match 例子.*没有命中/)
    expect(bad.rules.map((rule) => rule.pattern[0])).toEqual(['ls'])
  })
})
