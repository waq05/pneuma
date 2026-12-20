/**
 * ocr 包级测试：纯逻辑，不联网、不真跑模型、不真跑 PowerShell（Windows 引擎的通道是注入的假实现）。
 *
 * 覆盖：配置归一、引擎注册表与回落链、读图校验（上限/魔数）、三个引擎的可用性判定与请求组装、
 * 阿里云 V3 签名（官方验证向量）、工具回执与路径护栏、设置分区字段/默认值/只写不读密钥、
 * 插件装配与 disposer。
 *
 * 环境隔离：`DSC_HOME` 指向 mkdtemp 的临时目录，`plugins.json` / `credentials.yaml` 都写在那里，
 * 真实 `~/.dsc` 一个字节都不碰；`writeProviderKey` 会顺手写 `process.env`，测试结束清掉。
 *
 * @module @pneuma/ocr/tests
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { StreamHandlers, StreamRequest, StreamResult } from '@pneuma/runtime/core/llm.js'
import type { OcrConfig } from '../config.js'
import type { EngineRegistry, OcrEngine } from '../engines.js'

const home = mkdtempSync(join(tmpdir(), 'dsc-ocr-spec-'))
process.env.DSC_HOME = home

const config = await import('../config.js')
const engines = await import('../engines.js')
const vision = await import('../engines/vision.js')
const windows = await import('../engines/windows.js')
const cloud = await import('../engines/cloud-aliyun.js')
const tools = await import('../tools.js')
const settings = await import('../settings.js')
const { ocrPlugin } = await import('../index.js')
const { isEnvFamily } = await import('@pneuma/runtime/core/path-policy.js')

afterAll(() => {
  for (const ref of ['OCR_ALIYUN_ACCESS_KEY_ID', 'OCR_ALIYUN_ACCESS_KEY_SECRET', 'OCR_MY_OCR_ACCESS_KEY_ID']) {
    delete process.env[ref]
  }
  delete process.env.DSC_HOME
  rmSync(home, { recursive: true, force: true })
})

/** 一段带 PNG 魔数的字节（够过魔数校验，不必是真能解码的图）。 */
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24, 0),
])

/** 往临时目录写一个文件，返回绝对路径。 */
function tempFile(name: string, bytes: Buffer | string = PNG_BYTES): string {
  const path = join(home, name)
  writeFileSync(path, bytes)
  return path
}

/** 一次不中断的取消信号。 */
function freshSignal(): AbortSignal {
  return new AbortController().signal
}

/** 假引擎：按参数决定可用性与识别结果。 */
function fakeEngine(
  id: string,
  options: { label?: string; available?: boolean; reason?: string; text?: string; fail?: string; ms?: number } = {},
): OcrEngine {
  const label = options.label ?? id
  return {
    id,
    label,
    available: async () => options.available ?? true,
    ...(options.reason === undefined ? {} : { unavailableReason: async () => options.reason ?? '' }),
    recognize: async () => {
      if (options.fail !== undefined) throw new Error(options.fail)
      return { text: options.text ?? `${id} text`, engine: id, ms: options.ms ?? 12 }
    },
  }
}

/** 把 UTF-8 文本包成 windows 引擎认的 Base64 输出行。 */
function winPayload(text: string): string {
  return `OCRRESULT:${Buffer.from(text, 'utf8').toString('base64')}`
}

// ── 配置归一 ────────────────────────────────────────────────────────────────

describe('config', () => {
  test('缺省：总开关关、视觉模型、回落 vision,windows、语言 auto、没有云服务', () => {
    expect(config.readOcrConfig({})).toEqual({
      enabled: false,
      defaultEngine: 'vision',
      fallbackOrder: 'vision,windows',
      lang: 'auto',
      cloudServices: [],
    })
  })

  test('错值退回缺省：语言认不出用 auto、默认引擎空用 vision', () => {
    const parsed = config.readOcrConfig({ enabled: 'true', lang: 'klingon', defaultEngine: '  ' })
    expect(parsed.enabled).toBe(true)
    expect(parsed.lang).toBe('auto')
    expect(parsed.defaultEngine).toBe('vision')
  })

  test('回落顺序拆 id：中英文逗号、空格都当分隔符，去空去重后交给引擎时保留原顺序', () => {
    expect(config.parseEngineList('vision, windows cloud，eng')).toEqual(['vision', 'windows', 'cloud', 'eng'])
    expect(config.parseEngineList(' Vision , ,WINDOWS ')).toEqual(['vision', 'windows'])
    expect(config.parseEngineList(undefined)).toEqual([])
  })

  test('云服务表：非对象行丢掉、空行保留、协议缺省 aliyun、BaseURL 去尾斜杠', () => {
    expect(
      config.readCloudServices([
        { name: 'aliyun', protocol: '', baseUrl: 'https://ocr-api.cn-hangzhou.aliyuncs.com/' },
        'bad',
        { name: '' },
        null,
      ]),
    ).toEqual([
      { name: 'aliyun', protocol: 'aliyun', baseUrl: 'https://ocr-api.cn-hangzhou.aliyuncs.com' },
      { name: '', protocol: 'aliyun', baseUrl: '' },
    ])
  })

  test('凭据 ref：服务名转大写常量，非 ASCII 名字退成确定性后缀', () => {
    expect(config.credentialRefs('aliyun')).toEqual({
      idRef: 'OCR_ALIYUN_ACCESS_KEY_ID',
      secretRef: 'OCR_ALIYUN_ACCESS_KEY_SECRET',
    })
    expect(config.credentialRefs('my.service-1').idRef).toBe('OCR_MY_SERVICE_1_ACCESS_KEY_ID')
    const chinese = config.credentialRefs('阿里云')
    expect(chinese.idRef).toMatch(/^OCR_[0-9A-F]{8}_ACCESS_KEY_ID$/)
    expect(config.credentialRefs('阿里云')).toEqual(chinese)
  })

  test('有效云服务只认非空名 + aliyun 协议的第一行；端点缺省用官方杭州地址', () => {
    const cfg = config.readOcrConfig({
      cloudServices: [
        { name: '', protocol: 'aliyun', baseUrl: '' },
        { name: 'aliyun', protocol: 'aliyun', baseUrl: '' },
        { name: 'other', protocol: 'aliyun', baseUrl: 'https://example.com' },
      ],
    })
    const active = config.activeCloudService(cfg)
    expect(active?.name).toBe('aliyun')
    expect(config.endpointOf(active!)).toBe('https://ocr-api.cn-hangzhou.aliyuncs.com')
    expect(config.endpointOf({ name: 'x', protocol: 'aliyun', baseUrl: 'https://example.com' })).toBe(
      'https://example.com',
    )
  })
})

// ── 引擎注册表 / 回落链 ──────────────────────────────────────────────────────

describe('engines', () => {
  test('注册表：注册、按 id 取、退订只摘自己、重复 id 当场报错', () => {
    const registry = engines.createEngineRegistry()
    const first = fakeEngine('a')
    const offFirst = registry.register(first)
    const offSecond = registry.register(fakeEngine('b'))
    expect(registry.list().map((engine) => engine.id)).toEqual(['a', 'b'])
    expect(registry.get('a')).toBe(first)
    expect(() => registry.register(fakeEngine('a'))).toThrow('重复')
    offFirst()
    expect(registry.get('a')).toBeUndefined()
    offSecond()
    expect(registry.list()).toEqual([])
    registry.dispose()
  })

  test('回落链：默认引擎在前、去重保序；显式 engine 排第一', () => {
    expect(engines.buildEngineChain('vision', 'vision,windows,cloud')).toEqual(['vision', 'windows', 'cloud'])
    expect(engines.buildEngineChain('vision', 'windows', 'cloud')).toEqual(['cloud', 'vision', 'windows'])
    expect(engines.buildEngineChain('vision', '')).toEqual(['vision'])
  })

  test('回落执行：不可用的跳过并通知，失败的跳过并通知，第三个引擎成功', async () => {
    const registry = engines.createEngineRegistry()
    registry.register(fakeEngine('a', { available: false, reason: '模型不收图' }))
    registry.register(fakeEngine('b', { fail: '端点 400' }))
    registry.register(fakeEngine('c', { label: 'C 引擎', text: '读出来的字', ms: 1500 }))
    const notices: string[] = []
    const outcome = await engines.runOcrChain({
      registry,
      chain: ['a', 'b', 'c'],
      input: { imagePath: 'x.png', mime: 'image/png' },
      signal: freshSignal(),
      onNotice: (text) => notices.push(text),
    })
    expect(outcome.result.text).toBe('读出来的字')
    expect(outcome.label).toBe('C 引擎')
    expect(outcome.skipped.map((item) => item.engine)).toEqual(['a', 'b'])
    expect(outcome.skipped[0]?.reason).toBe('模型不收图')
    expect(outcome.skipped[1]?.reason).toBe('端点 400')
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('模型不收图')
    expect(notices[1]).toContain('端点 400')
  })

  test('全部不可用时抛错，文案列出每个引擎的原因并指路设置页', async () => {
    const registry = engines.createEngineRegistry()
    registry.register(fakeEngine('a', { available: false, reason: '没有语言包' }))
    await expect(
      engines.runOcrChain({
        registry,
        chain: ['a', 'missing'],
        input: { imagePath: 'x.png', mime: 'image/png' },
        signal: freshSignal(),
      }),
    ).rejects.toThrow(/设置 → OCR 识图/)
    await expect(
      engines.runOcrChain({
        registry,
        chain: ['a', 'missing'],
        input: { imagePath: 'x.png', mime: 'image/png' },
        signal: freshSignal(),
      }),
    ).rejects.toThrow(/没有语言包/)
  })

  test('取消信号：开始前已中断就报「已取消」，不再试引擎', async () => {
    const registry = engines.createEngineRegistry()
    registry.register(fakeEngine('a'))
    const controller = new AbortController()
    controller.abort()
    await expect(
      engines.runOcrChain({
        registry,
        chain: ['a'],
        input: { imagePath: 'x.png', mime: 'image/png' },
        signal: controller.signal,
      }),
    ).rejects.toThrow('已取消')
  })
})

// ── 读图校验 ────────────────────────────────────────────────────────────────

describe('读图校验', () => {
  test('魔数认类型：png / jpeg / gif / webp / bmp，认不出给 null', () => {
    expect(engines.sniffImageMime(PNG_BYTES)).toBe('image/png')
    expect(engines.sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00]))).toBe('image/jpeg')
    expect(engines.sniffImageMime(Buffer.from('GIF89a', 'ascii'))).toBe('image/gif')
    expect(
      engines.sniffImageMime(
        Buffer.concat([
          Buffer.from('RIFF', 'ascii'),
          Buffer.from([0, 0, 0, 0]),
          Buffer.from('WEBP', 'ascii'),
        ]),
      ),
    ).toBe('image/webp')
    expect(engines.sniffImageMime(Buffer.from('BM', 'ascii'))).toBe('image/bmp')
    expect(engines.sniffImageMime(Buffer.from('not an image', 'utf8'))).toBeNull()
  })

  test('真文件：读到字节与 mime；扩展名不支持 / 内容不是图片都要给出能直接展示的报错', async () => {
    const good = await engines.loadImageForOcr(tempFile('ok.png'))
    expect(good.mime).toBe('image/png')
    expect(good.size).toBe(PNG_BYTES.length)

    await expect(engines.loadImageForOcr(tempFile('note.txt', 'hello'))).rejects.toThrow(/只接受图片/)
    await expect(engines.loadImageForOcr(tempFile('fake.png', 'not png'))).rejects.toThrow(/字节不像图片/)
  })

  test('超过 6MB 上限：拒绝并说明先压缩', async () => {
    const path = tempFile('big.png', Buffer.concat([PNG_BYTES, Buffer.alloc(engines.IMAGE_MAX_BYTES)]))
    await expect(engines.loadImageForOcr(path)).rejects.toThrow(/超过 6MB 上限/)
  })
})

// ── vision 引擎 ─────────────────────────────────────────────────────────────

describe('vision 引擎', () => {
  /** 记下请求的假 llm。 */
  const makeLlm = (modalities: string[], reply: Partial<StreamResult> = {}) => {
    const calls: StreamRequest[] = []
    return {
      calls,
      llm: {
        inputModalities: modalities,
        route: () => ({ api: 'openai-completions', baseUrl: 'https://llm.example/v1', apiKey: 'sk-x', model: 'm1' }),
        stream: async (_api: string, request: StreamRequest, _handlers: StreamHandlers): Promise<StreamResult> => {
          calls.push(request)
          return {
            text: reply.text ?? '  第一行\n第二行  ',
            reasoning: '',
            toolCalls: [],
            usage: null,
            finishReason: reply.finishReason ?? 'stop',
          }
        },
      },
    }
  }

  test('可用性看模型声明的模态；不可用时说清去哪勾图片', async () => {
    const noImage = vision.createVisionEngine({ llm: makeLlm(['text']).llm, label: '视觉模型' })
    expect(await noImage.available()).toBe(false)
    expect(await noImage.unavailableReason?.()).toMatch(/设置 → 模型/)
    const withImage = vision.createVisionEngine({ llm: makeLlm(['text', 'image']).llm, label: '视觉模型' })
    expect(await withImage.available()).toBe(true)
  })

  test('请求形状：固定提示词 + image_url data URL；返回去首尾空白后的正文', async () => {
    const { llm, calls } = makeLlm(['image'])
    const engine = vision.createVisionEngine({
      llm,
      label: '视觉模型',
      now: (() => {
        let tick = 0
        return () => (tick += 1000)
      })(),
      load: async () => ({ bytes: PNG_BYTES, mime: 'image/png', size: PNG_BYTES.length, path: 'x.png' }),
    })
    const result = await engine.recognize({ imagePath: 'x.png', mime: 'image/png', lang: 'auto' }, { signal: freshSignal() })
    expect(result.text).toBe('第一行\n第二行')
    expect(result.engine).toBe('vision')
    expect(result.ms).toBe(1000)
    expect(calls).toHaveLength(1)
    const request = calls[0]!
    expect(request.model).toBe('m1')
    expect(request.baseUrl).toBe('https://llm.example/v1')
    expect(request.messages[0]?.content).toContain('只输出识别到的文字')
    const parts = request.messages[1]?.content
    expect(Array.isArray(parts)).toBe(true)
    const imagePart = (parts as { type: string; image_url?: { url: string } }[]).find(
      (part) => part.type === 'image_url',
    )
    expect(imagePart?.image_url?.url.startsWith('data:image/png;base64,')).toBe(true)
  })

  test('语言提示只加倾向；输出被截断（finishReason=length）时补一句说明', async () => {
    const { llm, calls } = makeLlm(['image'], { text: 'abc', finishReason: 'length' })
    const engine = vision.createVisionEngine({
      llm,
      label: '视觉模型',
      load: async () => ({ bytes: PNG_BYTES, mime: 'image/png', size: 1, path: 'x.png' }),
    })
    const result = await engine.recognize(
      { imagePath: 'x.png', mime: 'image/png', lang: 'chi_sim' },
      { signal: freshSignal() },
    )
    expect(calls[0]?.messages[0]?.content).toContain('简体中文')
    expect(result.text).toContain('输出上限')
  })

  test('模型一个字都没返回：报错而不是回一个空字符串', async () => {
    const { llm } = makeLlm(['image'], { text: '   ' })
    const engine = vision.createVisionEngine({
      llm,
      label: '视觉模型',
      load: async () => ({ bytes: PNG_BYTES, mime: 'image/png', size: 1, path: 'x.png' }),
    })
    await expect(engine.recognize({ imagePath: 'x.png', mime: 'image/png' }, { signal: freshSignal() })).rejects.toThrow(
      /没有返回任何文字/,
    )
  })
})

// ── windows 引擎（注入假 PowerShell 通道） ──────────────────────────────────

describe('windows 引擎', () => {
  test('非 Windows 永远不可用，原因说清', async () => {
    const engine = windows.createWindowsEngine({ label: 'Windows 本地 OCR', platform: () => 'linux' })
    expect(await engine.available()).toBe(false)
    expect(await engine.unavailableReason?.()).toContain('只在 Windows 上可用')
  })

  test('没有 OCR 语言包：不可用并给装法', async () => {
    const engine = windows.createWindowsEngine({
      label: 'Windows 本地 OCR',
      platform: () => 'win32',
      runPowerShell: async () => winPayload('OK|'),
    })
    expect(await engine.available()).toBe(false)
    expect(await engine.unavailableReason?.()).toContain('可选功能')
  })

  test('识别：语言标签按语言挑、中文汉字间空格合并、结果带引擎与耗时', async () => {
    const scripts: string[] = []
    const engine = windows.createWindowsEngine({
      label: 'Windows 本地 OCR',
      platform: () => 'win32',
      now: (() => {
        let tick = 0
        return () => (tick += 800)
      })(),
      runPowerShell: async (script) => {
        scripts.push(script)
        if (script.includes('AvailableRecognizerLanguages')) return winPayload('OK|en-US|zh-Hans-CN')
        return winPayload('OK|你 好 ， 识 图 test')
      },
    })
    expect(await engine.available()).toBe(true)
    const result = await engine.recognize(
      { imagePath: 'C:\\tmp\\a.png', mime: 'image/png', lang: 'chi_sim' },
      { signal: freshSignal() },
    )
    expect(result.text).toBe('你好，识图 test')
    expect(result.engine).toBe('windows')
    expect(result.ms).toBeGreaterThan(0)
    expect(scripts.some((script) => script.includes("'zh-Hans-CN'"))).toBe(true)
  })

  test('语言包不存在：报错里列出已有语言与装法；PowerShell 报错原样上抛', async () => {
    const noChi = windows.createWindowsEngine({
      label: 'Windows 本地 OCR',
      platform: () => 'win32',
      runPowerShell: async () => winPayload('OK|en-US'),
    })
    await expect(
      noChi.recognize({ imagePath: 'C:\\a.png', mime: 'image/png', lang: 'chi_sim' }, { signal: freshSignal() }),
    ).rejects.toThrow(/没有装「chi_sim」/)

    const failing = windows.createWindowsEngine({
      label: 'Windows 本地 OCR',
      platform: () => 'win32',
      runPowerShell: async (script) =>
        script.includes('AvailableRecognizerLanguages') ? winPayload('OK|en-US') : winPayload('ERR|文件读不了'),
    })
    await expect(
      failing.recognize({ imagePath: 'C:\\a.png', mime: 'image/png', lang: 'auto' }, { signal: freshSignal() }),
    ).rejects.toThrow(/文件读不了/)
  })

  test('pickLanguageTag 与 normalizeCjkSpacing 两个纯函数的边角', () => {
    expect(windows.pickLanguageTag('chi_sim', ['en-US', 'zh-Hans-CN'])).toBe('zh-Hans-CN')
    expect(windows.pickLanguageTag('eng', ['zh-Hans-CN', 'en-GB'])).toBe('en-GB')
    expect(windows.pickLanguageTag('auto', ['zh-Hans-CN'])).toBe('')
    expect(windows.pickLanguageTag('chi_sim', ['en-US'])).toBe('')
    expect(windows.normalizeCjkSpacing('你 好 ， 识 图 A B')).toBe('你好，识图 A B')
  })
})

// ── 阿里云云引擎 ────────────────────────────────────────────────────────────

describe('cloud-aliyun 引擎', () => {
  /** 官方文档给的验证向量（AccessKeySecret / nonce / date / 各头都照抄）。 */
  const official = cloud.signAliyunV3({
    method: 'POST',
    host: 'ecs.cn-shanghai.aliyuncs.com',
    uri: '/',
    query: {
      ImageId: 'win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd',
      RegionId: 'cn-shanghai',
    },
    headers: {
      'x-acs-action': 'RunInstances',
      'x-acs-version': '2014-05-26',
      'x-acs-date': '2023-10-26T10:22:32Z',
      'x-acs-signature-nonce': '3156853299f313e23d1673dc12e1703d',
    },
    body: Buffer.from(''),
    accessKeyId: 'YourAccessKeyId',
    accessKeySecret: 'YourAccessKeySecret',
  })

  test('V3 签名与官方验证向量逐字节一致（canonical 哈希、StringToSign、Signature）', () => {
    expect(official.headers['x-acs-content-sha256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(official.canonicalRequest.startsWith('POST\n/\nImageId=')).toBe(true)
    expect(official.canonicalRequest).toContain(
      'host:ecs.cn-shanghai.aliyuncs.com\nx-acs-action:RunInstances\nx-acs-content-sha256:',
    )
    // 头与 signedHeaders 之间有一个空行（官方示例的样子）。
    expect(official.canonicalRequest).toContain(
      '\n\nhost;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version\n',
    )
    expect(official.stringToSign).toBe(
      'ACS3-HMAC-SHA256\n7ea06492da5221eba5297e897ce16e55f964061054b7695beedaac1145b1e259',
    )
    expect(official.signature).toBe('06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0')
    expect(official.authorization).toBe(
      'ACS3-HMAC-SHA256 Credential=YourAccessKeyId,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0',
    )
  })

  test('签名边角：RFC3986 编码、query 排序、缺 action 报错、AK 为空报错', () => {
    expect(cloud.percentEncode("a b*c!'()~")).toBe('a%20b%2Ac%21%27%28%29~')
    expect(cloud.sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(cloud.hmacSha256Hex('key', 'data')).toHaveLength(64)
    const signed = cloud.signAliyunV3({
      method: 'POST',
      host: 'ocr-api.cn-hangzhou.aliyuncs.com',
      query: { b: '2', a: '1' },
      headers: { 'x-acs-action': 'RecognizeGeneral', 'x-acs-version': '2021-07-07' },
      body: Buffer.from('xyz'),
      accessKeyId: 'AK',
      accessKeySecret: 'SK',
    })
    expect(signed.canonicalRequest.split('\n')[2]).toBe('a=1&b=2')
    expect(() =>
      cloud.signAliyunV3({
        method: 'POST',
        host: 'h',
        headers: { 'x-acs-version': '2021-07-07' },
        body: Buffer.alloc(0),
        accessKeyId: 'AK',
        accessKeySecret: 'SK',
      }),
    ).toThrow(/x-acs-action/)
    expect(() =>
      cloud.signAliyunV3({
        method: 'POST',
        host: 'h',
        headers: { 'x-acs-action': 'A', 'x-acs-version': 'v' },
        body: Buffer.alloc(0),
        accessKeyId: '',
        accessKeySecret: 'SK',
      }),
    ).toThrow(/AccessKeyId/)
  })

  test('响应解析：Data 是 JSON 字符串、已展开对象、prism_wordsInfo 兜底、错误码与非 JSON', () => {
    expect(cloud.parseAliyunOcrResponse(JSON.stringify({ RequestId: 'r', Data: JSON.stringify({ content: '你好' }) }))).toBe(
      '你好',
    )
    expect(cloud.parseAliyunOcrResponse(JSON.stringify({ content: 'direct' }))).toBe('direct')
    expect(
      cloud.parseAliyunOcrResponse(
        JSON.stringify({ Data: JSON.stringify({ prism_wordsInfo: [{ word: '第一行' }, { word: '第二行' }] }) }),
      ),
    ).toBe('第一行\n第二行')
    expect(() => cloud.parseAliyunOcrResponse(JSON.stringify({ Code: 'noPermission', Message: '没授权' }))).toThrow(
      /noPermission：没授权/,
    )
    expect(() => cloud.parseAliyunOcrResponse('<html>bad gateway</html>')).toThrow(/不是 JSON/)
  })

  test('可用性：没服务 / 缺密钥 / 齐了；原因指向设置页', async () => {
    const noService = cloud.createAliyunCloudEngine({
      label: '阿里云读光',
      getConfig: () => config.readOcrConfig({}),
      getCredential: () => '',
    })
    expect(await noService.available()).toBe(false)
    expect(await noService.unavailableReason?.()).toContain('设置 → OCR 识图')

    const cfg = config.readOcrConfig({ cloudServices: [{ name: 'aliyun', protocol: 'aliyun', baseUrl: '' }] })
    const noKey = cloud.createAliyunCloudEngine({ label: '阿里云读光', getConfig: () => cfg, getCredential: () => '' })
    expect(await noKey.available()).toBe(false)
    expect(await noKey.unavailableReason?.()).toContain('OCR_ALIYUN_ACCESS_KEY_ID')

    const ready = cloud.createAliyunCloudEngine({
      label: '阿里云读光',
      getConfig: () => cfg,
      getCredential: (ref) => (ref.endsWith('_ID') ? 'AKID' : 'SECRET'),
    })
    expect(await ready.available()).toBe(true)
  })

  test('识别：请求打到官方端点、带 V3 Authorization、图片二进制进 body，解析文字返回', async () => {
    const cfg = config.readOcrConfig({ cloudServices: [{ name: 'aliyun', protocol: 'aliyun', baseUrl: '' }] })
    const calls: { url: string; headers: Record<string, string>; body: unknown }[] = []
    const engine = cloud.createAliyunCloudEngine({
      label: '阿里云读光',
      getConfig: () => cfg,
      getCredential: (ref) => (ref.endsWith('_ID') ? 'AKID' : 'SECRET'),
      load: async () => ({ bytes: PNG_BYTES, mime: 'image/png', size: PNG_BYTES.length, path: 'x.png' }),
      now: (() => {
        let tick = 0
        return () => (tick += 500)
      })(),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: init?.body,
        })
        return new Response(JSON.stringify({ RequestId: 'r', Data: JSON.stringify({ content: '云识别结果' }) }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })
    const result = await engine.recognize({ imagePath: 'x.png', mime: 'image/png', lang: 'chi_sim' }, { signal: freshSignal() })
    expect(result.text).toBe('云识别结果')
    expect(result.engine).toBe('cloud')
    expect(result.ms).toBe(500)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url.startsWith('https://ocr-api.cn-hangzhou.aliyuncs.com')).toBe(true)
    expect(calls[0]!.headers['x-acs-action']).toBe('RecognizeGeneral')
    expect(calls[0]!.headers['x-acs-version']).toBe('2021-07-07')
    expect(calls[0]!.headers.Authorization).toMatch(/^ACS3-HMAC-SHA256 Credential=AKID,SignedHeaders=/)
    expect(Buffer.isBuffer(calls[0]!.body)).toBe(true)
  })

  test('识别失败：HTTP 非 2xx 的错误里带状态码与正文摘要', async () => {
    const cfg = config.readOcrConfig({ cloudServices: [{ name: 'aliyun', protocol: 'aliyun', baseUrl: '' }] })
    const engine = cloud.createAliyunCloudEngine({
      label: '阿里云读光',
      getConfig: () => cfg,
      getCredential: () => 'x',
      load: async () => ({ bytes: PNG_BYTES, mime: 'image/png', size: 1, path: 'x.png' }),
      fetchImpl: (async () => new Response('{"Code":"Throttling"}', { status: 429 })) as typeof fetch,
    })
    await expect(engine.recognize({ imagePath: 'x.png', mime: 'image/png' }, { signal: freshSignal() })).rejects.toThrow(
      /HTTP 429/,
    )
  })
})

// ── ocr_image 工具 ──────────────────────────────────────────────────────────

describe('ocr_image 工具', () => {
  /** 造一个可选引擎集合的注册表。 */
  function registryWith(...list: OcrEngine[]): EngineRegistry {
    const registry = engines.createEngineRegistry()
    for (const engine of list) registry.register(engine)
    return registry
  }

  const toolCtx = (cwd: string) =>
    ({ cwd, signal: freshSignal(), sessionId: 's1', sessionPath: '/tmp/s1.jsonl' }) as never

  test('工具声明：名字 ocr_image、risk read、path 必填、三个参数', () => {
    const tool = tools.createOcrTool({
      getConfig: () => config.DEFAULT_OCR_CONFIG,
      registry: engines.createEngineRegistry(),
      emitNotice: () => {},
    })
    expect(tool.name).toBe('ocr_image')
    expect(tool.risk).toBe('read')
    expect(tool.parameters.required).toEqual(['path'])
    expect(Object.keys((tool.parameters.properties ?? {}) as Record<string, unknown>)).toEqual(['path', 'lang', 'engine'])
  })

  test('没启用：返回一句指路，不读图也不抛错', async () => {
    const tool = tools.createOcrTool({
      getConfig: () => config.readOcrConfig({}),
      registry: registryWith(fakeEngine('vision')),
      emitNotice: () => {},
    })
    const out = await tool.run({ path: join(home, 'not-exist.png') }, toolCtx(home))
    expect(String(out)).toContain('设置 → OCR 识图')
  })

  test('路径护栏：读禁文件（.env 这类）在动引擎之前就被拦下', async () => {
    expect(isEnvFamily('.env')).toBe(true)
    const envPath = tempFile('.env')
    const tool = tools.createOcrTool({
      getConfig: () => config.readOcrConfig({ enabled: true }),
      registry: registryWith(fakeEngine('vision')),
      emitNotice: () => {},
    })
    await expect(tool.run({ path: envPath }, toolCtx(home))).rejects.toThrow(/禁止读取/)
  })

  test('识别成功：正文过外部内容围栏，末尾一行写引擎/耗时/字数', async () => {
    const tool = tools.createOcrTool({
      getConfig: () => config.readOcrConfig({ enabled: true, defaultEngine: 'vision', fallbackOrder: '' }),
      registry: registryWith(fakeEngine('vision', { label: '视觉模型', text: '第一行\n第二行', ms: 1200 })),
      emitNotice: () => {},
    })
    const out = String(await tool.run({ path: tempFile('tool-ok.png') }, toolCtx(home)))
    expect(out).toContain('<external_content source="ocr_image">')
    expect(out).toContain('第一行\n第二行')
    expect(out).toMatch(/引擎：视觉模型 · 耗时 1\.2 秒 · \d+ 字/)
  })

  test('回落时元信息与通知都留痕；空结果给一句人话；超长截断', async () => {
    const notices: string[] = []
    const tool = tools.createOcrTool({
      getConfig: () => config.readOcrConfig({ enabled: true, defaultEngine: 'vision', fallbackOrder: 'windows' }),
      registry: registryWith(
        fakeEngine('vision', { available: false, reason: '模型不收图' }),
        fakeEngine('windows', { label: 'Windows 本地 OCR', text: 'x'.repeat(tools.OCR_MAX_CHARS + 5) }),
      ),
      emitNotice: (text) => notices.push(text),
    })
    const out = String(await tool.run({ path: tempFile('tool-long.png') }, toolCtx(home)))
    expect(notices[0]).toContain('模型不收图')
    expect(out).toContain('回落 1 次')
    expect(out).toContain('已截断')

    const empty = tools.createOcrTool({
      getConfig: () => config.readOcrConfig({ enabled: true, fallbackOrder: '' }),
      registry: registryWith(fakeEngine('vision', { text: '   ' })),
      emitNotice: () => {},
    })
    expect(String(await empty.run({ path: tempFile('tool-empty.png') }, toolCtx(home)))).toContain('没有识别到文字')
  })

  test('参数校验：没注册的 engine 与非法 lang 当场报错', async () => {
    const tool = tools.createOcrTool({
      getConfig: () => config.readOcrConfig({ enabled: true }),
      registry: registryWith(fakeEngine('vision')),
      emitNotice: () => {},
    })
    const path = tempFile('tool-args.png')
    await expect(tool.run({ path, engine: 'nope' }, toolCtx(home))).rejects.toThrow(/没有叫「nope」的 OCR 引擎/)
    await expect(tool.run({ path, lang: 'klingon' }, toolCtx(home))).rejects.toThrow(/lang 只能是/)
  })
})

// ── 设置分区 ────────────────────────────────────────────────────────────────

describe('设置分区', () => {
  /** 造一个只含假引擎的注册表。 */
  function registryWith(...list: OcrEngine[]): EngineRegistry {
    const registry = engines.createEngineRegistry()
    for (const engine of list) registry.register(engine)
    return registry
  }

  /** 造一个会写回内存的配置读取器（saveConfig 直接改这份对象）。 */
  function makeSection(overrides: Partial<OcrConfig> = {}): {
    section: ReturnType<typeof settings.createOcrSection>
    configNow: () => OcrConfig
    writes: Record<string, unknown>[]
  } {
    let current: OcrConfig = { ...config.DEFAULT_OCR_CONFIG, ...overrides }
    const writes: Record<string, unknown>[] = []
    const section = settings.createOcrSection({
      getConfig: () => current,
      registry: registryWith(
        fakeEngine('vision', { label: '视觉模型' }),
        fakeEngine('windows', { label: '本地' }),
        fakeEngine('cloud', { label: '云' }),
      ),
      saveConfig: (patch) => {
        writes.push(patch)
        current = { ...current, ...(patch as Partial<OcrConfig>) }
      },
    })
    return { section, configNow: () => current, writes }
  }

  const fieldKeys = (fields: SettingsField[]): (string | undefined)[] =>
    fields.map((field) => ('key' in field ? field.key : undefined))

  test('分区身份：id ocr、order 13、标题来自字典；控件顺序固定', () => {
    const { section } = makeSection()
    expect(section.id).toBe('ocr')
    expect(section.order).toBe(13)
    expect(section.title.length).toBeGreaterThan(0)
    const keys = fieldKeys(section.fields())
    expect(keys.slice(0, 5)).toEqual(['enabled', 'defaultEngine', 'fallbackOrder', 'lang', 'cloudServices'])
    const buttons = section.fields().filter((field) => field.type === 'button')
    expect(buttons.map((field) => (field.type === 'button' ? field.action : ''))).toEqual(['test'])
  })

  test('缺省值：总开关关、默认引擎 vision、回落 vision,windows、语言 auto；values 里没有密钥字段', async () => {
    const { section } = makeSection()
    const values = (await section.values()) as SettingsValues
    expect(values.enabled).toBe(false)
    expect(values.defaultEngine).toBe('vision')
    expect(values.fallbackOrder).toBe('vision,windows')
    expect(values.lang).toBe('auto')
    expect(values.cloudServices).toEqual([])
    expect(Object.keys(values).some((key) => key.startsWith('key:'))).toBe(false)
  })

  test('有云服务行时多出两把密钥输入 + 一行状态；status 只报已配置/未配置', async () => {
    process.env.OCR_ALIYUN_ACCESS_KEY_ID = 'AKID'
    delete process.env.OCR_ALIYUN_ACCESS_KEY_SECRET
    const { section } = makeSection({
      cloudServices: [{ name: 'aliyun', protocol: 'aliyun', baseUrl: '' }],
    })
    const keys = fieldKeys(section.fields())
    expect(keys).toContain('key:aliyun:id')
    expect(keys).toContain('key:aliyun:secret')
    expect(keys).toContain('fact:aliyun')
    const values = (await section.values()) as SettingsValues
    expect(values['fact:aliyun']).toContain('已配置')
    expect(values['fact:aliyun']).toContain('未配置')
    // 值里绝不出现密钥本身，也不出现密钥字段的 key。
    expect(JSON.stringify(values)).not.toContain('AKID')
    expect(Object.keys(values).some((key) => key.startsWith('key:'))).toBe(false)
  })

  test('保存密钥：写进临时 DSC_HOME 的 credentials.yaml，清空即删除；密钥字段仍不回显', async () => {
    const { section } = makeSection({
      cloudServices: [{ name: 'aliyun', protocol: 'aliyun', baseUrl: '' }],
    })
    const save = section.save!
    await save('key:aliyun:id', 'AKID-1')
    await save('key:aliyun:secret', 'SECRET-1')
    const values = (await section.values()) as SettingsValues
    expect(values['fact:aliyun']).toContain('已配置')
    expect(JSON.stringify(values)).not.toContain('AKID-1')
    expect(JSON.stringify(values)).not.toContain('SECRET-1')
    await save('key:aliyun:id', '')
    delete process.env.OCR_ALIYUN_ACCESS_KEY_ID
    const after = (await section.values()) as SettingsValues
    expect(after['fact:aliyun']).toContain('未配置')
  })

  test('保存普通配置：合法值归一后写回；非法值返回可展示的错误文案', async () => {
    const { section, writes, configNow } = makeSection()
    const save = section.save!

    await save('enabled', true)
    expect(configNow().enabled).toBe(true)
    await save('defaultEngine', 'windows')
    expect(configNow().defaultEngine).toBe('windows')
    await save('fallbackOrder', 'vision, windows ,cloud')
    expect((writes.at(-1) as { fallbackOrder: string }).fallbackOrder).toBe('vision,windows,cloud')
    await save('lang', 'eng')
    expect(configNow().lang).toBe('eng')

    expect(await save('defaultEngine', 'nope')).toMatch(/默认引擎/)
    expect(await save('fallbackOrder', 'vision,nope')).toMatch(/nope/)
    expect(await save('lang', 'klingon')).toMatch(/auto/)
    expect(await save('key:ghost:id', 'x')).toMatch(/未找到云服务「ghost」/)
    expect(await save('unknownKey', 'x')).toMatch(/未知的设置项/)
  })

  test('保存云服务表：空行允许、名称重复/非法字符/坏 BaseURL/未知协议都拒', async () => {
    const { section, configNow } = makeSection()
    const save = section.save!
    expect(
      await save('cloudServices', [
        { name: 'aliyun', protocol: 'aliyun', baseUrl: '' },
        { name: '', protocol: '', baseUrl: '' },
      ]),
    ).toBeUndefined()
    expect(configNow().cloudServices).toHaveLength(2)
    expect(await save('cloudServices', [{ name: 'bad name!', protocol: 'aliyun', baseUrl: '' }])).toMatch(/不合法/)
    expect(
      await save('cloudServices', [
        { name: 'a', protocol: 'aliyun', baseUrl: '' },
        { name: 'A', protocol: 'aliyun', baseUrl: '' },
      ]),
    ).toMatch(/重复/)
    expect(await save('cloudServices', [{ name: 'a', protocol: 'aliyun', baseUrl: 'ftp://x' }])).toMatch(/http/)
    expect(await save('cloudServices', [{ name: 'a', protocol: 'tencent', baseUrl: '' }])).toMatch(/aliyun/)
  })

  test('「测试」按钮：可用/不可用各一行；未知按钮名报错', async () => {
    const { section } = makeSection()
    const registry = registryWith(
      fakeEngine('vision', { label: '视觉模型', available: false, reason: '模型不收图' }),
      fakeEngine('windows', { label: '本地', available: true }),
    )
    const section2 = settings.createOcrSection({
      getConfig: () => config.readOcrConfig({ defaultEngine: 'vision', fallbackOrder: 'windows' }),
      registry,
      saveConfig: () => {},
    })
    const text = String(await section2.action?.('test'))
    expect(text).toContain('引擎可用性')
    expect(text).toContain('模型不收图')
    expect(text).toContain('本地：可用')
    expect(String(await section.action?.('nope'))).toMatch(/未知的操作/)
  })
})

// ── 插件装配与 disposer ─────────────────────────────────────────────────────

describe('插件装配', () => {
  test('inject 三个服务、注册工具与设置分区（inSettings）、provide ocr 服务；卸载全部收回', async () => {
    expect(ocrPlugin.inject).toEqual(['llm', 'settings', 'tools'])
    expect(ocrPlugin.name).toBe('ocr')

    const offs: string[] = []
    let capturedTool: { name: string } | undefined
    let capturedSection: { id: string } | undefined
    let capturedOptions: { inSettings?: boolean } | undefined
    let capturedService: { registerEngine: (engine: OcrEngine) => () => void; listEngines: () => unknown[] } | undefined
    const effectLabels: string[] = []
    const events: string[] = []
    const fakeCtx = {
      llm: {
        inputModalities: ['text'] as string[],
        route: () => {
          throw new Error('测试不该发真请求')
        },
        stream: async () => {
          throw new Error('测试不该发真请求')
        },
      },
      tools: {
        register: (tool: { name: string }) => {
          capturedTool = tool
          return () => {
            offs.push('tool')
          }
        },
      },
      settings: {
        registerSection: (spec: { id: string }, options: { inSettings?: boolean }) => {
          capturedSection = spec
          capturedOptions = options
          return () => {
            offs.push('section')
          }
        },
      },
      provide: (name: string, service: unknown) => {
        expect(name).toBe('ocr')
        capturedService = service as typeof capturedService
        return () => {
          offs.push('service')
        }
      },
      effect: (execute: () => unknown, label: string) => {
        effectLabels.push(label)
        execute()
      },
      emit: (event: string, text: string) => {
        expect(event).toBe('dsc/notice')
        events.push(text)
      },
    }
    const dispose = (ocrPlugin.apply as (ctx: unknown, passed?: unknown) => (() => void) | void)(fakeCtx, {})
    expect(typeof dispose).toBe('function')
    expect(capturedTool?.name).toBe('ocr_image')
    expect(capturedSection?.id).toBe('ocr')
    expect(capturedOptions?.inSettings).toBe(true)
    expect(effectLabels).toEqual(['ocr: provide', 'ocr: tools.register', 'ocr: settings.registerSection'])
    // 内置引擎三个 + 第三方注册一个
    expect(capturedService?.listEngines()).toHaveLength(3)
    capturedService?.registerEngine(fakeEngine('custom'))
    expect(capturedService?.listEngines()).toHaveLength(4)
    ;(dispose as () => void)()
    expect(offs).toEqual(['section', 'tool', 'service'])
    expect(capturedService?.listEngines()).toEqual([])
    expect(events).toEqual([])
  })
})
