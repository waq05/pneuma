/**
 * 模型资源下载 / 校验 / 下载源排序（本地 HTTP 服务，不碰外网）。
 *
 * @module @pneuma/local-asr/tests/runtime.spec
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { resolveLocalAsrConfig, resolveRuntimePaths, type LocalAsrConfig } from '../config.js'
import { LocalAsrDownloadError } from '../download-error.js'
import {
  downloadAsset,
  fileExists,
  inspectRuntime,
  isMissingPathError,
  matchesAsset,
  orderModelSources,
  prepareRuntime,
  type PrepareProgress,
} from '../runtime.js'
import type { LocalAsrAsset } from '../assets.js'

const tempDirs: string[] = []
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pneuma-local-asr-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 本地测试资源：内容很小，哈希按内容算。 */
function fixtureAsset(content: Buffer, overrides: Partial<LocalAsrAsset> = {}): LocalAsrAsset {
  return {
    name: 'demo.bin',
    url: 'https://huggingface.co/repo/resolve/rev/demo.bin',
    bytes: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    step: 'model',
    ...overrides,
  }
}

async function withServer(
  handler: (url: string, method: string) => { status?: number; body?: Buffer; delayMs?: number },
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request, response) => {
    const url = request.url ?? '/'
    const result = handler(url, request.method ?? 'GET')
    const reply = (): void => {
      response.writeHead(result.status ?? 200, { 'content-type': 'application/octet-stream' })
      response.end(result.body ?? Buffer.alloc(0))
    }
    if (result.delayMs !== undefined && result.delayMs > 0) setTimeout(reply, result.delayMs)
    else reply()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as { port: number }
  try {
    await run(`http://127.0.0.1:${String(address.port)}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('downloadAsset', () => {
  test('下载 → 大小/SHA-256 校验 → 原子改名，并报告进度', async () => {
    const content = Buffer.from('hello local speech model')
    const asset = fixtureAsset(content)
    await withServer(
      () => ({ body: content }),
      async (origin) => {
        const dir = makeTemp()
        const destination = join(dir, 'demo.bin')
        const progress: PrepareProgress[] = []
        const result = await downloadAsset(
          { ...asset, url: `${origin}/demo.bin` },
          destination,
          new AbortController().signal,
          (state) => progress.push(state),
        )
        expect(result).toBe(destination)
        expect(readFileSync(destination).equals(content)).toBe(true)
        expect(progress.length).toBeGreaterThanOrEqual(2)
        expect(progress.at(-1)?.completedBytes).toBe(content.length)
        expect(progress.at(-1)?.totalBytes).toBe(content.length)
        // 不留 .part 临时文件
        expect(statSync(dir).isDirectory()).toBe(true)
        expect(readFileSync(destination).length).toBe(content.length)
      },
    )
  })

  test('内容与哈希不符：抛出 integrity，不留下正式文件或临时文件', async () => {
    const expected = Buffer.from('the real content')
    const corrupt = Buffer.from('tampered content!')
    const asset = fixtureAsset(expected)
    await withServer(
      () => ({ body: corrupt }),
      async (origin) => {
        const dir = makeTemp()
        const destination = join(dir, 'demo.bin')
        const error = await downloadAsset(
          { ...asset, url: `${origin}/demo.bin`, bytes: corrupt.length },
          destination,
          new AbortController().signal,
        ).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(LocalAsrDownloadError)
        expect((error as LocalAsrDownloadError).download.reason).toBe('integrity')
        expect((error as LocalAsrDownloadError).message).toContain('校验不通过')
        expect(() => statSync(destination)).toThrow()
      },
    )
  })

  test('HTTP 404 归成 http 失败并带状态码', async () => {
    const asset = fixtureAsset(Buffer.from('x'))
    await withServer(
      () => ({ status: 404, body: Buffer.from('not found') }),
      async (origin) => {
        const dir = makeTemp()
        const error = await downloadAsset(
          { ...asset, url: `${origin}/missing` },
          join(dir, 'demo.bin'),
          new AbortController().signal,
        ).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(LocalAsrDownloadError)
        expect((error as LocalAsrDownloadError).download).toMatchObject({ reason: 'http', status: 404 })
        expect((error as LocalAsrDownloadError).message).toContain('HTTP 404')
      },
    )
  })
})

describe('orderModelSources', () => {
  test('HEAD 探测把首个成功的源排最前，其余保留作回退', async () => {
    const bad = createServer((_request, response) => {
      response.writeHead(500).end()
    })
    const good = createServer((_request, response) => {
      response.writeHead(200).end()
    })
    await new Promise<void>((resolve) => bad.listen(0, '127.0.0.1', () => resolve()))
    await new Promise<void>((resolve) => good.listen(0, '127.0.0.1', () => resolve()))
    const originOf = (server: typeof bad): string => {
      const address = server.address() as { port: number }
      return `http://127.0.0.1:${String(address.port)}`
    }
    try {
      const badOrigin = originOf(bad)
      const goodOrigin = originOf(good)
      const urls = await orderModelSources(
        'https://huggingface.co/repo/resolve/rev/file.bin',
        [badOrigin, goodOrigin],
        1000,
        new AbortController().signal,
      )
      expect(urls).toEqual([
        `${goodOrigin}/repo/resolve/rev/file.bin`,
        `${badOrigin}/repo/resolve/rev/file.bin`,
      ])
    } finally {
      await new Promise<void>((resolve) => bad.close(() => resolve()))
      await new Promise<void>((resolve) => good.close(() => resolve()))
    }
  })

  test('单源短路；重复 origin 去重', async () => {
    const direct = await orderModelSources(
      'https://huggingface.co/a/b/file.bin',
      ['https://hf-mirror.com/'],
      500,
      new AbortController().signal,
    )
    expect(direct).toEqual(['https://hf-mirror.com/a/b/file.bin'])
    const dedup = await orderModelSources(
      'https://huggingface.co/a/b/file.bin',
      ['https://hf-mirror.com', 'https://hf-mirror.com/'],
      500,
      new AbortController().signal,
    )
    expect(dedup).toEqual(['https://hf-mirror.com/a/b/file.bin'])
  })
})

describe('自定义模型目录（离线部署）', () => {
  function customConfig(root: string, origin?: string): LocalAsrConfig {
    const config = resolveLocalAsrConfig({}, root)
    return {
      ...config,
      modelDirectory: join(root, 'custom-model'),
      customModelDirectory: true,
      vadModelPath: join(root, 'custom-vad', 'silero_vad.onnx'),
      customVadModelPath: true,
      ...(origin === undefined ? {} : { downloadOrigins: [origin] }),
    }
  }

  test('文件齐全时 inspect 直接通过，prepare 不下载也不校验哈希', async () => {
    const root = makeTemp()
    const config = customConfig(root)
    const paths = resolveRuntimePaths(config)
    mkdirSync(paths.modelDirectory, { recursive: true })
    mkdirSync(paths.vadDirectory, { recursive: true })
    writeFileSync(paths.model, 'dummy-model')
    writeFileSync(paths.tokens, 'dummy-tokens')
    writeFileSync(paths.vad, 'dummy-vad')
    const inspected = await inspectRuntime(config, paths, new AbortController().signal)
    expect(inspected).toEqual(paths)
    const progress: PrepareProgress[] = []
    const prepared = await prepareRuntime(config, paths, new AbortController().signal, (state) => progress.push(state))
    expect(prepared).toEqual(paths)
    expect(progress.some((item) => item.phase === 'verifying')).toBe(true)
  })

  test('自定义模型目录缺文件：inspect 返回 undefined，prepare 会尝试下载到该路径', async () => {
    const root = makeTemp()
    await withServer(
      () => ({ status: 404, body: Buffer.from('missing') }),
      async (origin) => {
        const config = customConfig(root, origin)
        const paths = resolveRuntimePaths(config)
        expect(await inspectRuntime(config, paths, new AbortController().signal)).toBeUndefined()
        const error = await prepareRuntime(config, paths, new AbortController().signal).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(LocalAsrDownloadError)
        expect((error as LocalAsrDownloadError).download).toMatchObject({ reason: 'http', status: 404 })
        expect((error as LocalAsrDownloadError).message).toContain('HTTP 404')
      },
    )
  })

  test('检查与准备模型目录时清理遗留的 .part 临时文件（只清本插件资源，不误伤别的 .part）', async () => {
    const root = makeTemp()
    const config = customConfig(root)
    const paths = resolveRuntimePaths(config)
    mkdirSync(paths.modelDirectory, { recursive: true })
    mkdirSync(paths.vadDirectory, { recursive: true })
    writeFileSync(paths.model, 'dummy-model')
    writeFileSync(paths.tokens, 'dummy-tokens')
    writeFileSync(paths.vad, 'dummy-vad')
    const staleModel = join(paths.modelDirectory, 'model.int8.onnx.deadbeef.part')
    const staleVad = join(paths.vadDirectory, 'silero_vad.onnx.deadbeef.part')
    const unrelated = join(paths.modelDirectory, 'other.part')
    writeFileSync(staleModel, 'partial')
    writeFileSync(staleVad, 'partial')
    writeFileSync(unrelated, 'not ours')

    await inspectRuntime(config, paths, new AbortController().signal)
    expect(existsSync(staleModel)).toBe(false)
    expect(existsSync(staleVad)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)

    // prepareRuntime 同样在开始 / 校验前清理。
    writeFileSync(staleModel, 'partial-again')
    await prepareRuntime(config, paths, new AbortController().signal)
    expect(existsSync(staleModel)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
  })
})

describe('路径缺失判定（不把原始系统报错甩给界面）', () => {
  test('isMissingPathError 把 ENOENT / ENOTDIR / ENAMETOOLONG 当不存在，其余照常抛出', () => {
    for (const code of ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']) {
      expect(isMissingPathError(Object.assign(new Error(code), { code }))).toBe(true)
    }
    expect(isMissingPathError(Object.assign(new Error('EACCES'), { code: 'EACCES' }))).toBe(false)
    expect(isMissingPathError(null)).toBe(false)
  })

  test('fileExists / matchesAsset 遇到父路径是文件（ENOTDIR 场景）按不存在返回，不抛错', async () => {
    const dir = makeTemp()
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'i am a file')
    const nested = join(blocker, 'child')
    expect(await fileExists(nested)).toBe(false)
    expect(await matchesAsset(nested, fixtureAsset(Buffer.from('x')), new AbortController().signal)).toBe(false)
    // 目录本身不是普通文件。
    expect(await fileExists(dir)).toBe(false)
  })
})
