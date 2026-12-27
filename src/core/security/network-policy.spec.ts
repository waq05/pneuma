/**
 * @module dsc/core/security/network-policy.spec
 */
import { describe, expect, test } from 'vitest'
import type { NetworkRuleDef } from './rules.js'
import {
  allowlistMatchesHost,
  applyCredentialBroker,
  evaluateNetworkAccess,
  maskSensitiveHeaders,
  parseCallAttribution,
  proxyUrlWithCallId,
  type NetworkRequestFacts,
} from './network-policy.js'

function facts(overrides: Partial<NetworkRequestFacts> = {}): NetworkRequestFacts {
  return {
    host: 'api.example.com',
    port: 443,
    protocol: 'https',
    method: 'GET',
    path: '/v1/data',
    headers: {},
    ...overrides,
  }
}

const rule = (overrides: Partial<NetworkRuleDef>): NetworkRuleDef => ({
  kind: 'network-rule',
  host: 'api.example.com',
  protocol: 'https',
  decision: 'allow',
  line: 1,
  ...overrides,
})

describe('evaluateNetworkAccess', () => {
  test('总开关关 → 拒；白名单命中 → 放行；空名单 miss → ask/deny', () => {
    expect(evaluateNetworkAccess(facts(), { online: false, allowlist: ['api.example.com'] })).toMatchObject({
      action: 'deny',
      rule: 'network-off',
    })
    expect(evaluateNetworkAccess(facts(), { online: true, allowlist: ['*.example.com'] }).action).toBe('allow')
    expect(evaluateNetworkAccess(facts(), { online: true, allowlist: ['other.test'], askOnMiss: true })).toMatchObject({
      action: 'ask',
      rule: 'allowlist-miss',
    })
    expect(evaluateNetworkAccess(facts(), { online: true, allowlist: [] }).action).toBe('deny')
  })

  test('受管黑白名单优先且不可被规则/审批绕过', () => {
    const denied = evaluateNetworkAccess(facts(), {
      online: true,
      allowlist: ['api.example.com'],
      managed: { deniedDomains: ['api.example.com'] },
      askOnMiss: true,
    })
    expect(denied).toMatchObject({ action: 'deny', managed: true })
    const notAllowed = evaluateNetworkAccess(facts(), {
      online: true,
      allowlist: ['api.example.com'],
      managed: { allowedDomains: ['only.test'] },
    })
    expect(notAllowed).toMatchObject({ action: 'deny', managed: true })
  })

  test('network_rule：forbidden 拒、prompt 要审批、显式 allow 可越过用户白名单（仍受受管约束）', () => {
    expect(
      evaluateNetworkAccess(facts(), {
        online: true,
        allowlist: ['api.example.com'],
        networkRules: [rule({ decision: 'forbidden' })],
      }).action,
    ).toBe('deny')
    expect(
      evaluateNetworkAccess(facts(), {
        online: true,
        allowlist: ['api.example.com'],
        networkRules: [rule({ decision: 'prompt' })],
      }).action,
    ).toBe('ask')
    expect(
      evaluateNetworkAccess(facts(), { online: true, allowlist: [], networkRules: [rule({ decision: 'allow' })] }).action,
    ).toBe('allow')
    expect(
      evaluateNetworkAccess(facts(), {
        online: true,
        allowlist: ['other.test'],
        networkRules: [rule({ decision: 'allow' })],
      }).action,
    ).toBe('allow')
  })

  test('httpRules 按 method/path/header 命中，最严决定胜出', () => {
    const httpRules = [
      { id: 'deny-secret', host: 'api.example.com', pathPrefix: '/secret', action: 'deny' as const },
      { id: 'ask-post', methods: ['POST'], action: 'ask' as const, reason: 'POST 需审批' },
      { id: 'allow-x', header: { name: 'x-ok', pattern: '^1$' }, action: 'allow' as const },
    ]
    expect(
      evaluateNetworkAccess(facts({ path: '/secret/x' }), { online: true, allowlist: ['api.example.com'], httpRules }).action,
    ).toBe('deny')
    expect(
      evaluateNetworkAccess(facts({ method: 'POST', path: '/v1' }), { online: true, allowlist: ['api.example.com'], httpRules }),
    ).toMatchObject({ action: 'ask', reason: 'POST 需审批' })
    expect(
      evaluateNetworkAccess(facts({ headers: { 'x-ok': '1' } }), { online: true, allowlist: ['api.example.com'], httpRules }).action,
    ).toBe('allow')
  })

  test('hostPreapproved 让 CONNECT 已批准主机的解密请求不被白名单重复拦', () => {
    expect(
      evaluateNetworkAccess(facts(), { online: true, allowlist: [], hostPreapproved: true }).action,
    ).toBe('allow')
    expect(
      evaluateNetworkAccess(facts(), {
        online: true,
        allowlist: [],
        hostPreapproved: true,
        httpRules: [{ id: 'deny', pathPrefix: '/x', action: 'deny' }],
      }, ).action,
    ).toBe('allow')
    expect(
      evaluateNetworkAccess(facts({ path: '/x' }), {
        online: true,
        allowlist: [],
        hostPreapproved: true,
        httpRules: [{ id: 'deny', pathPrefix: '/x', action: 'deny' }],
      }).action,
    ).toBe('deny')
  })
})

describe('凭据代理、遮罩与调用归因', () => {
  test('匹配主机注入并摘掉自带认证；未匹配时默认不动，可配置剥离', () => {
    const broker = {
      entries: [{ host: '*.example.com', headers: { Authorization: 'Bearer broker-token' } }],
      protectedHeaders: ['authorization', 'x-api-key'],
    }
    const matched = applyCredentialBroker({ authorization: 'Bearer caller', 'x-api-key': 'k', accept: '*/*' }, 'api.example.com', broker)
    expect(matched.injected).toBe(true)
    expect(matched.headers['authorization']).toBe('Bearer broker-token')
    expect(matched.headers['x-api-key']).toBeUndefined()
    expect(matched.headers['accept']).toBe('*/*')

    const other = applyCredentialBroker({ authorization: 'Bearer caller' }, 'other.test', broker)
    expect(other.injected).toBe(false)
    expect(other.headers['authorization']).toBe('Bearer caller')

    const stripped = applyCredentialBroker({ authorization: 'Bearer caller' }, 'other.test', {
      ...broker,
      stripUnlistedCredentials: true,
    })
    expect(stripped.headers['authorization']).toBeUndefined()
    expect(stripped.removed).toContain('authorization')
  })

  test('遮罩替换敏感头与 bearer/sk 形状的值', () => {
    const masked = maskSensitiveHeaders({
      Authorization: 'Bearer abc',
      Cookie: 'sid=1',
      'x-trace': 'Bearer sk-123456789',
      accept: '*/*',
    })
    expect(masked['authorization']).toBe('[redacted]')
    expect(masked['cookie']).toBe('[redacted]')
    expect(masked['x-trace']).toBe('[redacted]')
    expect(masked['accept']).toBe('*/*')
  })

  test('parseCallAttribution 认 Basic call:<id> / Bearer / x-dsc-call-id，并生成带 userinfo 的代理 URL', () => {
    const basic = Buffer.from('call:turn-7').toString('base64')
    expect(parseCallAttribution({ 'proxy-authorization': `Basic ${basic}` })).toBe('turn-7')
    expect(parseCallAttribution({ 'x-dsc-call-id': 'c-2' })).toBe('c-2')
    expect(parseCallAttribution({ 'proxy-authorization': 'Bearer b-3' })).toBe('b-3')
    expect(parseCallAttribution({ 'proxy-authorization': 'Bearer raw' }, (token) => `mapped-${token}`)).toBe('mapped-raw')
    expect(parseCallAttribution({})).toBeUndefined()
    expect(allowlistMatchesHost('api.example.com', ['*.example.com'])).toBe(true)
    expect(proxyUrlWithCallId('http://127.0.0.1:9999', 'call 1')).toContain('call:call%201@127.0.0.1:9999')
  })
})
