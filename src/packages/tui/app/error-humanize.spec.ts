/**
 * TUI 错误文案人话化（`error-humanize.ts`）的规则测试：常见端点错误各给可行动的下一步，
 * 认不出的错误原样返回，落盘/原文不被改写。
 *
 * @module dsc-tui/app/error-humanize.spec
 */
import { describe, expect, test } from 'vitest'
import { humanizeTuiError } from './error-humanize.js'

describe('humanizeTuiError', () => {
  test('连接失败 / ECONNREFUSED 指到设置与 /doctor，并保留原始错误摘要', () => {
    const text = humanizeTuiError('错误：连接失败：fetch failed')
    expect(text).toContain('连不上模型端点')
    expect(text).toContain('设置 → 模型')
    expect(text).toContain('/doctor')
    expect(text).toContain('fetch failed')
  })

  test('HTTP 401 / 429 / 404 / 5xx 各有对应说明', () => {
    expect(humanizeTuiError('错误：HTTP 401：invalid api key')).toContain('检查 API Key')
    expect(humanizeTuiError('错误：HTTP 429：rate limited')).toContain('稍等片刻再试')
    expect(humanizeTuiError('错误：HTTP 404：model not found')).toContain('核对 Base URL 与模型名')
    expect(humanizeTuiError('错误：HTTP 502：bad gateway')).toContain('稍后重试')
  })

  test('上下文超窗、连接超时、流中断各有下一步', () => {
    expect(humanizeTuiError('错误：HTTP 400：context length exceeded')).toContain('/compact')
    expect(humanizeTuiError('错误：连接超时（15 秒无响应）')).toContain('调大 llm 连接超时')
    expect(humanizeTuiError('错误：流空闲超过 60 秒，判定服务端挂起')).toContain('模型流式响应中断')
  })

  test('认不出的错误原样返回；不带前缀的输入也不硬加前缀', () => {
    expect(humanizeTuiError('错误：磁盘满了')).toBe('错误：磁盘满了')
    const plain = humanizeTuiError('HTTP 401：unauthorized')
    expect(plain.startsWith('错误：')).toBe(false)
    expect(plain).toContain('模型端点拒绝鉴权')
  })
})
