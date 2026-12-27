/**
 * media-view 的 `view_video` 测试（Vitest unit project）：**不依赖本机 ffmpeg**。
 *
 * 覆盖：
 *   - `probeDuration`：正常 stderr 解析、没有视频流、读不出时长；
 *   - `frameTimestamps`：等距落在 10%–90%、`at` 的夹取 / 排序 / 去重 / 上限、时长 0；
 *   - `extractFrames`：假 run 造出文件 → 返回路径；缺帧 → 报错带 stderr 尾巴；中断；
 *   - `findFfmpeg`：配置优先 → `DSC_FFMPEG` → PATH，全失败时文案可操作；
 *   - 工具层：本地 / 远端源、`count` / `at`、`images` 数量与 data URL、卡片字段、临时目录清理；
 *   - 设置分区与配置归一（id / order / 字段 / 非法数字文案 / 区间夹取）。
 *
 * 环境隔离：`DSC_HOME` 与附件仓库都指到 mkdtemp 的临时目录，绝不写真实 `~/.dsc`。
 *
 * @module @pneuma/media-view/tests/view-video
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import type { ToolContext, ToolOutput } from '@pneuma/runtime/core/tools.js'
import type { FfmpegResult, RunFfmpeg } from '../video-frames.js'

const home = mkdtempSync(join(tmpdir(), 'dsc-view-video-spec-'))
process.env.DSC_HOME = home
/** 工具的工作目录：相对路径都按它解析。 */
const work = join(home, 'work')
mkdirSync(work, { recursive: true })

const { AttachmentStore, setAttachmentStoreForTest } = await import('@pneuma/runtime/core/attachments.js')
setAttachmentStoreForTest(new AttachmentStore({ root: join(home, 'attachments') }))

const {
  ABORT_MESSAGE,
  extractFrames,
  findFfmpeg,
  frameTimestamps,
  probeDuration,
  probeVideoInfo,
} = await import('../video-frames.js')
const { createViewVideoTool } = await import('../view-video.js')
const { readMediaViewConfig } = await import('../config.js')
const { buildMediaViewSection } = await import('../settings.js')

afterAll(() => {
  setAttachmentStoreForTest(null)
  delete process.env.DSC_HOME
  rmSync(home, { recursive: true, force: true })
})

// ── 测试夹具 ─────────────────────────────────────────────────────────────────

/** 一段能被 `sniffMedia` 认成 JPEG 的最小字节（只有文件头 + 填充，抽帧层不解码）。 */
function tinyJpeg(fill = 0x42): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0', 'ascii'),
    Buffer.alloc(48, fill),
    Buffer.from([0xff, 0xd9]),
  ])
}

/** 假 run 的一次调用。 */
interface RunCall {
  file: string
  args: string[]
}

/** 造一个假执行器：记录每次调用的参数，按 handler 返回结果。 */
function makeRun(
  handler: (call: RunCall) => FfmpegResult | Promise<FfmpegResult>,
): { run: RunFfmpeg; calls: RunCall[] } {
  const calls: RunCall[] = []
  const run: RunFfmpeg = async (file, args) => {
    const call = { file, args }
    calls.push(call)
    return handler(call)
  }
  return { run, calls }
}

/** ffmpeg 探针的正常输出（不给输出文件时退出码就是 1，信息全在 stderr）。 */
function probeResult(
  options: { duration?: string; size?: string; withVideo?: boolean; withDuration?: boolean } = {},
): FfmpegResult {
  const withVideo = options.withVideo ?? true
  const withDuration = options.withDuration ?? true
  const duration = withDuration ? `  Duration: ${options.duration ?? '00:00:05.02'}, start: 0.000000, bitrate: 4024 kb/s\n` : ''
  const video = withVideo
    ? `  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), ${options.size ?? '1248x704'}, 30 fps, 30 tbr, 15360 tbn\n`
    : ''
  return {
    stdout: '',
    stderr:
      'ffmpeg version fake-1.0\n' +
      duration +
      '  Stream #0:1(und): Audio: aac (LC), 44100 Hz, stereo, fltp\n' +
      video +
      'At least one output file must be specified\n',
    code: 1,
  }
}

/** 抽帧命令：最后一个参数就是输出文件，假实现往里写一张小 jpg。 */
function extractionOutput(call: RunCall): string {
  return call.args[call.args.length - 1] ?? ''
}

/** 判一条调用是不是抽帧（不是 `-version` 也不是探针）。 */
function isExtraction(call: RunCall): boolean {
  return call.args.includes('-frames:v')
}

/** 一条能跑完整流程的假 ffmpeg：`-version` 成功、探针给正常 stderr、抽帧写 jpg。 */
function workingRun(jpegBytes: Buffer = tinyJpeg()): { run: RunFfmpeg; calls: RunCall[] } {
  return makeRun((call) => {
    if (call.args[0] === '-version') return { stdout: 'ffmpeg version fake-1.0\n', stderr: '', code: 0 }
    if (!isExtraction(call)) return probeResult()
    writeFileSync(extractionOutput(call), jpegBytes)
    return { stdout: '', stderr: '', code: 0 }
  })
}

/** 当前 tmpdir 下某个前缀的目录名集合（断言临时目录清理干净）。 */
function tmpDirs(prefix: string): Set<string> {
  return new Set(readdirSync(tmpdir()).filter((name) => name.startsWith(prefix)))
}

/** 工具上下文（ToolContext 的最小可用形状）。 */
function toolCtxOf(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: work,
    signal: new AbortController().signal,
    sessionId: 'view-video-spec',
    sessionPath: join(home, 'sessions', 'spec.jsonl'),
    ...overrides,
  }
}

/** 写一个本地视频夹具，返回绝对路径。 */
function writeVideo(name = 'cat.mp4'): string {
  const path = join(work, name)
  // 内容无所谓：ffmpeg 是假的；只要求是普通非空文件。
  writeFileSync(path, Buffer.from('fake video bytes', 'utf8'))
  return path
}

/** 建工具并跑一次（`run` 的返回类型是 MaybePromise，收成 ToolOutput 好断言）。 */
async function runTool(
  deps: Parameters<typeof createViewVideoTool>[0],
  args: Record<string, unknown>,
  ctx: ToolContext = toolCtxOf(),
): Promise<ToolOutput> {
  return (await createViewVideoTool(deps).run(args, ctx)) as ToolOutput
}

// ── probeDuration ───────────────────────────────────────────────────────────

describe('probeDuration', () => {
  test('从 stderr 解析 Duration：00:00:05.02 → 5.02 秒，并解析出原始宽高', async () => {
    const { run } = makeRun(() => probeResult())
    await expect(probeDuration('ffmpeg', 'clip.mp4', { run })).resolves.toBe(5.02)
    const info = await probeVideoInfo('ffmpeg', 'clip.mp4', { run })
    expect(info).toEqual({ durationSeconds: 5.02, width: 1248, height: 704 })
  })

  test('退出码 1 是正常收场：不给输出文件时 ffmpeg 就是这样', async () => {
    const { run, calls } = makeRun(() => probeResult())
    await probeDuration('ffmpeg', 'clip.mp4', { run })
    expect(calls).toHaveLength(1)
    // 参数按 argv 给：-hide_banner -i <input>，不带输出文件，也不经过 shell。
    expect(calls[0]?.args).toEqual(['-hide_banner', '-i', 'clip.mp4'])
  })

  test('没有 Video 流（只有音频）：抛「没有视频流」', async () => {
    const { run } = makeRun(() => probeResult({ withVideo: false }))
    await expect(probeDuration('ffmpeg', 'audio.m4a', { run })).rejects.toThrow(/没有视频流，或者读不出时长/)
  })

  test('有 Video 流但解析不到 Duration：同样抛错', async () => {
    const { run } = makeRun(() => probeResult({ withDuration: false }))
    await expect(probeDuration('ffmpeg', 'broken.mp4', { run })).rejects.toThrow(/没有视频流，或者读不出时长/)
  })
})

// ── frameTimestamps ─────────────────────────────────────────────────────────

describe('frameTimestamps', () => {
  test('默认在 10%–90% 等距取 count 个点', () => {
    const points = frameTimestamps(10, 6)
    expect(points).toHaveLength(6)
    expect(points).toEqual([...points].sort((left, right) => left - right))
    expect(points[0]).toBeCloseTo(1, 3)
    expect(points[5]).toBeCloseTo(9, 3)
    // 相邻间隔一致：等距的判据。
    const gaps = points.slice(1).map((value, index) => value - (points[index] ?? 0))
    for (const gap of gaps) expect(gap).toBeCloseTo(1.6, 3)
  })

  test('一个点时取正中间 50%', () => {
    expect(frameTimestamps(10, 1)).toEqual([5])
  })

  test('count 越界夹进 1–12', () => {
    expect(frameTimestamps(10, 0)).toHaveLength(1)
    expect(frameTimestamps(10, 99)).toHaveLength(12)
  })

  test('at：逐个夹进 (0, duration)、排序、去重、最多 12 个', () => {
    const points = frameTimestamps(10, 6, [5, -3, 99, 5, 2])
    expect(points).toEqual([0.001, 2, 5, 9.999])
    expect(frameTimestamps(10, 6, Array.from({ length: 20 }, (_, index) => index * 0.1 + 0.1))).toHaveLength(12)
  })

  test('at 里全是非数字：抛一句能照着改的错', () => {
    expect(() => frameTimestamps(10, 6, ['a', null, Number.NaN])).toThrow(/at 里没有可用的秒数/)
    expect(() => frameTimestamps(10, 6, [])).toThrow(/at 里没有可用的秒数/)
    expect(() => frameTimestamps(10, 6, 'nope' as never)).toThrow(/at 必须是秒数数组/)
  })

  test('时长 0 / 负数 / NaN：抛错，不返回空数组当成功', () => {
    expect(() => frameTimestamps(0, 6)).toThrow(/读不出视频时长/)
    expect(() => frameTimestamps(-1, 6)).toThrow(/读不出视频时长/)
    expect(() => frameTimestamps(Number.NaN, 6)).toThrow(/读不出视频时长/)
  })
})

// ── extractFrames ───────────────────────────────────────────────────────────

describe('extractFrames', () => {
  /** 建一个专用输出目录（正常收尾时由测试删）。 */
  function outputDirOf(name: string): string {
    const dir = join(home, 'frames', name)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  test('假 run 造出文件 → 按时间点顺序返回路径，命令参数正确', async () => {
    const dir = outputDirOf('ok')
    const { run, calls } = workingRun()
    const frames = await extractFrames({
      ffmpegPath: 'ffmpeg',
      input: '/tmp/in.mp4',
      timestamps: [0.5, 2],
      outputDir: dir,
      width: 640,
      run,
    })
    expect(frames).toHaveLength(2)
    for (const frame of frames) {
      expect(statSync(frame).size).toBeGreaterThan(0)
    }
    expect(calls).toHaveLength(2)
    const first = calls[0]?.args ?? []
    expect(first.slice(0, 6)).toEqual(['-hide_banner', '-loglevel', 'error', '-ss', '0.500', '-i'])
    // 帧宽用 min(<width>,iw) 保证不放大；单引号是 ffmpeg 自己的滤镜参数引用规则。
    expect(first).toContain(`scale='min(640,iw)':-2`)
    expect(first).toContain('-frames:v')
    expect(first[first.length - 1]).toBe(frames[0])
  })

  test('某一帧没造出来：抛错并带上 ffmpeg 的 stderr 尾巴（截 500 字）', async () => {
    const dir = outputDirOf('missing')
    const longTail = 'decoder exploded: ' + 'x'.repeat(700)
    const { run } = makeRun((call) => {
      if (!isExtraction(call)) return probeResult()
      // 第一帧正常，第二帧不写文件、回一条长 stderr。
      if (call.args[call.args.length - 1]?.endsWith('frame-01.jpg') === true) {
        writeFileSync(extractionOutput(call), tinyJpeg())
        return { stdout: '', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: longTail, code: 1 }
    })
    const error = await extractFrames({
      ffmpegPath: 'ffmpeg',
      input: '/tmp/in.mp4',
      timestamps: [0.5, 2],
      outputDir: dir,
      width: 640,
      run,
    }).catch((cause: unknown) => cause as Error)
    expect(String(error)).toMatch(/第 2 帧没抽出来（2\.0 秒处）：decoder exploded/)
    // 尾巴截断：不把整段 stderr 塞进错误。
    expect(String(error).length).toBeLessThan(900)
  })

  test('用户按停止：kill 子进程并抛「已按你的停止取消抽帧」', async () => {
    const dir = outputDirOf('abort')
    const controller = new AbortController()
    controller.abort()
    const { run } = workingRun()
    await expect(
      extractFrames({
        ffmpegPath: 'ffmpeg',
        input: '/tmp/in.mp4',
        timestamps: [0.5],
        outputDir: dir,
        width: 640,
        run,
        signal: controller.signal,
      }),
    ).rejects.toThrow(ABORT_MESSAGE)
  })

  test('时间点为空：直接抛错，不跑命令', async () => {
    const { run, calls } = workingRun()
    await expect(
      extractFrames({
        ffmpegPath: 'ffmpeg',
        input: '/tmp/in.mp4',
        timestamps: [],
        outputDir: join(home, 'frames', 'empty'),
        width: 640,
        run,
      }),
    ).rejects.toThrow(/没有可抽取的时间点/)
    expect(calls).toHaveLength(0)
  })
})

// ── findFfmpeg ──────────────────────────────────────────────────────────────

describe('findFfmpeg', () => {
  test('顺序：配置优先 → 环境变量 DSC_FFMPEG → PATH 里的 ffmpeg', async () => {
    const configured = makeRun((call) => ({ stdout: call.file === '/opt/ffmpeg' ? 'ffmpeg version x' : '', stderr: '', code: call.file === '/opt/ffmpeg' ? 0 : -1 }))
    await expect(findFfmpeg('/opt/ffmpeg', { run: configured.run, env: {} })).resolves.toBe('/opt/ffmpeg')

    const fromEnv = makeRun((call) => ({ stdout: call.file === '/env/ffmpeg' ? 'ffmpeg version x' : '', stderr: '', code: call.file === '/env/ffmpeg' ? 0 : -1 }))
    await expect(findFfmpeg('', { run: fromEnv.run, env: { DSC_FFMPEG: '/env/ffmpeg' } })).resolves.toBe('/env/ffmpeg')

    const fromPath = makeRun((call) => ({ stdout: call.file === 'ffmpeg' ? 'ffmpeg version x' : '', stderr: '', code: call.file === 'ffmpeg' ? 0 : -1 }))
    await expect(findFfmpeg('', { run: fromPath.run, env: {} })).resolves.toBe('ffmpeg')
  })

  test('配置的路径跑不起来时继续试后面的候选', async () => {
    const { run, calls } = makeRun((call) => ({
      stdout: call.file === 'ffmpeg' ? 'ffmpeg version x' : '',
      stderr: '',
      code: call.file === 'ffmpeg' ? 0 : -1,
    }))
    await expect(findFfmpeg('/nope/ffmpeg', { run, env: {} })).resolves.toBe('ffmpeg')
    expect(calls.map((call) => call.file)).toEqual(['/nope/ffmpeg', 'ffmpeg'])
  })

  test('全失败：错误文案可操作，含「设置 → 通用 → 媒体显示」', async () => {
    const { run } = makeRun(() => ({ stdout: '', stderr: 'not found', code: -1 }))
    await expect(findFfmpeg('', { run, env: {} })).rejects.toThrow(/找不到 ffmpeg/)
    await expect(findFfmpeg('', { run, env: {} })).rejects.toThrow(/设置 → 通用 → 媒体显示/)
    await expect(findFfmpeg('', { run, env: {} })).rejects.toThrow(/加进 PATH/)
  })
})

// ── 工具层 ──────────────────────────────────────────────────────────────────

describe('view_video 工具', () => {
  const config = { ffmpegPath: '', frameCount: 3, frameWidth: 640 }

  test('schema：source 必填、risk=read、描述写清「能看到画面」与「看不到运动过程」', () => {
    const tool = createViewVideoTool({ config: () => config, run: workingRun().run })
    expect(tool.name).toBe('view_video')
    expect(tool.risk).toBe('read')
    expect(tool.parameters['required']).toEqual(['source'])
    const properties = tool.parameters['properties'] as Record<string, Record<string, unknown>>
    expect(properties['count']).toMatchObject({ type: 'number', minimum: 1, maximum: 12 })
    expect(properties['at']).toMatchObject({ type: 'array', items: { type: 'number' }, maxItems: 12 })
    expect(String(tool.description)).toContain('真的能看到画面')
    expect(String(tool.description)).toContain('看不到帧与帧之间的运动')
    expect(String(tool.description)).toContain('display_media')
  })

  test('本地源：抽配置里的帧数、images 是 data URL、卡片是关键帧、回执含秒数与帧数', async () => {
    const path = writeVideo('local.mp4')
    const { run, calls } = workingRun()
    const beforeViews = tmpDirs('dsc-view-video-')
    const output = await runTool({ config: () => config, run }, { source: path })
    expect(output.images).toHaveLength(3)
    for (const image of output.images ?? []) {
      expect(image).toMatch(/^data:image\/jpeg;base64,/)
      const bytes = Buffer.from(image.slice('data:image/jpeg;base64,'.length), 'base64')
      expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))
    }
    const presentation = output.presentation as {
      call: Record<string, unknown>
      result: { card: string; kind: string; items: Record<string, unknown>[] }
    }
    expect(presentation.call).toEqual({ card: 'media', kind: 'image' })
    expect(presentation.result.card).toBe('media')
    expect(presentation.result.kind).toBe('image')
    expect(presentation.result.items).toHaveLength(3)
    for (const item of presentation.result.items) {
      expect(item['url']).toMatch(/^\/api\/attachments\/[0-9a-f]{64}\?name=/)
      expect(item['name']).toMatch(/^local-\d\.jpg$/)
      expect(item['mime']).toBe('image/jpeg')
    }
    // 回执必须带「几帧 / 哪些秒 / 多长」这三个坐标。
    expect(output.text).toContain('抽了 3 帧')
    expect(output.text).toContain('5.0 秒')
    expect(output.text).toContain('0.5s')
    expect(output.text).toContain('4.5s')
    expect(output.text).toContain('你看不到帧与帧之间的运动')
    // 帧目录用完就删。
    expect([...tmpDirs('dsc-view-video-')].filter((name) => !beforeViews.has(name))).toEqual([])
    // 3 次抽帧 + 1 次探针 + 1 次找 ffmpeg。
    expect(calls.filter(isExtraction)).toHaveLength(3)
  })

  test('count 越界被夹取：99 → 12 帧、0 → 1 帧', async () => {
    const path = writeVideo('count.mp4')
    const many = workingRun()
    const output = await runTool({ config: () => config, run: many.run }, { source: path, count: 99 })
    expect(output.images).toHaveLength(12)
    expect(many.calls.filter(isExtraction)).toHaveLength(12)

    const one = workingRun()
    const single = await runTool({ config: () => config, run: one.run }, { source: path, count: 0 })
    expect(single.images).toHaveLength(1)
  })

  test('at 生效：只用指定的秒数，count 不参与', async () => {
    const path = writeVideo('at.mp4')
    const { run, calls } = workingRun()
    const output = await runTool({ config: () => config, run }, { source: path, count: 10, at: [1, 3] })
    expect(output.images).toHaveLength(2)
    expect(output.text).toContain('1.0s / 3.0s')
    const seconds = calls
      .filter(isExtraction)
      .map((call) => call.args[call.args.indexOf('-ss') + 1] ?? '')
    expect(seconds).toEqual(['1.000', '3.000'])
  })

  test('没有视频流：抛错，且不留下帧临时目录', async () => {
    const path = writeVideo('audio-only.mp4')
    const before = tmpDirs('dsc-view-video-')
    const { run } = makeRun((call) => {
      if (call.args[0] === '-version') return { stdout: 'ffmpeg version fake\n', stderr: '', code: 0 }
      return probeResult({ withVideo: false })
    })
    await expect(runTool({ config: () => config, run }, { source: path })).rejects.toThrow(/没有视频流/)
    expect([...tmpDirs('dsc-view-video-')].filter((name) => !before.has(name))).toEqual([])
  })

  test('远端直链：下载到临时文件、抽帧、用完把下载目录与帧目录都删掉', async () => {
    // 用注入的下载器把临时目录建在本用例自己的前缀下：不与 sibling 测试抢 os.tmpdir()
    // 里 `dsc-media-view-*` 的目录快照（那个前缀属于 media.ts 的下载层）。
    const download = async (): Promise<{ path: string; name: string; bytes: number }> => {
      const directory = await mkdtemp(join(home, 'remote-dl-'))
      const path = join(directory, 'download.bin')
      writeFileSync(path, Buffer.from('fake downloaded video', 'utf8'))
      return { path, name: 'cat.mp4', bytes: 21 }
    }
    const beforeViews = tmpDirs('dsc-view-video-')
    const { run } = workingRun()
    const output = await runTool(
      { config: () => config, run, download },
      { source: 'https://cdn.example.com/clips/cat.mp4', count: 2 },
    )
    expect(output.images).toHaveLength(2)
    expect(output.text).toContain('cat.mp4')
    // 下载临时目录与帧目录都在 finally 里删掉。
    expect(readdirSync(home).filter((name) => name.startsWith('remote-dl-'))).toEqual([])
    expect([...tmpDirs('dsc-view-video-')].filter((name) => !beforeViews.has(name))).toEqual([])
  })

  test('参数校验：source 缺失 / at 不是数组都给可操作的错', async () => {
    const { run } = workingRun()
    await expect(runTool({ config: () => config, run }, {})).rejects.toThrow(/source 必须是本地视频路径/)
    await expect(runTool({ config: () => config, run }, { source: writeVideo(), at: 'x' })).rejects.toThrow(
      /at 必须是秒数数组/,
    )
  })

  test('用户按停止：抛「已按你的停止取消抽帧。」', async () => {
    const controller = new AbortController()
    controller.abort()
    const { run } = workingRun()
    await expect(
      runTool({ config: () => config, run }, { source: writeVideo('stopped.mp4') }, toolCtxOf({ signal: controller.signal })),
    ).rejects.toThrow(ABORT_MESSAGE)
  })
})

// ── 配置与设置分区 ─────────────────────────────────────────────────────────

describe('配置与设置分区', () => {
  test('配置归一：缺省 6 / 640 / 空路径，越界夹回 1–12 与 320–1280', () => {
    expect(readMediaViewConfig({})).toEqual({ ffmpegPath: '', frameCount: 6, frameWidth: 640 })
    expect(readMediaViewConfig({ frameCount: 99, frameWidth: 10 }).frameCount).toBe(12)
    expect(readMediaViewConfig({ frameWidth: 10 }).frameWidth).toBe(320)
    expect(readMediaViewConfig({ ffmpegPath: '  D:\\bin\\ffmpeg.exe  ' }).ffmpegPath).toBe('D:\\bin\\ffmpeg.exe')
  })

  test('设置分区：id / order 14 / 三个字段与当前值', async () => {
    const section = buildMediaViewSection({ config: () => ({ ffmpegPath: 'D:\\bin\\ffmpeg.exe', frameCount: 4, frameWidth: 800 }) })
    expect(section.id).toBe('media-view')
    expect(section.order).toBe(14)
    const fields = section.fields() as { type: string; key?: string; min?: number; max?: number }[]
    expect(fields.map((field) => field.key)).toEqual(['ffmpegPath', 'frameCount', 'frameWidth'])
    const values = (await section.values()) as Record<string, unknown>
    expect(values['ffmpegPath']).toBe('D:\\bin\\ffmpeg.exe')
    expect(values['frameCount']).toBe(4)
    expect(values['frameWidth']).toBe(800)
    expect(fields[1]).toMatchObject({ type: 'number', min: 1, max: 12 })
    expect(fields[2]).toMatchObject({ type: 'number', min: 320, max: 1280 })
  })

  test('设置保存：非法数字给人话，合法值写回配置', () => {
    const section = buildMediaViewSection({ config: () => readMediaViewConfig({}) })
    const save = section.save as (key: string, value: unknown) => string | void
    expect(save('frameCount', 'abc')).toMatch(/数字/)
    save('frameCount', 99)
    expect(readMediaViewConfig({}).frameCount).toBe(12)
    save('ffmpegPath', ' D:\\bin\\ffmpeg.exe ')
    expect(readMediaViewConfig({}).ffmpegPath).toBe('D:\\bin\\ffmpeg.exe')
  })
})
