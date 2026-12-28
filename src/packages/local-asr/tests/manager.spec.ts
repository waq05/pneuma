/**
 * 管理器生命周期：磁盘检查 → 转写 → 空闲回收 → 子进程失败 / 卸载收尾。
 *
 * 用一个临时目录里的假 worker（Node 环回 HTTP，和真 worker 协议一致）验证宿主这一侧的
 * 调度、认证、超时与回收；真原生模型的冒烟单独跑。
 *
 * @module @pneuma/local-asr/tests/manager.spec
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { buildWavHeader } from '@pneuma/runtime/core/voice.js'
import { resolveLocalAsrConfig, resolveRuntimePaths } from '../config.js'
import { LocalAsrManager } from '../manager.js'

const tempDirs: string[] = []
function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pneuma-local-asr-manager-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  // disposeSync 只发信号不等待退出：子进程的 cwd 是 model 目录，Windows 上要等事件循环
  // 收到 child 'exit' / 句柄回收之后这个目录才可删。同步阻塞重试（rmSync maxRetries）会
  // 卡住事件循环，CI 上 EBUSY 一直不消失；先让一拍，再用异步重试兜慢盘。
  await new Promise((resolve) => setTimeout(resolve, 50))
  for (const dir of tempDirs.splice(0)) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true })
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt >= 100 || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY')) throw error
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
  }
  delete process.env['FAKE_ASR_TEXT']
  delete process.env['FAKE_ASR_FAIL']
  delete process.env['FAKE_ASR_PID_FILE']
})

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  if (!predicate()) throw new Error('等待条件超时')
}

/** 写一个与协议一致的假 worker：读 argv[2] 配置与 token 环境变量，监听随机端口。 */
function writeFakeWorker(dir: string, name = 'worker.mjs'): string {
  const file = join(dir, name)
  writeFileSync(
    file,
    `import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
const config = JSON.parse(process.argv[2] ?? '{}')
const token = process.env.PNEUMA_LOCAL_ASR_TOKEN
if (!token) { process.stderr.write('missing token\\n'); process.exit(1) }
if (process.env.FAKE_ASR_PID_FILE) writeFileSync(process.env.FAKE_ASR_PID_FILE, String(process.pid))
const expected = Buffer.from('Bearer ' + token)
const server = createServer((req, res) => {
  const auth = Buffer.from(req.headers.authorization ?? '')
  if (auth.length !== expected.length || !auth.equals(expected)) {
    req.resume(); res.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' })); return
  }
  if (req.method !== 'POST' || !(req.url ?? '').startsWith('/transcribe')) {
    req.resume(); res.writeHead(404).end(JSON.stringify({ error: 'Unknown endpoint' })); return
  }
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    if (process.env.FAKE_ASR_FAIL === '1') {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'fake failure' }))
      return
    }
    const text = process.env.FAKE_ASR_TEXT ?? 'local hello'
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      text: text + ':' + String(body.length) + ':' + String(config.model === undefined ? 'no-model' : 'ok'),
      audioSeconds: 1,
      inferenceSeconds: 0.01,
    }))
  })
})
server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  process.stdout.write(JSON.stringify({ port: address.port }) + '\\n')
})
`,
    'utf8',
  )
  return file
}

/** 快速准备一套自定义模型文件（内容不重要，自定义路径跳过哈希）。 */
function prepareFixture(options: { custom?: boolean; idleTimeoutMs?: number; workerScript?: string } = {}): {
  root: string
  manager: LocalAsrManager
  paths: ReturnType<typeof resolveRuntimePaths>
} {
  const root = makeTemp()
  const custom = options.custom !== false
  const config = {
    ...resolveLocalAsrConfig({}, root),
    ...(custom
      ? {
          modelDirectory: join(root, 'model'),
          customModelDirectory: true,
          vadModelPath: join(root, 'vad', 'silero_vad.onnx'),
          customVadModelPath: true,
        }
      : {}),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
  }
  const paths = resolveRuntimePaths(config)
  mkdirSync(paths.modelDirectory, { recursive: true })
  mkdirSync(paths.vadDirectory, { recursive: true })
  writeFileSync(paths.model, 'dummy-model')
  writeFileSync(paths.tokens, 'dummy-tokens')
  writeFileSync(paths.vad, 'dummy-vad')
  const workerScript = options.workerScript ?? writeFakeWorker(root)
  const manager = new LocalAsrManager({
    logger: { info: () => undefined, warn: () => undefined },
    config,
    paths,
    workerScript,
  })
  return { root, manager, paths }
}

function wavOf(ms = 100): Uint8Array {
  const pcm = new Uint8Array(Math.round(16000 * 2 * (ms / 1000)))
  pcm.fill(1)
  const header = buildWavHeader(pcm.length)
  const out = new Uint8Array(header.length + pcm.length)
  out.set(header, 0)
  out.set(pcm, header.length)
  return out
}

describe('LocalAsrManager', () => {
  test('inspect 检查缓存后 ready（standby），转写经由认证环回 HTTP 完成', async () => {
    const { manager } = prepareFixture()
    expect(manager.status().phase).toBe('unprepared')
    expect(manager.ready()).toBe(false)
    await expect(manager.transcribe({ audio: wavOf() })).rejects.toMatchObject({ code: 'unavailable' })

    manager.inspect()
    await waitFor(() => manager.status().ready && manager.status().phase === 'standby')
    expect(manager.workerRunning()).toBe(false)

    process.env['FAKE_ASR_TEXT'] = '你好本地'
    const result = await manager.transcribe({ audio: wavOf(200), language: 'zh' })
    expect(result.text).toContain('你好本地:')
    expect(result.text).toMatch(/ok$/)
    expect(result.audioSeconds).toBe(1)
    expect(manager.workerRunning()).toBe(true)
    expect(manager.status().phase).toBe('ready')
    await manager.dispose()
    expect(manager.workerRunning()).toBe(false)
  })

  test('空闲超时回收 worker，模型仍保持 ready，下次转写自动重新拉起', async () => {
    const { manager } = prepareFixture({ idleTimeoutMs: 40 })
    manager.inspect()
    await waitFor(() => manager.status().ready)
    await manager.transcribe({ audio: wavOf() })
    expect(manager.workerRunning()).toBe(true)
    await waitFor(() => !manager.workerRunning() && manager.status().phase === 'standby', 3000)
    expect(manager.status().phase).toBe('standby')
    expect(manager.status().ready).toBe(true)
    const again = await manager.transcribe({ audio: wavOf() })
    expect(again.text).toContain('local hello:')
    await manager.dispose()
  })

  test('非法 WAV 不启动 worker，抛 invalid_audio', async () => {
    const { manager } = prepareFixture()
    manager.inspect()
    await waitFor(() => manager.status().ready)
    await expect(manager.transcribe({ audio: new Uint8Array(10) })).rejects.toMatchObject({ code: 'invalid_audio' })
    expect(manager.workerRunning()).toBe(false)
    await manager.dispose()
  })

  test('worker 返回 500：转写失败并回收子进程，状态回到 standby', async () => {
    const { manager } = prepareFixture()
    manager.inspect()
    await waitFor(() => manager.status().ready)
    process.env['FAKE_ASR_FAIL'] = '1'
    await expect(manager.transcribe({ audio: wavOf() })).rejects.toMatchObject({ code: 'failed' })
    expect(manager.workerRunning()).toBe(false)
    expect(manager.status().phase).toBe('standby')
    expect(manager.ready()).toBe(true)
    await manager.dispose()
  })

  test('worker 启动失败：给出可读错误，状态回到 standby 并记录 problem，之后仍可重试且可改路径', async () => {
    const root = makeTemp()
    const { manager } = prepareFixture({ workerScript: join(root, 'missing-worker.mjs') })
    manager.inspect()
    await waitFor(() => manager.status().ready)
    const error = await manager.transcribe({ audio: wavOf() }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('本地识别进程启动失败')
    expect(manager.workerRunning()).toBe(false)
    expect(manager.status().ready).toBe(true)
    // 关键：不能卡在 loading（preparing 恒为真会把设置面板与 reconfigure 全锁死）。
    expect(manager.status().phase).toBe('standby')
    expect(manager.status().preparing).toBe(false)
    expect(manager.status().problem).toContain('本地识别进程启动失败')

    // 失败后仍可重试：再试一次同样得到可读错误，状态仍回到 standby。
    const retry = await manager.transcribe({ audio: wavOf() }).catch((caught: unknown) => caught)
    expect((retry as Error).message).toContain('本地识别进程启动失败')
    expect(manager.status().phase).toBe('standby')

    // 失败后 reconfigure 不被「正在准备中」拒绝：可以换模型目录并重新检查。
    const nextModelDir = join(root, 'model-2')
    const nextVad = join(root, 'vad-2', 'silero_vad.onnx')
    mkdirSync(nextModelDir, { recursive: true })
    mkdirSync(join(root, 'vad-2'), { recursive: true })
    writeFileSync(join(nextModelDir, 'model.int8.onnx'), 'dummy-model-2')
    writeFileSync(join(nextModelDir, 'tokens.txt'), 'dummy-tokens-2')
    writeFileSync(nextVad, 'dummy-vad-2')
    const nextConfig = resolveLocalAsrConfig({ modelDirectory: nextModelDir, vadModelPath: nextVad }, root)
    await manager.reconfigure(nextConfig, resolveRuntimePaths(nextConfig))
    await waitFor(
      () => manager.status().modelDir === nextModelDir && manager.status().ready && manager.status().phase === 'standby',
    )
    await manager.dispose()
  })

  test('disposeSync 同步杀掉 worker 子进程（dsc/exit 路径），不留孤儿', async () => {
    const { manager, root } = prepareFixture()
    const pidFile = join(root, 'worker.pid')
    process.env['FAKE_ASR_PID_FILE'] = pidFile
    manager.inspect()
    await waitFor(() => manager.status().ready)
    await manager.transcribe({ audio: wavOf() })
    expect(manager.workerRunning()).toBe(true)
    await waitFor(() => {
      try {
        return readFileSync(pidFile, 'utf8').trim() !== ''
      } catch {
        return false
      }
    })
    const pid = Number(readFileSync(pidFile, 'utf8'))
    expect(Number.isInteger(pid) && pid > 0).toBe(true)

    manager.disposeSync()
    expect(manager.workerRunning()).toBe(false)
    await waitFor(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, 3000)
    await manager.dispose()
  })

  test('模型缺失：inspect 后 unprepared，给出原因；cancel 幂等', async () => {
    const root = makeTemp()
    const config = resolveLocalAsrConfig({}, root)
    const paths = resolveRuntimePaths(config)
    const manager = new LocalAsrManager({
      logger: { info: () => undefined, warn: () => undefined },
      config,
      paths,
    })
    manager.inspect()
    await waitFor(() => manager.status().phase === 'unprepared')
    expect(manager.status().ready).toBe(false)
    expect(manager.status().problem).toBeTruthy()
    const cancelled = await manager.cancel()
    expect(cancelled.phase).toBe('unprepared')
    await manager.dispose()
  })

  test('reconfigure 切换模型目录：停掉旧 worker 并按新路径重新检查', async () => {
    const { manager, root } = prepareFixture()
    manager.inspect()
    await waitFor(() => manager.status().ready)
    await manager.transcribe({ audio: wavOf() })
    expect(manager.workerRunning()).toBe(true)
    const nextModelDir = join(root, 'model-2')
    const nextVad = join(root, 'vad-2', 'silero_vad.onnx')
    mkdirSync(nextModelDir, { recursive: true })
    mkdirSync(join(root, 'vad-2'), { recursive: true })
    writeFileSync(join(nextModelDir, 'model.int8.onnx'), 'dummy-model-2')
    writeFileSync(join(nextModelDir, 'tokens.txt'), 'dummy-tokens-2')
    writeFileSync(nextVad, 'dummy-vad-2')
    const nextConfig = resolveLocalAsrConfig({ modelDirectory: nextModelDir, vadModelPath: nextVad }, root)
    const nextPaths = resolveRuntimePaths(nextConfig)
    await manager.reconfigure(nextConfig, nextPaths)
    expect(manager.workerRunning()).toBe(false)
    await waitFor(() => manager.status().modelDir === nextModelDir && manager.status().ready && manager.status().phase === 'standby')
    expect(manager.status().vadPath).toBe(nextVad)
    const again = await manager.transcribe({ audio: wavOf() })
    expect(again.text).toContain('local hello:')
    await manager.dispose()
  })

  test('配置自定义路径与下载源归一', () => {
    const root = makeTemp()
    const config = resolveLocalAsrConfig(
      {
        modelDirectory: join(root, 'm'),
        vadModelPath: join(root, 'v.onnx'),
        modelOrigin: 'https://hf-mirror.com/',
        threads: 999,
        idleTimeoutMs: -1,
      },
      root,
    )
    expect(config.customModelDirectory).toBe(true)
    expect(config.modelDirectory).toBe(join(root, 'm'))
    expect(config.customVadModelPath).toBe(true)
    expect(config.vadModelPath).toBe(join(root, 'v.onnx'))
    expect(config.downloadOrigins).toEqual(['https://hf-mirror.com'])
    expect(config.threads).toBe(16)
    expect(config.idleTimeoutMs).toBe(0)
    const defaults = resolveLocalAsrConfig({}, root)
    expect(defaults.downloadOrigins).toEqual(['https://hf-mirror.com', 'https://huggingface.co'])
    expect(defaults.modelDirectory).toBe(join(root, 'models', 'sensevoice-onnx'))
    expect(defaults.vadModelPath).toBe(join(root, 'models', 'silero', 'silero_vad.onnx'))
  })
})
