/**
 * media-view 包级测试（Vitest unit project）：纯逻辑 + 假 fetch，不联网。
 *
 * 覆盖：
 *   - 工具 schema（名字 / risk read / sources 1–12）；
 *   - 本地 PNG、MP4、WebM（EBML 头）成功：卡片字段逐字齐全、url 只认 `/api/attachments/<sha>`、
 *     kind 与 mime 正确、`presentation` 里没有 base64；
 *   - http(s) 直链成功（假 fetch，带 ctx.signal，Content-Type 说谎也按魔数判）；
 *   - 报错文案：混排、txt、空数组、非数组、超 12 个、路径不存在、下载非 2xx；
 *   - 插件装配（注册 `display_media`，effect 与 disposer 都回收）；
 *   - 清单 / patch / 英文译本的硬要求（默认开、order 3787、英文 description ≤80 字符）。
 *
 * 环境隔离：`DSC_HOME` 指到 mkdtemp 的临时目录，附件仓库（`setAttachmentStoreForTest`）
 * 也换到临时目录；真实 `~/.dsc` 一个字节都不碰。
 *
 * @module @pneuma/media-view/tests
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, test, vi } from 'vitest'
import type { ToolContext, ToolEntry, ToolOutput } from '@pneuma/runtime/core/tools.js'

const home = mkdtempSync(join(tmpdir(), 'dsc-media-view-spec-'))
process.env.DSC_HOME = home
/** 工具的工作目录：相对路径都按它解析。 */
const work = join(home, 'work')
mkdirSync(work, { recursive: true })

const { AttachmentStore, MAX_MEDIA_BYTES, setAttachmentStoreForTest } =
  await import('@pneuma/runtime/core/attachments.js')
// 附件仓库换成临时目录：默认仓库会写到 DSC_HOME，这里显式建一份，测试之间互不干扰。
setAttachmentStoreForTest(new AttachmentStore({ root: join(home, 'attachments') }))

const { createDisplayMediaTool } = await import('../tools.js')
const { downloadToFile, mimeLabel, nameOfUrl, SUPPORTED_FORMATS } = await import('../media.js')
const { mediaViewPlugin } = await import('../index.js')

afterAll(() => {
  setAttachmentStoreForTest(null)
  delete process.env.DSC_HOME
  rmSync(home, { recursive: true, force: true })
})

// ── 测试夹具 ─────────────────────────────────────────────────────────────────

/** 一段能被 `sniffMedia` 认成 PNG 的字节（只有文件头 + 填充，够走完魔数校验）。 */
function tinyPng(fill = 0x42): Buffer {
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, fill)])
}

/** 一段能被认成 MP4 的字节（偏移 4 是 ftyp，偏移 8 是品牌 mp42）。 */
function tinyMp4(): Buffer {
  return Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
}

/** 一段能被认成 WebM 的字节：EBML 头 `1a 45 df a3`（Matroska / WebM 共用）。 */
function tinyWebm(): Buffer {
  return Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.alloc(32, 0)])
}

/** 一段能被认成 BMP 的字节（`BM` + 偏移 14 的 DIB 头长度 40；后面的字段 display_media 不解码）。 */
function tinyBmp(): Buffer {
  return Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.alloc(12), Buffer.from([40, 0, 0, 0]), Buffer.alloc(46)])
}

/** 一段能被文本嗅探认成 SVG 的字节。 */
function tinySvg(): Buffer {
  return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', 'utf8')
}

/** 往临时工作目录写一个文件，返回绝对路径。 */
function writeFixture(name: string, bytes: Buffer): string {
  const path = join(work, name)
  writeFileSync(path, bytes)
  return path
}

/** 把若干字节包成 fetch 响应体那样的流（一段一段到达，模拟边下边写）。 */
function streamOf(chunks: readonly Buffer[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk))
      controller.close()
    },
  })
}

/** 当前 tmpdir 下下载层建的一次性目录（断言失败路径清了临时文件用）。 */
function downloadDirs(): Set<string> {
  return new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('dsc-media-view-')))
}

/** 删掉 downloadToFile 返回的临时目录（正常路径由 tools.ts 的 finally 收尾，这里单测自己收）。 */
async function removeDownload(path: string): Promise<void> {
  await rm(dirname(path), { recursive: true, force: true })
}

/** 工具上下文（ToolContext 的最小可用形状）。 */
function toolCtxOf(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: work,
    signal: new AbortController().signal,
    sessionId: 'spec-session',
    sessionPath: join(home, 'sessions', 'spec.jsonl'),
    ...overrides,
  }
}

/** 建工具并跑一次。 */
async function runTool(args: Record<string, unknown>, ctx: ToolContext = toolCtxOf()): Promise<ToolOutput> {
  const tool = createDisplayMediaTool()
  return (await tool.run(args, ctx)) as ToolOutput
}

/** 把 `presentation` 收成测试好断言的形状（宿主侧字段是 `unknown`）。 */
function cardOfOutput(output: ToolOutput): {
  call: Record<string, unknown>
  result: Record<string, unknown>
  items: Record<string, unknown>[]
} {
  const presentation = output.presentation as { call: Record<string, unknown>; result: Record<string, unknown> } | undefined
  expect(presentation).toBeDefined()
  const result = presentation?.result as Record<string, unknown>
  return {
    call: presentation?.call as Record<string, unknown>,
    result,
    items: result['items'] as Record<string, unknown>[],
  }
}

/** 一次调用里唯一那件附件的字段。 */
function onlyItem(output: ToolOutput): Record<string, unknown> {
  const card = cardOfOutput(output)
  expect(card.items).toHaveLength(1)
  return card.items[0] as Record<string, unknown>
}

// ── schema ──────────────────────────────────────────────────────────────────

describe('工具 schema', () => {
  test('名字 / risk / sources 的 1–12 约束', () => {
    const tool = createDisplayMediaTool()
    expect(tool.name).toBe('display_media')
    expect(tool.risk).toBe('read')
    expect(tool.parameters['required']).toEqual(['sources'])
    const properties = tool.parameters['properties'] as Record<string, Record<string, unknown>>
    expect(properties['sources']).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 12,
      items: { type: 'string' },
    })
    expect(String(tool.description)).toContain('模型看不到视频内容')
    expect(String(tool.description)).toContain('用 view_video 抽帧')
    expect(String(tool.description)).toContain('一次最多 12 个')
  })
})

// ── 本地文件 ────────────────────────────────────────────────────────────────

describe('本地文件', () => {
  test('一张 PNG：卡片字段齐全、url 同源、kind=image，presentation 里没有 base64', async () => {
    const bytes = tinyPng()
    const path = writeFixture('a.png', bytes)
    const output = await runTool({ sources: [path] })

    expect(output.text).toBe(`已在会话里显示 1 张图（PNG，共 ${String(bytes.length)} B）：a.png`)
    const card = cardOfOutput(output)
    expect(Object.keys(card.call).sort()).toEqual(['card', 'kind'])
    expect(card.call).toEqual({ card: 'media', kind: 'image' })
    expect(Object.keys(card.result).sort()).toEqual(['card', 'items', 'kind'])
    expect(card.result['card']).toBe('media')
    expect(card.result['kind']).toBe('image')

    const item = onlyItem(output)
    expect(Object.keys(item).sort()).toEqual(['bytes', 'mime', 'name', 'sha', 'url'])
    expect(item['sha']).toMatch(/^[0-9a-f]{64}$/)
    expect(item['url']).toMatch(/^\/api\/attachments\/[0-9a-f]{64}\?name=/)
    expect(item['mime']).toBe('image/png')
    expect(item['bytes']).toBe(bytes.length)
    expect(item['name']).toBe('a.png')
    const serialized = JSON.stringify(output.presentation)
    expect(serialized).not.toContain('base64')
    expect(serialized).not.toContain('"path"')
  })

  test('一段 MP4：kind=video、mime 按魔数判', async () => {
    const bytes = tinyMp4()
    const path = writeFixture('clip.mp4', bytes)
    const output = await runTool({ sources: [path] })
    expect(output.text).toContain('已在会话里显示 1 段视频（MP4')
    const card = cardOfOutput(output)
    expect(card.call).toEqual({ card: 'media', kind: 'video' })
    const item = onlyItem(output)
    expect(item['mime']).toBe('video/mp4')
    expect(item['name']).toBe('clip.mp4')
  })

  test('WebM 的 EBML 头也认：mime=video/webm', async () => {
    const path = writeFixture('clip.webm', tinyWebm())
    const item = onlyItem(await runTool({ sources: [path] }))
    expect(item['mime']).toBe('video/webm')
  })

  test('扩展名说谎也按文件头判：.png 里是 mp4 就当视频处理', async () => {
    const path = writeFixture('fake.png', tinyMp4())
    const item = onlyItem(await runTool({ sources: [path] }))
    expect(item['mime']).toBe('video/mp4')
  })

  test('相对路径按 ctx.cwd 解析', async () => {
    writeFixture('rel.png', tinyPng())
    const item = onlyItem(await runTool({ sources: ['rel.png'] }))
    expect(item['name']).toBe('rel.png')
  })

  test('BMP 也认：kind=image、mime 按魔数判、卡片照常给', async () => {
    const bytes = tinyBmp()
    const path = writeFixture('old.bmp', bytes)
    const output = await runTool({ sources: [path] })
    expect(output.text).toContain('1 张图（BMP')
    const card = cardOfOutput(output)
    expect(card.call).toEqual({ card: 'media', kind: 'image' })
    const item = onlyItem(output)
    expect(item['mime']).toBe('image/bmp')
    expect(item['bytes']).toBe(bytes.length)
  })

  test('SVG 走文本嗅探：kind=image、mime=image/svg+xml', async () => {
    const path = writeFixture('icon.svg', tinySvg())
    const item = onlyItem(await runTool({ sources: [path] }))
    expect(item['mime']).toBe('image/svg+xml')
    expect(item['name']).toBe('icon.svg')
  })

  test('支持范围与短标签补上 BMP / SVG / ICO / AVIF', () => {
    expect(SUPPORTED_FORMATS).toContain('BMP')
    expect(SUPPORTED_FORMATS).toContain('SVG')
    expect(SUPPORTED_FORMATS).toContain('ICO')
    expect(SUPPORTED_FORMATS).toContain('AVIF')
    expect(mimeLabel('image/bmp')).toBe('BMP')
    expect(mimeLabel('image/svg+xml')).toBe('SVG')
    expect(mimeLabel('image/x-icon')).toBe('ICO')
    expect(mimeLabel('image/avif')).toBe('AVIF')
  })
})

// ── http(s) 直链 ────────────────────────────────────────────────────────────

describe('http(s) 直链', () => {
  test('假 fetch 下载成功的 PNG：带上 ctx.signal，Content-Type 说谎也不影响', async () => {
    const bytes = tinyPng(0x24)
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      (async (input: unknown, init?: RequestInit) => {
        calls.push({ url: String(input), init })
        // 故意给一个错的 Content-Type：类型必须由魔数决定，而不是响应头。
        return new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }) as typeof fetch,
    )
    try {
      const ctx = toolCtxOf()
      const output = await runTool({ sources: ['https://cdn.example.com/shots/cat.png'] }, ctx)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe('https://cdn.example.com/shots/cat.png')
      expect(calls[0]?.init?.signal).toBe(ctx.signal)
      const item = onlyItem(output)
      expect(item['mime']).toBe('image/png')
      // URL 里的文件名只用于展示。
      expect(item['name']).toBe('cat.png')
      expect(output.text).toContain('已在会话里显示 1 张图')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('下载非 2xx：错误里带状态码与 body 前 500 字', async () => {
    vi.stubGlobal(
      'fetch',
      (async () => new Response('storage exploded: ' + 'x'.repeat(600), { status: 503 })) as typeof fetch,
    )
    try {
      await expect(runTool({ sources: ['https://cdn.example.com/x.png'] })).rejects.toThrow(/HTTP 503.*storage exploded/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('下载回来的字节不是图片：同样报不支持范围', async () => {
    vi.stubGlobal(
      'fetch',
      (async () => new Response('just text', { status: 200, headers: { 'content-type': 'image/png' } })) as typeof fetch,
    )
    try {
      await expect(runTool({ sources: ['https://cdn.example.com/x.png'] })).rejects.toThrow(/不是能显示的图片或视频/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// ── 下载落盘（downloadToFile）───────────────────────────────────────────────

describe('downloadToFile', () => {
  test('流式 body 落盘：内容与字节数对，名字取 URL 里那段', async () => {
    const chunks = [tinyPng(0x11), Buffer.alloc(4096, 0x22)]
    const fetchImpl = (async () => new Response(streamOf(chunks), { status: 200 })) as unknown as typeof fetch
    const downloaded = await downloadToFile('https://cdn.example.com/shots/a.png', {
      signal: new AbortController().signal,
      fetchImpl,
    })
    try {
      expect(downloaded.bytes).toBe(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
      expect(readFileSync(downloaded.path)).toEqual(Buffer.concat(chunks))
      expect(downloaded.name).toBe('a.png')
    } finally {
      await removeDownload(downloaded.path)
    }
  })

  test('非 2xx：文案带状态码与 body 前 500 字', async () => {
    const fetchImpl = (async () =>
      new Response('storage exploded: ' + 'x'.repeat(600), { status: 503 })) as unknown as typeof fetch
    await expect(
      downloadToFile('https://cdn.example.com/x.png', { signal: new AbortController().signal, fetchImpl }),
    ).rejects.toThrow(/HTTP 503.*storage exploded/)
  })

  test('content-length 超上限：还没下就先报错，不建临时文件', async () => {
    const before = downloadDirs()
    const fetchImpl = (async () =>
      new Response(null, {
        status: 200,
        headers: { 'content-length': String(MAX_MEDIA_BYTES + 1) },
      })) as unknown as typeof fetch
    await expect(
      downloadToFile('https://cdn.example.com/huge.mp4', { signal: new AbortController().signal, fetchImpl }),
    ).rejects.toThrow(/超过 .* 上限/)
    expect([...downloadDirs()].filter((name) => !before.has(name))).toEqual([])
  })

  test('响应体边写边数超上限：中止并清掉临时文件', async () => {
    const before = downloadDirs()
    // 两段各约 100MiB：第二段让累计字节越过 200MiB，在写入第二段前中止（盘上只落 100MiB）。
    let pulled = 0
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1
            if (pulled > 2) {
              controller.close()
              return
            }
            controller.enqueue(new Uint8Array(MAX_MEDIA_BYTES / 2 + (pulled === 2 ? 1 : 0)))
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch
    await expect(
      downloadToFile('https://cdn.example.com/big.mp4', { signal: new AbortController().signal, fetchImpl }),
    ).rejects.toThrow(/超过 .* 上限/)
    expect([...downloadDirs()].filter((name) => !before.has(name))).toEqual([])
  })

  test('signal 中断：清理临时文件，抛「已按你的停止取消显示媒体。」', async () => {
    const before = downloadDirs()
    const controller = new AbortController()
    // 只给一段就不关：模拟服务端还在慢慢传，让 signal 有机会打断。
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(inner) {
            inner.enqueue(new Uint8Array(1024))
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch
    const pending = downloadToFile('https://cdn.example.com/slow.mp4', { signal: controller.signal, fetchImpl })
    setTimeout(() => {
      controller.abort()
    }, 30)
    await expect(pending).rejects.toThrow('已按你的停止取消显示媒体。')
    expect([...downloadDirs()].filter((name) => !before.has(name))).toEqual([])
  })

  test('空 body / 空流：都抛「拿到的是空文件」', async () => {
    const nullBody = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch
    await expect(
      downloadToFile('https://cdn.example.com/x.png', { signal: new AbortController().signal, fetchImpl: nullBody }),
    ).rejects.toThrow(/拿到的是空文件/)
    const before = downloadDirs()
    const emptyStream = (async () => new Response(streamOf([]), { status: 200 })) as unknown as typeof fetch
    await expect(
      downloadToFile('https://cdn.example.com/x.png', { signal: new AbortController().signal, fetchImpl: emptyStream }),
    ).rejects.toThrow(/拿到的是空文件/)
    expect([...downloadDirs()].filter((name) => !before.has(name))).toEqual([])
  })
})

// ── 报错文案 ────────────────────────────────────────────────────────────────

describe('报错', () => {
  test('同一批混排图片和视频：要求分两次', async () => {
    const png = writeFixture('mix.png', tinyPng())
    const mp4 = writeFixture('mix.mp4', tinyMp4())
    await expect(runTool({ sources: [png, mp4] })).rejects.toThrow(/同一批只显示一种：图片和视频分两次显示/)
  })

  test('txt 这类「文件」类别：说清支持范围', async () => {
    const path = writeFixture('notes.txt', Buffer.from('hello media view', 'utf8'))
    await expect(runTool({ sources: [path] })).rejects.toThrow(/不是能显示的图片或视频/)
    await expect(runTool({ sources: [path] })).rejects.toThrow(/PNG \/ JPEG \/ WebP \/ GIF/)
  })

  test('空数组 / 非数组 / 超 12 个：各给一句可照着改的错', async () => {
    await expect(runTool({ sources: [] })).rejects.toThrow(/sources 不能为空/)
    await expect(runTool({})).rejects.toThrow(/sources 必须是数组/)
    const png = writeFixture('many.png', tinyPng())
    await expect(runTool({ sources: Array.from({ length: 13 }, () => png) })).rejects.toThrow(/一次最多显示 12 个/)
  })

  test('路径不存在：报「读不了」并带路径', async () => {
    const missing = join(work, 'no-such-file.png')
    await expect(runTool({ sources: [missing] })).rejects.toThrow(/读不了 .*no-such-file\.png/)
  })

  test('空字符串项：报第几项坏了', async () => {
    await expect(runTool({ sources: ['  '] })).rejects.toThrow(/sources\[0\] 必须是非空/)
  })
})

// ── 插件装配 ────────────────────────────────────────────────────────────────

describe('插件装配（index.ts）', () => {
  test('apply 注册 display_media / view_video 与设置分区；effect 与 disposer 都回收（2026-11-23 加 view_video 时同步）', () => {
    const registered: ToolEntry[] = []
    const sections: string[] = []
    /** 收下分区声明本体：parent / order 这些「摆在哪」的位要一起钉（2026-12-04 并进通用）。 */
    const specs: Array<{ id: string; order?: number; parent?: string }> = []
    const effects: (() => void)[] = []
    let offCalls = 0
    const tracker = (): (() => void) => () => {
      offCalls += 1
    }
    const ctx = {
      tools: {
        register: (tool: ToolEntry) => {
          registered.push(tool)
          return tracker()
        },
      },
      settings: {
        registerSection: (section: { id: string; order?: number; parent?: string }) => {
          sections.push(section.id)
          specs.push(section)
          return tracker()
        },
      },
      effect: (run: () => unknown) => {
        const off = run()
        if (typeof off === 'function') effects.push(off as () => void)
        return () => undefined
      },
    }
    const dispose = mediaViewPlugin.apply?.(ctx as never, {} as never) as (() => void) | undefined
    expect(registered.map((tool) => tool.name)).toEqual(['display_media', 'view_video'])
    expect(sections).toEqual(['media-view'])
    // 不单占左栏一格：分区声明了 parent=general，order 14 不变（并进「通用」页末尾）。
    expect(specs[0]).toMatchObject({ id: 'media-view', order: 14, parent: 'general' })
    expect(effects).toHaveLength(3)
    dispose?.()
    expect(offCalls).toBe(3)
    for (const off of effects) off()
    expect(offCalls).toBe(6)
  })
})

// ── 清单与译本 ──────────────────────────────────────────────────────────────

describe('清单与译本', () => {
  test('package.json：默认开、order 3787、settingsSection=media-view、exports 键集与 media-gen 一致', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      name: string
      version: string
      pneuma: Record<string, unknown>
      exports: Record<string, unknown>
    }
    expect(manifest.name).toBe('@pneuma/media-view')
    // 版本跟产品号走：发版时 sync-versions 会把包版本推到根版本，这里直接读根对账，
    // 不写死字面量（0.9.4 发版时这条钉着 0.9.3 让全量 test 红过一次）。
    const rootVersion = (
      JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as { version: string }
    ).version
    expect(manifest.version).toBe(rootVersion)
    expect(manifest.pneuma).toMatchObject({
      order: 3787,
      resolution: 'overridable',
      title: '媒体显示',
      toggleable: true,
    })
    expect(manifest.pneuma['settingsSection']).toBe('media-view')
    expect(Object.keys(manifest.exports).sort()).toEqual(['.', './cordis.patch.yml', './locale/*.json', './package.json'])
  })

  test('cordis.patch.yml：一行 media-view，且没有 disabled（默认开）', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(patch).toContain('- id: media-view')
    expect(patch).toContain("name: '@pneuma/media-view'")
    expect(patch).not.toContain('disabled: true')
  })

  test('英文清单译本：title / description 非空、description ≤80 字符、没有汉字', () => {
    const en = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')) as Record<string, string>
    expect(en['title']?.trim()).not.toBe('')
    expect(en['description']?.trim()).not.toBe('')
    expect(en['description']?.length).toBeLessThanOrEqual(80)
    expect(/[\u4e00-\u9fff]/.test(JSON.stringify(en))).toBe(false)
  })

  test('URL 文件名解码：普通名与转义名都还原', () => {
    expect(nameOfUrl('https://cdn.example.com/a/b.png')).toBe('b.png')
    expect(nameOfUrl('https://cdn.example.com/%E7%8C%AB.png')).toBe('猫.png')
    expect(nameOfUrl('https://cdn.example.com/')).toBe('')
  })
})
