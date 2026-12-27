/**
 * codex `.rules` 兼容解析/求值核心测试（P2）。
 *
 * @module dsc/core/security/rules.spec
 */
import { describe, expect, test } from 'vitest'
import {
  canonicalTokenKey,
  evaluateRules,
  matchNetworkRules,
  matchPrefixRule,
  mergeRulesDocuments,
  parseNetworkProtocol,
  parseRulesSource,
  strictestDecision,
  tokenizeExample,
} from './rules.js'

describe('parseRulesSource：prefix_rule', () => {
  test('解析典型规则：默认 decision=allow、备选词元、justification、match/not_match', () => {
    const doc = parseRulesSource(`
# 示例
prefix_rule(
    pattern = ["git", ["push", "send-pack"], "--force"],
    decision = "forbidden",
    justification = "use --force-with-lease",
    match = [["git", "push", "--force"], "git send-pack --force"],
    not_match = [["git", "push"]],
)
prefix_rule(pattern = ["ls"], match = [["ls"], ["ls", "-la"]])
`, 'default.rules')
    expect(doc.problems).toEqual([])
    expect(doc.rules).toHaveLength(2)
    expect(doc.rules[0]).toMatchObject({
      pattern: ['git', ['push', 'send-pack'], '--force'],
      decision: 'forbidden',
      justification: 'use --force-with-lease',
      canonicalMatching: false,
    })
    expect(doc.rules[0]?.match).toEqual([['git', 'push', '--force'], ['git', 'send-pack', '--force']])
    expect(doc.rules[0]?.notMatch).toEqual([['git', 'push']])
    expect(doc.rules[1]).toMatchObject({ pattern: ['ls'], decision: 'allow' })
  })

  test('match / not_match 加载期自检失败：规则被拒并写进 problems', () => {
    const badMatch = parseRulesSource('prefix_rule(pattern=["git"], match=[["ls"]])', 'x.rules')
    expect(badMatch.rules).toHaveLength(0)
    expect(badMatch.problems.join('\n')).toMatch(/match 例子.*没有命中/)

    const badNotMatch = parseRulesSource('prefix_rule(pattern=["git"], not_match=[["git", "status"]])', 'x.rules')
    expect(badNotMatch.rules).toHaveLength(0)
    expect(badNotMatch.problems.join('\n')).toMatch(/not_match 例子.*意外命中/)

    const badPattern = parseRulesSource('prefix_rule(pattern=[])', 'x.rules')
    expect(badPattern.rules).toHaveLength(0)
    expect(badPattern.problems.join('\n')).toMatch(/pattern 必须是非空列表/)
  })

  test('首词元不能是备选；decision 只认三档；prompt-user 需受管开关', () => {
    const firstAlt = parseRulesSource('prefix_rule(pattern=[["a","b"]])', 'x.rules')
    expect(firstAlt.problems.join('\n')).toMatch(/首词元必须是固定字符串/)

    const badDecision = parseRulesSource('prefix_rule(pattern=["ls"], decision="deny")', 'x.rules')
    expect(badDecision.problems.join('\n')).toMatch(/decision 必须是 allow \/ prompt \/ forbidden/)

    const promptUser = parseRulesSource('prefix_rule(pattern=["ls"], decision="prompt-user")', 'x.rules')
    expect(promptUser.rules).toHaveLength(0)
    const managed = parseRulesSource('prefix_rule(pattern=["ls"], decision="prompt-user")', 'managed.rules', { allowPromptUser: true })
    expect(managed.rules[0]?.decision).toBe('prompt-user')
  })

  test('canonical_matching：Unicode 规范化大小写折叠', () => {
    const doc = parseRulesSource('prefix_rule(pattern=["bash", "run"], canonical_matching=True)', 'x.rules')
    expect(doc.problems).toEqual([])
    expect(canonicalTokenKey('CAFÉ')).toBe(canonicalTokenKey('cafe\u0301'))
    const matched = evaluateRules(['BASH', 'RUN', 'x'], doc)
    expect(matched.decision).toBe('allow')
    const sensitive = parseRulesSource('prefix_rule(pattern=["bash", "run"], canonical_matching=False)', 'x.rules')
    expect(evaluateRules(['BASH', 'RUN'], sensitive).decision).toBeNull()
  })

  test('语法错误（缺括号、坏字符、未知函数、未知参数）记进 problems 且不崩', () => {
    const broken = parseRulesSource('prefix_rule(pattern=["ls"]\nnetwork_rule(host="a.com", protocol="https", decision="allow")', 'broken.rules')
    expect(broken.problems.length).toBeGreaterThan(0)
    const unknown = parseRulesSource('unknown_rule(x=1)', 'u.rules')
    expect(unknown.problems.join('\n')).toMatch(/不支持的规则函数 unknown_rule/)
    const extra = parseRulesSource('prefix_rule(pattern=["ls"], nope=1)', 'e.rules')
    expect(extra.problems.join('\n')).toMatch(/不认识参数 nope/)
    const badChar = parseRulesSource('prefix_rule(pattern=["ls"]) @', 'c.rules')
    expect(badChar.problems.join('\n')).toMatch(/不认识的字符/)
  })
})

describe('evaluateRules：最严合并 + 备选词元 + host executable 回退', () => {
  const doc = parseRulesSource(`
prefix_rule(pattern=["git", "status"], decision="allow", justification="只读")
prefix_rule(pattern=["git", "push"], decision="prompt")
prefix_rule(pattern=["git", "push", "--force"], decision="forbidden", justification="force 危险")
prefix_rule(pattern=["ls"], decision="allow")
prefix_rule(pattern=["git", ["push", "send-pack"]], decision="prompt")
host_executable(name="git", paths=["/usr/bin/git"])
`, 'default.rules')

  test('多规则命中取最严：forbidden > prompt > allow，并给出全部命中', () => {
    const result = evaluateRules(['git', 'push', '--force', 'origin'], doc)
    expect(result.decision).toBe('forbidden')
    expect(result.matchedRules).toHaveLength(3)
    expect(result.matchedRules.map((match) => match.decision)).toEqual(['prompt', 'forbidden', 'prompt'])
    expect(matchPrefixRule(doc.rules[2]!, ['git', 'push', '--force'])).toEqual(['git', 'push', '--force'])
    expect(result.matchedRules[1]?.matchedPrefix).toEqual(['git', 'push', '--force'])
    expect(strictestDecision('allow', 'prompt')).toBe('prompt')
    expect(strictestDecision('prompt', 'forbidden')).toBe('forbidden')
  })

  test('无命中返回 null；备选列表元素可命中', () => {
    expect(evaluateRules(['git', 'commit'], doc)).toEqual({ decision: null, matchedRules: [] })
    expect(evaluateRules([], doc)).toEqual({ decision: null, matchedRules: [] })
    expect(evaluateRules(['git', 'send-pack', 'origin'], doc).decision).toBe('prompt')
    expect(evaluateRules(['ls', '-la'], doc).decision).toBe('allow')
  })

  test('绝对路径默认不回退；开启后回退 basename 并受 host_executable 声明约束', () => {
    expect(evaluateRules(['/usr/bin/git', 'status'], doc).decision).toBeNull()
    const resolved = evaluateRules(['/usr/bin/git', 'status'], doc, { resolveHostExecutables: true })
    expect(resolved.decision).toBe('allow')
    expect(resolved.matchedRules[0]).toMatchObject({ resolvedProgram: '/usr/bin/git', decision: 'allow' })
    // 不在声明的路径里 → 不回退
    expect(evaluateRules(['/opt/evil/git', 'status'], doc, { resolveHostExecutables: true }).decision).toBeNull()
  })

  test('规则首词元本身带声明且与程序声明冲突时需同时命中', () => {
    const both = parseRulesSource(`
prefix_rule(pattern=["/usr/bin/git", "status"], decision="allow")
prefix_rule(pattern=["git", "status"], decision="prompt")
host_executable(name="git", paths=["/usr/bin/git"])
`, 'x.rules')
    // 精确路径规则优先命中 allow
    expect(evaluateRules(['/usr/bin/git', 'status'], both, { resolveHostExecutables: true }).decision).toBe('allow')
    // 没有精确规则时 basename 回退到 git 规则
    const noExact = parseRulesSource(`
prefix_rule(pattern=["git", "diff"], decision="prompt")
host_executable(name="git", paths=["/usr/bin/git"])
`, 'x.rules')
    expect(evaluateRules(['/usr/bin/git', 'diff'], noExact, { resolveHostExecutables: true }).decision).toBe('prompt')
    expect(evaluateRules(['/opt/git', 'diff'], noExact, { resolveHostExecutables: true }).decision).toBeNull()
  })
})

describe('network_rule 与 host_executable 校验', () => {
  test('解析协议别名与 deny 别名；通配符/裸域名/未知协议报错', () => {
    expect(parseNetworkProtocol('http-connect')).toBe('https')
    expect(parseNetworkProtocol('https_connect')).toBe('https')
    expect(parseNetworkProtocol('socks5_udp')).toBe('socks5_udp')
    expect(parseNetworkProtocol('ftp')).toBeNull()

    const doc = parseRulesSource(`
network_rule(host="api.github.com", protocol="https", decision="allow", justification="拉依赖")
network_rule(host="blocked.example.com", protocol="http-connect", decision="deny")
`, 'net.rules')
    expect(doc.problems).toEqual([])
    expect(doc.networkRules).toHaveLength(2)
    expect(doc.networkRules[1]).toMatchObject({ protocol: 'https', decision: 'forbidden' })
    const matched = matchNetworkRules('API.GitHub.com', 'https', doc)
    expect(matched.decision).toBe('allow')
    expect(matchNetworkRules('unknown.example.com', 'https', doc).decision).toBeNull()

    const wildcard = parseRulesSource('network_rule(host="*", protocol="http", decision="allow")', 'w.rules')
    expect(wildcard.networkRules).toHaveLength(0)
    expect(wildcard.problems.join('\n')).toMatch(/不支持通配符/)
    const badHost = parseRulesSource('network_rule(host="https://a.com", protocol="http", decision="allow")', 'h.rules')
    expect(badHost.problems.join('\n')).toMatch(/裸域名/)
    const badProto = parseRulesSource('network_rule(host="a.com", protocol="ftp", decision="allow")', 'p.rules')
    expect(badProto.problems.join('\n')).toMatch(/protocol 必须是/)
  })

  test('host_executable：相对路径/带路径的 name/basename 不匹配都拒；同名后定义覆盖前定义', () => {
    const valid = parseRulesSource(`
host_executable(name="git", paths=["/usr/bin/git"])
host_executable(name="git", paths=["/opt/homebrew/bin/git"])
`, 'h.rules')
    expect(valid.problems).toEqual([])
    expect(valid.hostExecutables.get('git')?.paths).toEqual(['/opt/homebrew/bin/git'])

    const rel = parseRulesSource('host_executable(name="git", paths=["git"])', 'h.rules')
    expect(rel.problems.join('\n')).toMatch(/绝对路径/)
    const slashName = parseRulesSource('host_executable(name="/usr/bin/git", paths=["/usr/bin/git"])', 'h.rules')
    expect(slashName.problems.join('\n')).toMatch(/裸可执行文件名/)
    const wrongBase = parseRulesSource('host_executable(name="git", paths=["/usr/bin/rg"])', 'h.rules')
    expect(wrongBase.problems.join('\n')).toMatch(/basename/)
  })

  test('mergeRulesDocuments：合并规则/网络/主机声明，后声明覆盖', () => {
    const a = parseRulesSource('prefix_rule(pattern=["ls"])\nhost_executable(name="git", paths=["/usr/bin/git"])', 'a.rules')
    const b = parseRulesSource('prefix_rule(pattern=["cat"])\nhost_executable(name="git", paths=["/opt/git"])', 'b.rules')
    const merged = mergeRulesDocuments([a, b])
    expect(merged.rules.map((rule) => rule.pattern[0])).toEqual(['ls', 'cat'])
    expect(merged.hostExecutables.get('git')?.paths).toEqual(['/opt/git'])
  })

  test('tokenizeExample：单双引号与转义', () => {
    expect(tokenizeExample(`git commit -m "hello world" 'x y' a\\ b`)).toEqual([
      'git', 'commit', '-m', 'hello world', 'x y', 'a b',
    ])
  })

  test('未知/重复参数/非法 decision 整条丢弃，不沉降成 allow', () => {
    const doc = parseRulesSource(
      [
        'prefix_rule(pattern=["rm"], decison="forbidden")',
        'prefix_rule(pattern=["cat"], decision="allow", decision="forbidden")',
        'prefix_rule(pattern=["bad"], decision="nope")',
        'network_rule(host="evil.test", protocol="https", decison="deny")',
      ].join('\n'),
      'bad.rules',
    )
    expect(doc.rules).toEqual([])
    expect(doc.networkRules).toEqual([])
    expect(doc.problems.length).toBeGreaterThanOrEqual(4)
  })
})
