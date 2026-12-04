/**
 * 视频抽帧的纯逻辑：找 ffmpeg、读时长、算时间点、逐帧抽图。
 *
 * ## 为什么「跑一条外部命令」要能注入
 *
 * 单测不该依赖本机装没装 ffmpeg：CI、Linux 车道、用户机器都可能没有。所以所有外部命令
 * 都走 {@link RunFfmpeg} 这个口子，默认实现 {@link execFfmpeg} 用 `node:child_process`
 * 的 `execFile`，测试塞假实现就能把「解析 stderr / 夹取时间点 / 检查产物」这些逻辑跑全，
 * 一条真命令都不用起。
 *
 * ## 为什么 `shell: true` 是禁区
 *
 * `execFile` 不经过 shell，参数逐个进 argv：Windows 路径带空格（`C:\Program Files\…`）、
 * 中文目录、文件名里带 `&` / `|` 都不会被拆成多个参数，也没有命令注入面。一旦开
 * `shell: true`，这些路径就要靠人工加引号，同一段代码在 Windows 与 POSIX 上还得两套写法。
 *
 * ## 中断与超时
 *
 * 用户按停止时 `ctx.signal` 会 abort：`execFile` 的 `signal` 选项负责 kill 子进程，这里
 * 再把错误翻成一句人话（{@link ABORT_MESSAGE}）。单条命令另有 60 秒硬超时——一个坏文件
 * 可能让 ffmpeg 卡在解码里，没有超时就是整个工具挂死。
 *
 * @module @pneuma/media-view/video-frames
 */
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { clampInt } from '@pneuma/runtime/core/clamp.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { MEDIA_VIEW_RANGES } from './config.js'

/** 单条 ffmpeg 命令的硬超时：抽一帧 / 读一次头信息都远用不到 60 秒，卡住就是坏文件。 */
export const FFMPEG_TIMEOUT_MS = 60_000

/** 用户按停止时的统一文案（工具层与设置页都会翻这句，别在两处各写一份）。 */
export const ABORT_MESSAGE = '已按你的停止取消抽帧。'

/** 最多抽几帧（与设置项上限同一份，避免「配置能填 12、工具只认 8」这类漂移）。 */
export const MAX_FRAME_COUNT = MEDIA_VIEW_RANGES.frameCount.max

/** 一条命令的执行选项。 */
export interface FfmpegRunOptions {
  /** 用户按停止时中断；实现必须 kill 子进程。 */
  signal?: AbortSignal
  /** 单次命令超时，缺省 {@link FFMPEG_TIMEOUT_MS}。 */
  timeoutMs?: number
}

/** 一条命令的结果：非 0 退出码照常返回（ffmpeg 探针就是退出码 1），由调用方判读。 */
export interface FfmpegResult {
  stdout: string
  stderr: string
  code: number
}

/** 可注入的外部命令执行器（测试塞假实现）。 */
export type RunFfmpeg = (file: string, args: string[], options: FfmpegRunOptions) => Promise<FfmpegResult>

/** 收集 stdout / stderr 的上限：`-version` 与探针输出都只有几 KB，8 MiB 是保险丝。 */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

/**
 * 默认执行器：`execFile` 直接跑可执行文件，**不经过 shell**（理由见文件头）。
 *
 * 退出码非 0 不 reject：`ffmpeg -i <file>` 不给输出文件时必然以 1 收场，而我们要的时长与
 * 流信息全在 stderr 里。启动失败（ENOENT / EACCES）也压进 stderr 一并返回，让
 * {@link findFfmpeg} 能安静地试下一个候选，而不是在第一个不存在的路径上抛错。
 */
export function execFfmpeg(file: string, args: string[], options: FfmpegRunOptions = {}): Promise<FfmpegResult> {
  const timeoutMs = options.timeoutMs ?? FFMPEG_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        signal: options.signal,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: MAX_OUTPUT_BYTES,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout, stderr, code: 0 })
          return
        }
        // 中断先判：abort 引起的错误里 code 是 AbortError，别把它当「ffmpeg 不可用」。
        if (isAborted(options.signal)) {
          reject(new Error(ABORT_MESSAGE))
          return
        }
        if ((error as NodeJS.ErrnoException & { killed?: boolean }).killed === true) {
          reject(new Error(`ffmpeg 超过 ${String(Math.round(timeoutMs / 1000))} 秒没有结束，已中止。`))
          return
        }
        const code = typeof error.code === 'number' ? error.code : -1
        const errTextResult = typeof stderr === 'string' && stderr !== '' ? stderr : errText(error)
        resolve({ stdout: typeof stdout === 'string' ? stdout : '', stderr: errTextResult, code })
      },
    )
  })
}

/** 是否已被用户停止（包一层函数：避免 TS 把第一次检查的结论窄化到 `catch` 里）。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** 跑一条命令，中断时统一翻成人话（假实现抛别的错也在这里收口）。 */
async function runGuarded(
  run: RunFfmpeg,
  file: string,
  args: string[],
  options: FfmpegRunOptions,
): Promise<FfmpegResult> {
  if (isAborted(options.signal)) throw new Error(ABORT_MESSAGE)
  try {
    return await run(file, args, options)
  } catch (error) {
    if (isAborted(options.signal)) throw new Error(ABORT_MESSAGE)
    throw error
  }
}

/** {@link findFfmpeg} 的选项：除执行选项外，还可以换执行器与环境变量表（测试用）。 */
export interface FindFfmpegOptions extends FfmpegRunOptions {
  run?: RunFfmpeg
  /** 环境变量表；缺省 `process.env`（测试塞假表，避免读本机配置）。 */
  env?: NodeJS.ProcessEnv
}

/**
 * 找到可用的 ffmpeg，返回「跑得起来」的那个路径。
 *
 * 顺序：配置里的 `ffmpegPath` → 环境变量 `DSC_FFMPEG` → `'ffmpeg'`（靠 PATH）。
 * 每个候选都真的跑一次 `-version` 验证：文件存在不等于跑得起来（缺 DLL、架构不对、权限不够），
 * 等到抽帧时才炸会浪费一次下载 / 一次探针。
 *
 * **不在错误里假设平台**：Windows 上写 `ffmpeg` 也照 PATH 找得到（PATHEXT 由系统补），
 * 所以文案只说「装一个并加进 PATH」，不写 `ffmpeg.exe`。
 */
export async function findFfmpeg(configured: string, options: FindFfmpegOptions = {}): Promise<string> {
  const run = options.run ?? execFfmpeg
  const envValue = (options.env ?? process.env)['DSC_FFMPEG'] ?? ''
  const candidates: string[] = []
  for (const candidate of [configured.trim(), envValue.trim(), 'ffmpeg']) {
    if (candidate !== '' && !candidates.includes(candidate)) candidates.push(candidate)
  }
  const tried: string[] = []
  for (const candidate of candidates) {
    tried.push(candidate)
    const result = await runGuarded(run, candidate, ['-version'], options)
    if (result.code === 0 && result.stdout.trim() !== '') return candidate
  }
  throw new Error(
    '找不到 ffmpeg。装一个并加进 PATH，或者在设置 → 通用 → 媒体显示 里填 ffmpeg 的完整路径。' +
      `（试过：${tried.join('、')}）`,
  )
}

/** 视频的基本信息：时长 + 原始画面尺寸。`ffmpeg -i` 一次就能全拿到，不必跑两遍。 */
export interface VideoInfo {
  /** 时长（秒）。 */
  durationSeconds: number
  /** 原始画面宽（读不出来时 0）。 */
  width: number
  /** 原始画面高（读不出来时 0）。 */
  height: number
}

/** `Duration: 00:00:05.02` 这一段。 */
const DURATION_PATTERN = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/

/** 视频流那一行；音频 / 字幕流不算（没有它就说明这个文件里没有画面）。 */
const VIDEO_STREAM_PATTERN = /Stream #\d+:\d+[^\n]*: Video:/

/** {@link probeVideoInfo} 的选项。 */
export interface ProbeOptions extends FfmpegRunOptions {
  run?: RunFfmpeg
}

/** 从 `ffmpeg -i` 的输出里解析宽高；只有视频流那一行才有 `1248x704` 这种写法。 */
function parseSize(text: string): { width: number; height: number } {
  const videoLine = text.split('\n').find((line) => VIDEO_STREAM_PATTERN.test(line))
  const match = videoLine === undefined ? null : /(\d{2,5})x(\d{2,5})/.exec(videoLine)
  if (match === null) return { width: 0, height: 0 }
  return { width: Number(match[1]), height: Number(match[2]) }
}

/**
 * 读视频的时长与画面尺寸。
 *
 * 跑 `ffmpeg -hide_banner -i <input>`，**不给输出文件**：ffmpeg 找不到输出会以退出码 1
 * 收场，这是它的正常行为，信息全在 stderr 里。没有 `Stream #…Video:` 或没有
 * `Duration:` 都算「读不出来」——这两种情况对用户是同一件事：这个文件没法抽帧。
 */
export async function probeVideoInfo(ffmpegPath: string, input: string, options: ProbeOptions = {}): Promise<VideoInfo> {
  const run = options.run ?? execFfmpeg
  const result = await runGuarded(run, ffmpegPath, ['-hide_banner', '-i', input], options)
  // 正常情况下 stderr 有内容；某些封装 / 版本会把信息写到 stdout，两个都看一遍不花钱。
  const text = `${result.stderr}\n${result.stdout}`
  if (!VIDEO_STREAM_PATTERN.test(text)) {
    throw new Error(`这个文件里没有视频流，或者读不出时长：${input}`)
  }
  const match = DURATION_PATTERN.exec(text)
  if (match === null) throw new Error(`这个文件里没有视频流，或者读不出时长：${input}`)
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`这个文件里没有视频流，或者读不出时长：${input}`)
  }
  const { width, height } = parseSize(text)
  return { durationSeconds: seconds, width, height }
}

/** 只要时长时的薄封装（测试与调用方读起来更直接）。 */
export async function probeDuration(ffmpegPath: string, input: string, options: ProbeOptions = {}): Promise<number> {
  return (await probeVideoInfo(ffmpegPath, input, options)).durationSeconds
}

/** 把时间点四舍五入到毫秒，但绝不把它舍到区间外（极短视频的边界值会在这里被保住）。 */
function roundPoint(value: number, duration: number): number {
  const rounded = Math.round(value * 1000) / 1000
  return rounded > 0 && rounded < duration ? rounded : value
}

/** 把任意秒数夹进开区间 `(0, duration)`：ffmpeg 在 0 秒与片尾各抽不出稳定的一帧。 */
function clampPoint(value: number, duration: number): number {
  // 极短视频（< 2ms）里 0.001 与 duration - 0.001 会交叉，此时统一取正中，仍落在区间内。
  const low = Math.min(0.001, duration / 2)
  const high = Math.max(duration - 0.001, duration / 2)
  return roundPoint(Math.min(Math.max(value, low), high), duration)
}

/**
 * 算出要抽哪几个时间点（秒）。
 *
 * - 不给 `at`：在视频 10%–90% 的区间里等距取 `count` 个点。避开首尾是因为开头常是黑场 /
 *   logo、结尾常是黑场，抽到它们对「看清画面」没有帮助。只有一个点时取正中间 50%。
 * - 给了 `at`：原样使用，逐个夹进 `(0, duration)`、排序、去重、最多 12 个。用户点名要看的
 *   时刻比「均匀分布」重要，所以 count 此时完全不用。
 *
 * 时长 ≤ 0、或者一个可用的时间点都算不出来，都抛错——让调用方明确失败，而不是抽 0 帧
 * 假装成功。
 */
export function frameTimestamps(durationSeconds: number, count: number, at?: readonly unknown[]): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('读不出视频时长，没法算抽帧位置。')
  }
  if (at !== undefined) {
    if (!Array.isArray(at)) throw new Error('at 必须是秒数数组，例如 [0.5, 2, 3.5]。')
    const points = at.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    if (points.length === 0) throw new Error('at 里没有可用的秒数：给几个大于 0 小于视频时长的数字，或者干脆不传 at。')
    return [...new Set(points.map((value) => clampPoint(value, durationSeconds)))]
      .sort((left, right) => left - right)
      .slice(0, MAX_FRAME_COUNT)
  }
  const total = clampInt(count, MEDIA_VIEW_RANGES.frameCount.min, MAX_FRAME_COUNT, 6)
  if (total === 1) return [roundPoint(durationSeconds * 0.5, durationSeconds)]
  const points: number[] = []
  for (let index = 0; index < total; index += 1) {
    const ratio = 0.1 + (0.8 * index) / (total - 1)
    points.push(roundPoint(durationSeconds * ratio, durationSeconds))
  }
  return [...new Set(points)]
}

/** 把 stderr 压成一行、截到 `limit` 字（错误文案里带尾巴用）。 */
function tailOf(text: string, limit = 500): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`
}

/** {@link extractFrames} 的选项。 */
export interface ExtractFramesOptions extends FfmpegRunOptions {
  /** ffmpeg 路径（通常是 {@link findFfmpeg} 的结果）。 */
  ffmpegPath: string
  /** 输入视频：本地绝对路径。 */
  input: string
  /** 抽帧时间点（秒），通常来自 {@link frameTimestamps}。 */
  timestamps: readonly number[]
  /** 帧图片的输出目录（调用方建好并在 finally 里删）。 */
  outputDir: string
  /** 帧宽上限；视频本身更窄时 `min(<width>,iw)` 保证不放大。 */
  width: number
  run?: RunFfmpeg
}

/**
 * 逐帧抽图，返回按时间点顺序排列的 jpg 路径。
 *
 * 每帧单独跑一次 ffmpeg 而不是一次抽多帧：多时间点抽帧要么靠 `-vf select` 表达式（难写、
 * 版本差异大），要么靠 `fps` 过滤（时间点不受控）。一次一帧慢一点，但每个时间点都精确，
 * 失败时也能指出「第几帧」。
 *
 * 命令里的 `scale='min(<width>,iw)':-2` 原样进 argv（不经 shell）：单引号是 **ffmpeg 自己
 * 的滤镜参数引用规则**，用来让 `min(640,iw)` 里的逗号不被当成滤镜分隔符；高度 `-2` 表示
 * 按比例算并取偶数，避免部分编码器要求偶数尺寸时出错。
 */
export async function extractFrames(options: ExtractFramesOptions): Promise<string[]> {
  const run = options.run ?? execFfmpeg
  const width = clampInt(options.width, MEDIA_VIEW_RANGES.frameWidth.min, MEDIA_VIEW_RANGES.frameWidth.max, 640)
  if (options.timestamps.length === 0) throw new Error('没有可抽取的时间点。')
  const outputs: string[] = []
  for (const [index, seconds] of options.timestamps.entries()) {
    if (isAborted(options.signal)) throw new Error(ABORT_MESSAGE)
    const output = join(options.outputDir, `frame-${String(index + 1).padStart(2, '0')}.jpg`)
    const result = await runGuarded(
      run,
      options.ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seconds.toFixed(3),
        '-i',
        options.input,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${String(width)},iw)':-2`,
        '-q:v',
        '4',
        '-y',
        output,
      ],
      options,
    )
    // ffmpeg 的退出码不能全信（某些版本写盘失败仍回 0，某些版本抽到帧却回非 0）；
    // 判据落在产物上：文件存在且非空才算这一帧成功。
    let size = 0
    try {
      const info = await stat(output)
      if (info.isFile()) size = info.size
    } catch {
      // 没造出来：下面统一报错。
    }
    if (size === 0) {
      const tail = tailOf(result.stderr)
      throw new Error(
        `第 ${String(index + 1)} 帧没抽出来（${seconds.toFixed(1)} 秒处）${tail === '' ? '。' : `：${tail}`}`,
      )
    }
    outputs.push(output)
  }
  return outputs
}
