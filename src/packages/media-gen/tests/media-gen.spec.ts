/**
 * media-gen 包级测试（Vitest unit project）：纯逻辑 + 假 HTTP，不联网。
 *
 * 覆盖设计文档 §4.1 要求的那几类：
 *   - 配置归一（服务表、默认服务、区间夹取、保存服务表时保留手写模板）；
 *   - 密钥 ref 推导与「只写不读」（写凭据库后 values() 仍回空串、状态变「已配置」）；
 *   - 模板字面替换（含注入字符不被当表达式、数字占位符按数字发）；
 *   - 三个适配器的请求组装与响应解析（假 fetch：b64_json / url 下载 / 429 重试 / 提交轮询）；
 *   - presentation 组装（字段逐字、绝不带 base64）与工具 schema / 指引文案；
 *   - 设置分区的字段顺序、默认值、save / action 行为。
 *
 * 环境隔离：`resolvePluginConfig` 读 `DSC_HOME` 下的 `plugins.json`、`writeProviderKey` 写
 * `DSC_HOME/credentials.yaml`、附件仓库写到 `DSC_HOME/attachments`，所以先把 `DSC_HOME` 指到
 * `mkdtempSync` 的临时目录，再动态 import 本包模块；真实 `~/.dsc` 一个字节都不碰。
 *
 * @module @pneuma/media-gen/tests
 */
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext, ToolEntry, ToolOutput } from '@pneuma/runtime/core/tools.js'
import type { SettingsField } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import { afterAll, describe, expect, test, vi } from 'vitest'

/** 本包的界面文案字典：两份键集必须一致，英文里不能有汉字。 */
const zh = JSON.parse(readFileSync(new URL('../locale/ui.zh.json', import.meta.url), 'utf8')) as Record<string, string>
const en = JSON.parse(readFileSync(new URL('../locale/ui.en.json', import.meta.url), 'utf8')) as Record<string, string>

const home = mkdtempSync(join(tmpdir(), 'dsc-media-gen-spec-'))
process.env.DSC_HOME = home

const { CONFIG_KEY, MEDIA_GEN_RANGES, mergeServiceRows, parseServices, readMediaGenConfig, serializeServices, servicesToRows } =
  await import('../config.js')
const { credentialConfigured, readCredential, serviceKeyRef, writeCredential } = await import('../credentials.js')
const { AdapterRegistry, builtinAdapters } = await import('../adapters.js')
const { buildSubmitBody, jimengSeedanceAdapter, jimengSizeHints } = await import('../adapters/jimeng-seedance.js')
const { asyncTemplateAdapter, readPath, substituteTemplate } = await import('../adapters/async-template.js')
const { openaiImagesAdapter } = await import('../adapters/openai-images.js')
const { buildMediaCard, limitBytesOf, resolveItemMime, saveGeneratedItems, summarizeItems } = await import('../media.js')
const { createImageTool, createVideoTool } = await import('../tools.js')
const { buildMediaGenSection } = await import('../settings.js')
const { mediaGenPlugin } = await import('../index.js')
const { resolvePluginConfig, writePluginConfig } = await import('@pneuma/runtime/core/plugin-registry.js')

afterAll(() => {
  delete process.env.DSC_HOME
  rmSync(home, { recursive: true, force: true })
})

// ── 测试夹具 ─────────────────────────────────────────────────────────────────

/** 一段能被附件仓库按魔数认成 PNG 的字节（只有文件头 + 一点填充，够走完校验）。 */
function tinyPng(fill = 0x42): Buffer {
  return Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000', 'hex'), Buffer.alloc(32, fill)])
}

/** 一段能被魔数认成 MP4 的字节（偏移 4 是 ftyp，偏移 8 是品牌 mp42）。 */
function tinyMp4(): Buffer {
  return Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
}

/** 把配置整份重置；传 null 的键表示删掉、回到缺省。 */
function resetConfig(patch: Record<string, unknown> = {}): void {
  writePluginConfig(CONFIG_KEY, {
    enabled: null,
    services: null,
    defaultImage: null,
    defaultVideo: null,
    videoTimeoutSeconds: null,
    maxFileMb: null,
    feedBackToModel: null,
    ...patch,
  })
}

/** 一个服务行（不含 options）。 */
function serviceRow(name: string, protocol: string, baseUrl: string, model: string): Record<string, string> {
  return { name, protocol, baseUrl, model }
}

/** 假 fetch：按 URL 查表，记录调用；查不到就抛（单测里出现意外请求要立刻红）。 */
function fakeFetchOf(routes: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetchImpl: typeof fetch
  calls: { url: string; init: RequestInit }[]
} {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    return await routes(url, init ?? {})
  }) as typeof fetch
  return { fetchImpl, calls }
}

/** 适配器运行期上下文（单测用；不经过工具层）。 */
function adapterCtxOf(options: {
  baseUrl: string
  model?: string
  apiKey?: string
  options?: Record<string, unknown>
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  timeoutSeconds?: number
  onProgress?: (note: string) => void
}) {
  return {
    baseUrl: options.baseUrl,
    model: options.model ?? 'test-model',
    apiKey: options.apiKey ?? 'test-key',
    options: options.options ?? {},
    signal: options.signal ?? new AbortController().signal,
    fetchImpl: options.fetchImpl,
    onProgress: options.onProgress,
    timeoutSeconds: options.timeoutSeconds ?? 300,
  }
}

/** 工具上下文（ToolContext 的最小可用形状）。 */
function toolCtxOf(signal: AbortSignal = new AbortController().signal): ToolContext {
  return { cwd: home, signal, sessionId: 'spec-session', sessionPath: join(home, 'sessions', 'spec.jsonl') }
}

/** 一个可用的注册表（内置三个协议）。 */
function registryOfBuiltins(): InstanceType<typeof AdapterRegistry> {
  const registry = new AdapterRegistry()
  for (const adapter of builtinAdapters()) registry.register(adapter)
  return registry
}

/** 设置分区依赖（现读磁盘配置）。 */
function settingsDepsOf(registry: InstanceType<typeof AdapterRegistry>) {
  return { config: () => readMediaGenConfig(), adapters: registry }
}

/** 取字段 key（`info` / `button` 没有 key）。 */
function fieldKeyOf(field: SettingsField): string | undefined {
  return 'key' in field ? field.key : undefined
}

// ── 配置归一 ─────────────────────────────────────────────────────────────────

describe('配置归一（config.ts）', () => {
  test('空配置给安全默认值：关、无服务、300 秒超时、200 MB、不回喂', () => {
    resetConfig()
    const config = readMediaGenConfig()
    expect(config.enabled).toBe(false)
    expect(config.services).toEqual([])
    expect(config.defaultImage).toBe('')
    expect(config.defaultVideo).toBe('')
    expect(config.videoTimeoutSeconds).toBe(300)
    expect(config.maxFileMb).toBe(200)
    expect(config.feedBackToModel).toBe(false)
  })

  test('区间外的值被夹回：超时 5–1800、上限 1–200', () => {
    resetConfig({ videoTimeoutSeconds: 9_999, maxFileMb: 0 })
    const clamped = readMediaGenConfig()
    expect(clamped.videoTimeoutSeconds).toBe(MEDIA_GEN_RANGES.videoTimeoutSeconds.max)
    expect(clamped.maxFileMb).toBe(MEDIA_GEN_RANGES.maxFileMb.min)
    resetConfig({ videoTimeoutSeconds: 'not-a-number', maxFileMb: -5 })
    const fallback = readMediaGenConfig()
    expect(fallback.videoTimeoutSeconds).toBe(300)
    expect(fallback.maxFileMb).toBe(MEDIA_GEN_RANGES.maxFileMb.min)
  })

  test('服务表归一：丢空行 / 无名行 / 重名行，保留手写模板进 options', () => {
    const services = parseServices([
      { name: ' a ', protocol: 'openai-images', baseUrl: ' https://x/v1 ', model: ' m ' },
      { name: 'a', protocol: 'jimeng-seedance', baseUrl: '', model: 'dup' },
      { protocol: 'openai-images' },
      null,
      'nope',
      { name: 'b', protocol: 'async-template', baseUrl: '', model: '', submit: { url: '/tasks' }, taskIdPath: 'data.id' },
    ])
    expect(services.map((service) => service.name)).toEqual(['a', 'b'])
    expect(services[0]).toMatchObject({ protocol: 'openai-images', baseUrl: 'https://x/v1', model: 'm', options: {} })
    expect(services[1]?.options).toEqual({ submit: { url: '/tasks' }, taskIdPath: 'data.id' })
  })

  test('rows ↔ 服务表互转与合并：保存服务表不会冲掉手写模板', () => {
    const previous = parseServices([
      { name: 'v', protocol: 'async-template', baseUrl: 'https://x', model: 'm', poll: { url: '/t/{taskId}' } },
    ])
    const merged = mergeServiceRows(
      [serviceRow('v', 'async-template', 'https://y', 'm2'), serviceRow('w', 'openai-images', 'https://z/v1', 'gpt-image-1')],
      previous,
    )
    expect(merged.map((service) => service.name)).toEqual(['v', 'w'])
    expect(merged[0]?.options).toEqual({ poll: { url: '/t/{taskId}' } })
    expect(merged[0]?.baseUrl).toBe('https://y')
    expect(merged[1]?.options).toEqual({})
    // rows 只有四列；serialize 后仍能读回（含 options）
    expect(servicesToRows(merged)[0]).toEqual(serviceRow('v', 'async-template', 'https://y', 'm2'))
    expect(serializeServices(merged)[0]).toMatchObject({ name: 'v', poll: { url: '/t/{taskId}' } })
  })

  test('写盘读回：服务表 / 回喂开关立刻可见', () => {
    resetConfig({ enabled: true, services: [serviceRow('p', 'openai-images', 'https://x/v1', 'gpt-image-1')], feedBackToModel: true })
    const config = readMediaGenConfig()
    expect(config.enabled).toBe(true)
    expect(config.services[0]?.name).toBe('p')
    expect(config.feedBackToModel).toBe(true)
  })
})

// ── 密钥 ─────────────────────────────────────────────────────────────────────

describe('密钥（credentials.ts）', () => {
  test('ref 推导：服务名大写、非字母数字折下划线、结尾 _API_KEY', () => {
    expect(serviceKeyRef('openai-a')).toBe('OPENAI_A_API_KEY')
    expect(serviceKeyRef(' jimeng ')).toBe('JIMENG_API_KEY')
    expect(serviceKeyRef('my.video service')).toBe('MY_VIDEO_SERVICE_API_KEY')
    expect(serviceKeyRef('即梦')).toBe('MEDIA_GEN_API_KEY')
  })

  test('写凭据库后读得到、状态为已配置；传空串等于清除', () => {
    writeCredential('spec-svc', '')
    expect(credentialConfigured('spec-svc')).toBe(false)
    writeCredential('spec-svc', 'sk-spec-value')
    expect(credentialConfigured('spec-svc')).toBe(true)
    expect(readCredential('spec-svc')).toBe('sk-spec-value')
    writeCredential('spec-svc', '   ')
    expect(credentialConfigured('spec-svc')).toBe(false)
  })
})

// ── 模板协议 ─────────────────────────────────────────────────────────────────

describe('async-template 模板（字面替换，不求值）', () => {
  test('占位符按变量替换；提示词里再出现占位符 / 模板串不被二次展开', () => {
    const prompt = '{taskId} ${process.exit(1)} `whoami` {unknown}'
    expect(substituteTemplate('{prompt}', { prompt })).toBe(prompt)
    expect(substituteTemplate('text: {prompt}', { prompt: '一只猫' })).toBe('text: 一只猫')
    // 未知占位符原样保留（方便排查拼错的模板）
    expect(substituteTemplate('{nope}', { prompt: 'x' })).toBe('{nope}')
  })

  test('整串恰好是数字占位符时按数字发；对象 / 数组递归替换', () => {
    expect(substituteTemplate('{duration}', { duration: 5 })).toBe(5)
    expect(substituteTemplate({ a: '{prompt}', b: ['{size}'], c: 1 }, { prompt: 'p', size: '16:9' })).toEqual({
      a: 'p',
      b: ['16:9'],
      c: 1,
    })
  })

  test('readPath 支持点路径与数组下标，取不到给 undefined', () => {
    const payload = { data: { task_id: 't1', items: [{ url: 'u' }] } }
    expect(readPath(payload, 'data.task_id')).toBe('t1')
    expect(readPath(payload, 'data.items.0.url')).toBe('u')
    expect(readPath(payload, 'data.missing')).toBeUndefined()
    expect(readPath(payload, 'data.items.9.url')).toBeUndefined()
  })

  test('缺模板配置时给可照着改的错', async () => {
    await expect(
      asyncTemplateAdapter.generate({ prompt: 'cats' }, adapterCtxOf({ baseUrl: 'https://x', options: {} })),
    ).rejects.toThrow('缺少 submit')
  })

  test('提交 → 轮询 → 下载：字段按模板映射，进度有里程碑', async () => {
    const seen: string[] = []
    let polls = 0
    const { fetchImpl, calls } = fakeFetchOf((url) => {
      if (url.endsWith('/tasks')) {
        return new Response(JSON.stringify({ data: { task_id: 'task-1' } }), { status: 200 })
      }
      if (url.endsWith('/tasks/task-1')) {
        polls += 1
        return polls === 1
          ? new Response(JSON.stringify({ data: { status: 'running', progress: 40 } }), { status: 200 })
          : new Response(JSON.stringify({ data: { status: 'succeeded', video_url: 'https://cdn.example.com/out.mp4' } }), { status: 200 })
      }
      if (url === 'https://cdn.example.com/out.mp4') {
        return new Response(tinyMp4(), { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const options = {
      submit: { url: '/tasks', body: { text: '{prompt}', seconds: '{duration}', model: '{model}' } },
      taskIdPath: 'data.task_id',
      poll: { url: '/tasks/{taskId}' },
      statusPath: 'data.status',
      doneValues: ['succeeded'],
      failedValues: ['failed'],
      progressPath: 'data.progress',
      mediaUrlPath: 'data.video_url',
      pollIntervalMs: 50,
    }
    const result = await asyncTemplateAdapter.generate(
      { prompt: '海浪拍岸', durationSeconds: 5 },
      adapterCtxOf({
        baseUrl: 'https://api.example.com',
        options,
        fetchImpl,
        onProgress: (note) => seen.push(note),
      }),
    )
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.mime).toBe('video/mp4')
    // 提交体：duration 是数字不是字符串
    const submitCall = calls.find((call) => call.url.endsWith('/tasks'))
    expect(JSON.parse(String(submitCall?.init.body))).toEqual({ text: '海浪拍岸', seconds: 5, model: 'test-model' })
    expect(seen.some((note) => note.includes('任务已提交'))).toBe(true)
    expect(seen.some((note) => note.includes('生成进度：40'))).toBe(true)
  })
})

// ── OpenAI 图片协议 ─────────────────────────────────────────────────────────

describe('openai-images 协议', () => {
  test('认 b64_json：返回 PNG 字节，MIME 留给上层按魔数核', async () => {
    const png = tinyPng()
    const { fetchImpl } = fakeFetchOf((url) => {
      if (!url.endsWith('/images/generations')) throw new Error(`unexpected request: ${url}`)
      return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), { status: 200 })
    })
    const result = await openaiImagesAdapter.generate(
      { prompt: 'cat', size: '1024x1024', count: 2 },
      adapterCtxOf({ baseUrl: 'https://api.example.com/v1', fetchImpl }),
    )
    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.bytes.equals(png)).toBe(true)
    expect(resolveItemMime(result.items[0]!, 'image')).toBe('image/png')
  })

  test('认 data[].url：立即下载并带上远端文件名', async () => {
    const png = tinyPng()
    const { fetchImpl } = fakeFetchOf((url) => {
      if (url.endsWith('/images/generations')) {
        return new Response(JSON.stringify({ data: [{ url: 'https://cdn.example.com/cat.png' }] }), { status: 200 })
      }
      if (url === 'https://cdn.example.com/cat.png') {
        return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    const result = await openaiImagesAdapter.generate(
      { prompt: 'cat' },
      adapterCtxOf({ baseUrl: 'https://api.example.com/v1', fetchImpl }),
    )
    expect(result.items[0]?.mime).toBe('image/png')
    expect(result.items[0]?.name).toBe('cat.png')
  })

  test('429 / 5xx 重试一次；连续失败时错误带 body 前 500 字', async () => {
    let calls = 0
    const ok = fakeFetchOf(() => {
      calls += 1
      if (calls === 1) return new Response(JSON.stringify({ data: [{ b64_json: tinyPng().toString('base64') }] }), { status: 500 })
      return new Response(JSON.stringify({ data: [{ b64_json: tinyPng().toString('base64') }] }), { status: 200 })
    })
    const recovered = await openaiImagesAdapter.generate(
      { prompt: 'cat' },
      adapterCtxOf({ baseUrl: 'https://api.example.com/v1', fetchImpl: ok.fetchImpl }),
    )
    expect(ok.calls).toHaveLength(2)
    expect(recovered.items).toHaveLength(1)

    const failing = fakeFetchOf(() => new Response('upstream exploded: ' + 'x'.repeat(600), { status: 503 }))
    await expect(
      openaiImagesAdapter.generate({ prompt: 'cat' }, adapterCtxOf({ baseUrl: 'https://api.example.com/v1', fetchImpl: failing.fetchImpl })),
    ).rejects.toThrow(/连续两次失败.*upstream exploded/)
  })

  test('非 2xx 的错误带 body 前 500 字（4xx 不重试）', async () => {
    const failing = fakeFetchOf(() => new Response('{"error":"bad prompt"}', { status: 400 }))
    await expect(
      openaiImagesAdapter.generate({ prompt: 'cat' }, adapterCtxOf({ baseUrl: 'https://api.example.com/v1', fetchImpl: failing.fetchImpl })),
    ).rejects.toThrow(/HTTP 400.*bad prompt/)
    expect(failing.calls).toHaveLength(1)
  })
})

// ── 即梦 / Seedance ─────────────────────────────────────────────────────────

describe('jimeng-seedance 协议（按官方文档的请求组装）', () => {
  test('size 解释：宽高比 / 分辨率 / 像素尺寸折算', () => {
    expect(jimengSizeHints('16:9')).toEqual({ ratio: '16:9' })
    expect(jimengSizeHints('720p')).toEqual({ resolution: '720p' })
    expect(jimengSizeHints('1024x1024')).toEqual({ ratio: '1:1' })
    expect(jimengSizeHints('garbage')).toEqual({})
    expect(jimengSizeHints(undefined)).toEqual({})
  })

  test('提交体：文本 + 首帧参考图 + ratio / duration；options 显式配置优先', () => {
    const body = buildSubmitBody(
      { prompt: '海浪', size: '16:9', durationSeconds: 5, referenceImage: 'data:image/png;base64,AAAA' },
      adapterCtxOf({ baseUrl: '', model: 'doubao-seedance-1-0-pro-250528' }),
    )
    expect(body).toMatchObject({ model: 'doubao-seedance-1-0-pro-250528', ratio: '16:9', duration: 5 })
    expect(body['content']).toEqual([
      { type: 'text', text: '海浪' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' }, role: 'first_frame' },
    ])
    const overridden = buildSubmitBody(
      { prompt: 'p', size: '16:9' },
      adapterCtxOf({ baseUrl: '', model: 'm', options: { ratio: '9:16', generate_audio: false } }),
    )
    expect(overridden['ratio']).toBe('9:16')
    expect(overridden['generate_audio']).toBe(false)
  })

  test('提交 → 轮询 → 下载：读 content.video_url', async () => {
    let polls = 0
    const { fetchImpl, calls } = fakeFetchOf((url, init) => {
      if (url.endsWith('/contents/generations/tasks') && init.method === 'POST') {
        return new Response(JSON.stringify({ id: 'cgt-1' }), { status: 200 })
      }
      if (url.endsWith('/contents/generations/tasks/cgt-1') && init.method === 'GET') {
        polls += 1
        return polls === 1
          ? new Response(JSON.stringify({ id: 'cgt-1', status: 'running' }), { status: 200 })
          : new Response(JSON.stringify({ id: 'cgt-1', status: 'succeeded', content: { video_url: 'https://cdn.example.com/v.mp4' } }), { status: 200 })
      }
      if (url === 'https://cdn.example.com/v.mp4') {
        return new Response(tinyMp4(), { status: 200, headers: { 'content-type': 'video/mp4' } })
      }
      throw new Error(`unexpected request: ${url} ${String(init.method)}`)
    })
    const result = await jimengSeedanceAdapter.generate(
      { prompt: '海浪', durationSeconds: 5 },
      adapterCtxOf({ baseUrl: '', model: 'doubao-seedance-1-0-pro-250528', fetchImpl, options: { pollIntervalMs: 50 } }),
    )
    expect(result.items[0]?.mime).toBe('video/mp4')
    // 默认 BaseURL：没填时必须打到官方地址
    expect(calls[0]?.url).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks')
  })

  test('失败状态带服务端 message；测试连接按 401 / 4xx 区分鉴权', async () => {
    const failed = fakeFetchOf((url, init) => {
      if (url.endsWith('/contents/generations/tasks') && init.method === 'POST') {
        return new Response(JSON.stringify({ id: 'cgt-2' }), { status: 200 })
      }
      return new Response(JSON.stringify({ status: 'failed', error: { code: 'X', message: '内容审核未通过' } }), { status: 200 })
    })
    await expect(
      jimengSeedanceAdapter.generate({ prompt: 'p' }, adapterCtxOf({ baseUrl: '', model: 'm', fetchImpl: failed.fetchImpl })),
    ).rejects.toThrow(/视频生成任务失败.*内容审核未通过/)

    const unauthorized = fakeFetchOf(() => new Response('{"error":"auth"}', { status: 401 }))
    await expect(
      jimengSeedanceAdapter.test!(adapterCtxOf({ baseUrl: '', apiKey: 'bad', fetchImpl: unauthorized.fetchImpl })),
    ).rejects.toThrow(/鉴权失败/)
    const probe = fakeFetchOf(() => new Response('{"error":"task not found"}', { status: 404 }))
    await expect(
      jimengSeedanceAdapter.test!(adapterCtxOf({ baseUrl: '', fetchImpl: probe.fetchImpl })),
    ).resolves.toContain('鉴权通过')
  })

  test('中断：尽量发 DELETE 取消远端任务，并抛 AbortError', async () => {
    const controller = new AbortController()
    const deletes: string[] = []
    const { fetchImpl } = fakeFetchOf((url, init) => {
      if (url.endsWith('/contents/generations/tasks') && init.method === 'POST') {
        return new Response(JSON.stringify({ id: 'cgt-3' }), { status: 200 })
      }
      if (init.method === 'DELETE') {
        deletes.push(url)
        return new Response('', { status: 200 })
      }
      return new Response(JSON.stringify({ id: 'cgt-3', status: 'running' }), { status: 200 })
    })
    setTimeout(() => controller.abort(), 120)
    await expect(
      jimengSeedanceAdapter.generate(
        { prompt: 'p' },
        adapterCtxOf({ baseUrl: '', model: 'm', fetchImpl, signal: controller.signal, options: { pollIntervalMs: 30 } }),
      ),
    ).rejects.toThrow()
    expect(deletes.some((url) => url.endsWith('/contents/generations/tasks/cgt-3'))).toBe(true)
  })
})

// ── 落盘与卡片 ───────────────────────────────────────────────────────────────

describe('media.ts：落盘、卡片、上限', () => {
  test('resolveItemMime 按魔数核类型，类别不符直接报错', () => {
    expect(resolveItemMime({ bytes: tinyPng(), mime: '', name: '' }, 'image')).toBe('image/png')
    expect(resolveItemMime({ bytes: tinyMp4(), mime: '', name: '' }, 'video')).toBe('video/mp4')
    expect(() => resolveItemMime({ bytes: tinyMp4(), mime: 'video/mp4', name: '' }, 'image')).toThrow(/不是图片/)
  })

  test('单文件上限取配置与附件仓库类别上限的较小值', () => {
    expect(limitBytesOf('image', 200)).toBe(20 * 1024 * 1024)
    expect(limitBytesOf('video', 200)).toBe(200 * 1024 * 1024)
    expect(limitBytesOf('video', 1)).toBe(1024 * 1024)
  })

  test('saveGeneratedItems 落盘：sha / url / mime / bytes / name 齐全，url 是同源引用', () => {
    const items = saveGeneratedItems([{ bytes: tinyPng(), mime: '', name: '' }], 'image', 200)
    expect(items).toHaveLength(1)
    expect(items[0]?.sha).toMatch(/^[0-9a-f]{64}$/)
    expect(items[0]?.url).toBe(`/api/attachments/${String(items[0]?.sha)}?name=${encodeURIComponent(String(items[0]?.name))}`)
    expect(items[0]?.mime).toBe('image/png')
    expect(summarizeItems('image', items)).toContain('张图')
  })

  test('卡片契约逐字一致，且不含 base64 / path', () => {
    const items = saveGeneratedItems([{ bytes: tinyPng(), mime: '', name: 'cat.png' }], 'image', 200)
    const card = buildMediaCard({ kind: 'image', prompt: '一只猫', model: 'gpt-image-1', provider: 'openai-a', items })
    expect(Object.keys(card.call).sort()).toEqual(['card', 'kind', 'model', 'prompt', 'provider'])
    expect(Object.keys(card.result).sort()).toEqual(['card', 'items', 'kind'])
    expect(card.call.card).toBe('media')
    expect(card.result.items[0]).toEqual({
      sha: items[0]?.sha,
      url: items[0]?.url,
      mime: 'image/png',
      bytes: items[0]?.bytes,
      name: 'cat.png',
    })
    const serialized = JSON.stringify(card)
    expect(serialized).not.toContain('base64')
    expect(serialized).not.toContain('"path"')
  })

  test('超长 prompt 截到 500 字，保证卡片可重放且不撑大 jsonl', () => {
    const card = buildMediaCard({ kind: 'image', prompt: 'x'.repeat(900), model: 'm', provider: 'p', items: [] })
    expect(card.call.prompt).toHaveLength(501)
  })
})

// ── 工具 ─────────────────────────────────────────────────────────────────────

describe('工具（tools.ts）', () => {
  test('schema：名字、risk write、必填 prompt、count / seconds 区间', () => {
    const deps = { config: () => readMediaGenConfig(), adapters: registryOfBuiltins(), notice: () => undefined }
    const image = createImageTool(deps)
    const video = createVideoTool(deps)
    expect(image.name).toBe('generate_image')
    expect(image.risk).toBe('write')
    expect(image.parameters['required']).toEqual(['prompt'])
    const imageProps = image.parameters['properties'] as Record<string, Record<string, unknown>>
    expect(imageProps['count']).toMatchObject({ type: 'integer', minimum: 1, maximum: 4 })
    expect(imageProps['negative_prompt']).toBeDefined()
    expect(video.name).toBe('generate_video')
    expect(video.risk).toBe('write')
    const videoProps = video.parameters['properties'] as Record<string, Record<string, unknown>>
    expect(videoProps['seconds']).toMatchObject({ type: 'integer', minimum: 1, maximum: 30 })
    expect(videoProps['reference_image']).toBeDefined()
    expect(videoProps['service']).toBeDefined()
  })

  test('没开总开关 / 没配服务 / 没配密钥：返回可执行指引，不抛不联网', async () => {
    const deps = { config: () => readMediaGenConfig(), adapters: registryOfBuiltins(), notice: () => undefined }
    const imageTool = createImageTool(deps)
    const videoTool = createVideoTool(deps)

    resetConfig()
    const disabled = (await imageTool.run({ prompt: 'cat' }, toolCtxOf())) as ToolOutput
    expect(disabled.text).toContain('设置 → 图像 / 视频生成')

    resetConfig({ enabled: true })
    const noService = (await videoTool.run({ prompt: 'wave' }, toolCtxOf())) as ToolOutput
    expect(noService.text).toContain('还没配置生成服务')

    resetConfig({
      enabled: true,
      services: [serviceRow('openai-a', 'openai-images', 'https://api.example.com/v1', 'gpt-image-1')],
    })
    writeCredential('openai-a', '')
    const noKey = (await imageTool.run({ prompt: 'cat' }, toolCtxOf())) as ToolOutput
    expect(noKey.text).toContain('还没配 API key')
    expect(noKey.presentation).toBeUndefined()

    // 服务类别不符：拿图片服务生成视频 → 指引里说清
    const wrongKind = (await videoTool.run({ prompt: 'wave' }, toolCtxOf())) as ToolOutput
    expect(wrongKind.text).toContain('还没有可用的视频生成服务')

    // 指定不存在的服务
    const unknown = (await imageTool.run({ prompt: 'cat', service: 'nope' }, toolCtxOf())) as ToolOutput
    expect(unknown.text).toContain('服务表里没有')
  })

  test('图片端到端（假 fetch）：返回媒体卡、不回喂时没有 images、回喂时带 data URL', async () => {
    const png = tinyPng()
    vi.stubGlobal(
      'fetch',
      (async (input: unknown) => {
        expect(String(input)).toBe('https://api.example.com/v1/images/generations')
        return new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }), { status: 200 })
      }) as typeof fetch,
    )
    try {
      resetConfig({
        enabled: true,
        services: [serviceRow('openai-a', 'openai-images', 'https://api.example.com/v1', 'gpt-image-1')],
      })
      writeCredential('openai-a', 'sk-test')
      const deps = { config: () => readMediaGenConfig(), adapters: registryOfBuiltins(), notice: () => undefined }
      const tool = createImageTool(deps)

      const plain = (await tool.run({ prompt: '一只猫', count: 1 }, toolCtxOf())) as ToolOutput
      expect(plain.text).toContain('已生成')
      expect(plain.text).toContain('openai-a')
      const call = plain.presentation?.call as { card: string; kind: string; provider: string }
      expect(call.card).toBe('media')
      expect(call.kind).toBe('image')
      expect(call.provider).toBe('openai-a')
      const result = plain.presentation?.result as { card: string; kind: string; items: { sha: string; mime: string }[] }
      expect(result.items).toHaveLength(1)
      expect(result.items[0]?.mime).toBe('image/png')
      expect(plain.images).toBeUndefined()

      writePluginConfig(CONFIG_KEY, { feedBackToModel: true })
      const fed = (await tool.run({ prompt: '一只猫', count: 1 }, toolCtxOf())) as ToolOutput
      expect(fed.images).toHaveLength(1)
      expect(fed.images?.[0]).toMatch(/^data:image\/png;base64,/)
      // 回喂的 base64 不许进卡片
      expect(JSON.stringify(fed.presentation)).not.toContain('base64')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('视频端到端（假 fetch）：发里程碑通知，返回视频卡', async () => {
    const notices: string[] = []
    let polls = 0
    vi.stubGlobal(
      'fetch',
      (async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/contents/generations/tasks') && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'cgt-spec' }), { status: 200 })
        }
        if (url.endsWith('/contents/generations/tasks/cgt-spec')) {
          polls += 1
          return polls === 1
            ? new Response(JSON.stringify({ status: 'running' }), { status: 200 })
            : new Response(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://cdn.example.com/v.mp4' } }), { status: 200 })
        }
        if (url === 'https://cdn.example.com/v.mp4') {
          return new Response(tinyMp4(), { status: 200, headers: { 'content-type': 'video/mp4' } })
        }
        throw new Error(`unexpected request: ${url}`)
      }) as typeof fetch,
    )
    try {
      resetConfig({
        enabled: true,
        services: [
          {
            name: 'jimeng',
            protocol: 'jimeng-seedance',
            baseUrl: '',
            model: 'doubao-seedance-1-0-pro-250528',
            pollIntervalMs: 30,
          },
        ],
      })
      writeCredential('jimeng', 'ark-test')
      const deps = {
        config: () => readMediaGenConfig(),
        adapters: registryOfBuiltins(),
        notice: (_sessionPath: string, text: string) => notices.push(text),
      }
      const tool = createVideoTool(deps)
      const output = (await tool.run({ prompt: '海浪', seconds: 5 }, toolCtxOf())) as ToolOutput
      expect(output.text).toContain('视频')
      expect((output.presentation?.call as { kind: string }).kind).toBe('video')
      expect(notices.some((note) => note.includes('任务已提交'))).toBe(true)
      expect(notices.some((note) => note.includes('生成状态'))).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── 设置分区 ─────────────────────────────────────────────────────────────────

describe('设置分区（settings.ts）', () => {
  test('身份：id media-gen、order 12、标题来自字典', () => {
    const section = buildMediaGenSection(settingsDepsOf(registryOfBuiltins()))
    expect(section.id).toBe('media-gen')
    expect(section.order).toBe(12)
    expect(section.title).toBe(zh['section.title'])
    expect(Object.hasOwn(zh, 'section.title')).toBe(true)
  })

  test('字段顺序与形状：总开关 → 服务表 → 每个服务密钥/状态 → 默认服务 → 超时/上限/回喂 → 测试按钮', () => {
    resetConfig({
      services: [
        { name: 'openai-a', protocol: 'openai-images', baseUrl: 'https://api.example.com/v1', model: 'gpt-image-1' },
        { name: 'jimeng', protocol: 'jimeng-seedance', baseUrl: '', model: 'm' },
      ],
    })
    const section = buildMediaGenSection(settingsDepsOf(registryOfBuiltins()))
    const fields = section.fields()
    expect(fields.map((field) => field.type)).toEqual([
      'switch',
      'rows',
      'text',
      'fact',
      'text',
      'fact',
      'select',
      'select',
      'number',
      'number',
      'switch',
      'button',
    ])
    expect(fields.map(fieldKeyOf)).toEqual([
      'enabled',
      'services',
      'key:openai-a',
      'keyState:openai-a',
      'key:jimeng',
      'keyState:jimeng',
      'defaultImage',
      'defaultVideo',
      'videoTimeoutSeconds',
      'maxFileMb',
      'feedBackToModel',
      undefined,
    ])

    const rows = fields[1] as Extract<SettingsField, { type: 'rows' }>
    expect(rows.columns.map((column) => column.key)).toEqual(['name', 'protocol', 'baseUrl', 'model'])
    const protocolColumn = rows.columns[1] as Extract<(typeof rows.columns)[number], { type: 'select' }>
    expect(protocolColumn.options.map((option) => option.value)).toEqual(['openai-images', 'async-template', 'jimeng-seedance'])
    const defaultImage = fields[6] as Extract<SettingsField, { type: 'select' }>
    expect(defaultImage.options.map((option) => option.value)).toEqual(['', 'openai-a'])
    const defaultVideo = fields[7] as Extract<SettingsField, { type: 'select' }>
    expect(defaultVideo.options.map((option) => option.value)).toEqual(['', 'jimeng'])
    const button = fields[11] as Extract<SettingsField, { type: 'button' }>
    expect(button.action).toBe('test')
  })

  test('默认值：关、300 秒、200 MB、不回喂；密钥字段 values 永远空串', () => {
    resetConfig({
      services: [{ name: 'openai-a', protocol: 'openai-images', baseUrl: 'https://api.example.com/v1', model: 'm' }],
    })
    const section = buildMediaGenSection(settingsDepsOf(registryOfBuiltins()))
    const values = section.values() as Record<string, unknown>
    expect(values['enabled']).toBe(false)
    expect(values['videoTimeoutSeconds']).toBe(300)
    expect(values['maxFileMb']).toBe(200)
    expect(values['feedBackToModel']).toBe(false)
    expect(values['key:openai-a']).toBe('')
  })

  test('密钥保存后 values 仍不回显，状态行变「已配置」；清空等于删除', () => {
    resetConfig({
      enabled: true,
      services: [{ name: 'openai-a', protocol: 'openai-images', baseUrl: 'https://api.example.com/v1', model: 'm' }],
    })
    const section = buildMediaGenSection(settingsDepsOf(registryOfBuiltins()))
    writeCredential('openai-a', 'sk-very-secret')
    const values = section.values() as Record<string, unknown>
    expect(values['key:openai-a']).toBe('')
    expect(values['keyState:openai-a']).toBe(zh['state.keyConfigured'])
    expect(JSON.stringify(values)).not.toContain('sk-very-secret')

    const saved = section.save?.('key:openai-a', 'sk-another')
    expect(saved).toMatchObject({ notice: expect.any(String) })
    expect(readCredential('openai-a')).toBe('sk-another')
    section.save?.('key:openai-a', '')
    expect(credentialConfigured('openai-a')).toBe(false)
  })

  test('数字保存夹回区间；未知服务 / 未知键 / 类别不符给错误文案', () => {
    resetConfig({
      services: [
        { name: 'openai-a', protocol: 'openai-images', baseUrl: 'https://api.example.com/v1', model: 'm' },
        { name: 'jimeng', protocol: 'jimeng-seedance', baseUrl: '', model: 'm' },
      ],
    })
    const section = buildMediaGenSection(settingsDepsOf(registryOfBuiltins()))
    section.save?.('videoTimeoutSeconds', 9999)
    section.save?.('maxFileMb', 0)
    const config = readMediaGenConfig()
    expect(config.videoTimeoutSeconds).toBe(MEDIA_GEN_RANGES.videoTimeoutSeconds.max)
    expect(config.maxFileMb).toBe(MEDIA_GEN_RANGES.maxFileMb.min)
    expect(section.save?.('videoTimeoutSeconds', 'abc')).toBe(zh['save.notNumber'])
    expect(section.save?.('key:nope', 'x')).toContain('服务表里没有')
    expect(section.save?.('defaultImage', 'jimeng')).toContain('不是图片服务')
    expect(section.save?.('nonsense', 1)).toContain('没有这项')
  })

  test('保存服务表：按服务名合并手写模板，并清掉指向已删服务的默认值', () => {
    resetConfig({
      defaultImage: 'gone',
      services: [
        { name: 'v', protocol: 'async-template', baseUrl: 'https://x', model: 'm', poll: { url: '/t/{taskId}' } },
        { name: 'gone', protocol: 'openai-images', baseUrl: 'https://y/v1', model: 'm' },
      ],
    })
    const section = buildMediaGenSection(settingsDepsOf(registryOfBuiltins()))
    const saved = section.save?.('services', [serviceRow('v', 'async-template', 'https://z', 'm2')])
    expect(saved).toBeUndefined()
    const config = readMediaGenConfig()
    expect(config.services).toHaveLength(1)
    expect(config.services[0]?.options).toEqual({ poll: { url: '/t/{taskId}' } })
    expect(config.defaultImage).toBe('')
    expect(section.save?.('services', [{ name: '  ' }])).toContain('不能为空')
  })

  test('测试连接：关着时给提示；只测目标服务、不真生成；失败聚合成一句错误', async () => {
    resetConfig({ enabled: false })
    const registry = registryOfBuiltins()
    const section = buildMediaGenSection(settingsDepsOf(registry))
    await expect(section.action?.('test')).resolves.toBe(zh['action.testDisabled'])

    let generated = false
    registry.register({
      id: 'fake-video',
      label: '假视频协议',
      kind: 'video',
      async generate() {
        generated = true
        return { items: [], text: '' }
      },
      async test() {
        return 'OK'
      },
    })
    resetConfig({
      enabled: true,
      defaultVideo: 'fake',
      services: [{ name: 'fake', protocol: 'fake-video', baseUrl: '', model: 'm' }],
    })
    const fakeSection = buildMediaGenSection(settingsDepsOf(registry))
    writeCredential('fake', 'spec-key')
    const message = await fakeSection.action?.('test')
    expect(message).toBe('fake：OK')
    expect(generated).toBe(false)

    registry.register({
      id: 'broken-video',
      label: '坏协议',
      kind: 'video',
      async generate() {
        return { items: [], text: '' }
      },
      async test() {
        throw new Error('端点不通')
      },
    })
    resetConfig({
      enabled: true,
      defaultVideo: 'broken',
      services: [{ name: 'broken', protocol: 'broken-video', baseUrl: '', model: 'm' }],
    })
    writeCredential('broken', 'spec-key')
    const brokenSection = buildMediaGenSection(settingsDepsOf(registry))
    let failure = ''
    try {
      await brokenSection.action?.('test')
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    expect(failure).toContain('端点不通')
  })
})

// ── 插件装配 ─────────────────────────────────────────────────────────────────

describe('插件装配（index.ts）', () => {
  test('apply：注册两个工具、一个设置分区（inSettings）、provide 可选服务', () => {
    resetConfig()
    const tools: ToolEntry[] = []
    let section: SettingsSectionSpec | undefined
    let sectionOptions: { inSettings?: boolean } | undefined
    let service: { registerAdapter: (adapter: never) => void; listAdapters: () => readonly unknown[] } | undefined
    const emitted: string[] = []
    const ctx = {
      tools: {
        register: (tool: ToolEntry) => {
          tools.push(tool)
          return () => undefined
        },
      },
      settings: {
        registerSection: (spec: SettingsSectionSpec, options?: { inSettings?: boolean }) => {
          section = spec
          sectionOptions = options
          return () => undefined
        },
      },
      provide: (name: string, value: typeof service) => {
        expect(name).toBe('mediaGen')
        service = value
        return () => undefined
      },
      effect: (run: () => unknown) => {
        const off = run()
        return typeof off === 'function' ? off : () => undefined
      },
      emit: (event: string) => {
        emitted.push(event)
      },
    }
    const dispose = mediaGenPlugin.apply?.(ctx as never, {} as never) as (() => void) | undefined
    expect(tools.map((tool) => tool.name)).toEqual(['generate_image', 'generate_video'])
    expect(section?.id).toBe('media-gen')
    expect(section?.order).toBe(12)
    expect(sectionOptions?.inSettings).toBe(true)
    expect(service).toBeDefined()
    expect(service?.listAdapters()).toHaveLength(3)
    service?.registerAdapter({ id: 'third-party', label: 'x', kind: 'image', generate: async () => ({ items: [], text: '' }) } as never)
    expect(emitted).toContain('dsc/changed')
    expect(service?.listAdapters()).toHaveLength(4)
    // 重复注册要抛（不静默覆盖）
    expect(() => service?.registerAdapter({ id: 'third-party', label: 'x', kind: 'image', generate: async () => ({ items: [], text: '' }) } as never)).toThrow(/已经注册过/)
    dispose?.()
  })
})

// ── 文案字典 ─────────────────────────────────────────────────────────────────

describe('界面文案字典', () => {
  test('中英两份键集一致、英文值里没有汉字、中文值非空', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const [key, value] of Object.entries(en)) {
      expect(value, `en missing value for ${key}`).not.toBe('')
      expect(/[\u4e00-\u9fff]/.test(value), `en has CJK in ${key}`).toBe(false)
    }
    for (const [key, value] of Object.entries(zh)) {
      expect(value, `zh missing value for ${key}`).not.toBe('')
    }
  })

  test('清单译本（locale/en.json）有 title / description', () => {
    const manifest = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')) as Record<string, string>
    expect(manifest['title']?.trim()).not.toBe('')
    expect(manifest['description']?.trim()).not.toBe('')
  })

  test('插件清单声明：order 3785、toggleable、experimental、settingsSection', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string
      pneuma: Record<string, unknown>
      exports: Record<string, unknown>
    }
    expect(manifest.pneuma['order']).toBe(3785)
    expect(manifest.pneuma['toggleable']).toBe(true)
    expect(manifest.pneuma['experimental']).toBe(true)
    expect(manifest.pneuma['settingsSection']).toBe('media-gen')
    expect(manifest.pneuma['resolution']).toBe('overridable')
    expect(Object.keys(manifest.exports).sort()).toEqual(['.', './cordis.patch.yml', './locale/*.json', './package.json'])
  })
})

// ── 配置持久化（辅助函数直测，防止测试帮手自己骗自己）────────────────────────

test('resolvePluginConfig 与 readMediaGenConfig 读取的是同一份磁盘配置', () => {
  resetConfig({ enabled: true, videoTimeoutSeconds: 42 })
  expect(resolvePluginConfig(CONFIG_KEY)['videoTimeoutSeconds']).toBe(42)
  expect(readMediaGenConfig().videoTimeoutSeconds).toBe(42)
})
