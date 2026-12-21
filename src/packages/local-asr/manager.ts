/**
 * 本地离线语音识别管理器：模型准备状态机 + 有界串行队列 + 子进程推理。
 *
 * 生命周期与 DSH 的 `SenseVoiceWorker` 对齐：
 * - 激活时只检查磁盘缓存（不下载、不加载模型）；
 * - `prepare()` 在后台下载 / 校验模型，进度写进状态供设置面板轮询；
 * - 转写在串行队列里执行，同一时刻只有一个推理；空闲 `idleTimeoutMs` 后回收子进程，
 *   下次转写再拉起（首次唤醒 / 首次输入有冷加载时间）；
 * - 取消 / 超时 / 子进程崩溃都会当场终止并回收 worker，不把残留推理留在后台；
 * - 队列满、输入不合法、模型未准备都抛带中文原文的 `LocalAsrError`。
 *
 * @module @pneuma/local-asr/manager
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  LOCAL_ASR_LANGUAGES,
  type LocalAsrLanguage,
  type LocalAsrPhase,
  type LocalAsrPrepareInput,
  type LocalAsrStatusView,
  type LocalAsrStep,
  type LocalAsrTranscribeRequest,
  type LocalAsrTranscript,
} from '@pneuma/runtime/contract.js'
import type { LocalAsrConfig, LocalAsrRuntimePaths } from './config.js'
import { LocalAsrInputError, validateInput } from './input.js'
import { inspectRuntime, prepareRuntime, type PrepareProgress } from './runtime.js'

/** 日志出口（测试可传空实现；不记录识别文本）。 */
export interface LocalAsrLogger {
  info(message: string): void
  warn(message: string): void
}

/** 管理器构造参数。 */
export interface LocalAsrManagerOptions {
  logger: LocalAsrLogger
  config: LocalAsrConfig
  paths: LocalAsrRuntimePaths
  /** worker 入口脚本（测试注入假 worker；生产用同目录的 worker.js）。 */
  workerScript?: string
  /** 就绪 / 阶段变化时的回调（插件用来广播 dsc/changed，让 surfaces.voice 及时刷新）。 */
  onChange?: () => void
}

/** 本地识别失败分类（宿主侧可直接展示 message）。 */
export type LocalAsrErrorCode = 'unavailable' | 'invalid_audio' | 'timeout' | 'failed'

/** 带分类的本地识别错误。 */
export class LocalAsrError extends Error {
  readonly code: LocalAsrErrorCode

  constructor(code: LocalAsrErrorCode, message: string) {
    super(message)
    this.name = 'LocalAsrError'
    this.code = code
  }
}

interface PrepareTask {
  kind: 'inspect' | 'prepare'
  abort: AbortController
  settled: Promise<void>
  completed: boolean
  /** 用户指定的下载源（仅 prepare）。 */
  source?: string
  timedOut: boolean
}

interface WorkerHandle {
  child: ChildProcess
  url: string
  token: string
  closed: boolean
}

interface InternalState {
  phase: LocalAsrPhase
  step?: LocalAsrStep
  resource?: string
  completedBytes?: number
  totalBytes?: number
  problem?: string
}

/** 默认 worker 入口：编译产物同目录的 worker.js（源码态直接跑 ts 时用 worker.ts）。 */
const DEFAULT_WORKER_SCRIPT = fileURLToPath(
  new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url),
)

/** 读取有上限的 worker 响应体。 */
async function readBoundedBody(response: Response, limit: number): Promise<string> {
  if (response.body === null) throw new Error('本地识别进程没有返回响应体')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.length
      if (length > limit) throw new Error('本地识别进程的响应超过大小上限')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

export class LocalAsrManager {
  private readonly logger: LocalAsrLogger
  private config: LocalAsrConfig
  private paths: LocalAsrRuntimePaths
  private readonly workerScript: string
  private readonly onChange?: () => void
  private runtime: LocalAsrRuntimePaths | null = null
  private state: InternalState = { phase: 'unprepared' }
  private task: PrepareTask | null = null
  private worker: WorkerHandle | null = null
  /** 所有还活着的 worker 子进程（含启动途中尚未就绪的），供退出时同步收掉。 */
  private readonly children = new Set<ChildProcess>()
  private tail: Promise<void> = Promise.resolve()
  private pending = 0
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private lastProgressAt = 0
  private disposed = false
  private readonly lifetime = new AbortController()

  constructor(options: LocalAsrManagerOptions) {
    this.logger = options.logger
    this.config = options.config
    this.paths = options.paths
    this.workerScript = options.workerScript ?? DEFAULT_WORKER_SCRIPT
    this.onChange = options.onChange
  }

  /** 当前状态（每次返回新对象，界面可安全轮询）。 */
  status(): LocalAsrStatusView {
    const total = this.state.totalBytes
    const completed = this.state.completedBytes
    const percent =
      this.state.phase === 'downloading' && total !== undefined && total > 0 && completed !== undefined
        ? Math.min(100, Math.max(0, Math.floor((completed / total) * 100)))
        : undefined
    return {
      pluginRunning: true,
      phase: this.state.phase,
      ready: this.runtime !== null && !this.disposed,
      preparing:
        this.task?.kind === 'prepare' ||
        this.state.phase === 'downloading' ||
        this.state.phase === 'verifying' ||
        this.state.phase === 'loading',
      ...(this.state.step === undefined ? {} : { step: this.state.step }),
      ...(this.state.resource === undefined ? {} : { resource: this.state.resource }),
      ...(completed === undefined ? {} : { completedBytes: completed }),
      ...(total === undefined ? {} : { totalBytes: total }),
      ...(percent === undefined ? {} : { percent }),
      modelDir: this.paths.modelDirectory,
      modelPath: this.paths.model,
      vadPath: this.paths.vad,
      languages: [...LOCAL_ASR_LANGUAGES],
      downloadSources: [...this.config.downloadOrigins],
      ...(this.state.problem === undefined ? {} : { problem: this.state.problem }),
    }
  }

  /** 模型已校验、可以转写（worker 可以在空闲后回收，下次自动拉起）。 */
  ready(): boolean {
    return this.runtime !== null && !this.disposed
  }

  private setState(next: InternalState): void {
    const previousPhase = this.state.phase
    const previousReady = this.runtime !== null && !this.disposed
    const previousProblem = this.state.problem
    this.state = { ...next }
    const ready = this.runtime !== null && !this.disposed
    if (previousPhase !== next.phase || previousReady !== ready || previousProblem !== next.problem) {
      try {
        this.onChange?.()
      } catch {
        // 刷新通知失败不影响状态机
      }
    }
  }

  /** 激活时检查磁盘缓存：不下载、不加载模型，有完整模型就进 standby。 */
  inspect(): void {
    if (this.disposed || this.task !== null || this.worker !== null) return
    if (this.runtime !== null) return
    const task = this.createTask('inspect')
    this.task = task
    this.setState({ phase: 'checking', step: 'check' })
    task.settled = this.runTask(task, async (signal) => {
      const runtime = await inspectRuntime(this.config, this.paths, signal)
      if (this.disposed || this.task !== task) return
      task.completed = true
      if (runtime !== undefined) {
        this.runtime = runtime
        this.setState({ phase: 'standby', step: 'check' })
      } else {
        this.runtime = null
        this.setState({
          phase: 'unprepared',
          step: 'check',
          problem:
            this.config.customModelDirectory || this.config.customVadModelPath
              ? '自定义模型文件缺失或不完整'
              : '尚未下载本地语音识别模型',
        })
      }
    }).finally(() => {
      if (this.task === task) this.task = null
    })
  }

  /**
   * 开始后台准备模型（下载缺失 / 损坏的资源 + 校验）。
   *
   * 不等待下载完成：调用返回后进度看 `status()`（面板轮询）。
   */
  async prepare(input?: LocalAsrPrepareInput): Promise<LocalAsrStatusView> {
    if (this.disposed) throw new Error('本地语音识别插件已停用')
    const source = typeof input?.downloadSource === 'string' && input.downloadSource.trim() !== ''
      ? input.downloadSource.trim().replace(/\/+$/, '')
      : undefined
    if (source !== undefined && !this.config.downloadOrigins.includes(source)) {
      throw new Error('指定的下载源不可用')
    }
    if (this.runtime !== null && !this.task && (this.state.phase === 'standby' || this.state.phase === 'ready' || this.state.phase === 'loading')) {
      return this.status()
    }
    if (this.task !== null) {
      if (this.task.kind === 'prepare') {
        if (source !== undefined && this.task.source !== source) {
          throw new Error('正在准备中，请先取消当前任务再更换下载源')
        }
        return this.status()
      }
      // 正在检查缓存时点了下载：让检查让位，立刻开始准备。
      const inspecting = this.task
      this.task = null
      inspecting.abort.abort(new Error('被模型准备取代'))
      await inspecting.settled.catch(() => undefined)
    }
    if (this.disposed) throw new Error('本地语音识别插件已停用')
    const task = this.createTask('prepare')
    task.source = source
    this.task = task
    this.setState({ phase: 'checking', step: 'model' })
    task.settled = this.runTask(task, async (signal) => {
      const timeout = setTimeout(() => {
        task.timedOut = true
        task.abort.abort(new Error('准备本地语音识别模型超时'))
      }, this.config.prepareTimeoutMs)
      try {
        const origins = source === undefined ? this.config.downloadOrigins : [source]
        const runtime = await prepareRuntime(
          this.config,
          this.paths,
          signal,
          (progress) => {
            this.reportProgress(progress)
          },
          origins,
        )
        if (this.disposed || this.task !== task) return
        task.completed = true
        this.runtime = runtime
        this.setState({ phase: 'standby', step: 'verify' })
        this.logger.info(`local-asr prepared model=${runtime.model}`)
      } finally {
        clearTimeout(timeout)
      }
    }).finally(() => {
      if (this.task === task) this.task = null
    })
    return this.status()
  }

  /** 取消正在进行的检查 / 准备（幂等：没有任务时返回当前状态）。 */
  async cancel(): Promise<LocalAsrStatusView> {
    const task = this.task
    if (task === null) return this.status()
    if (!task.completed) task.abort.abort(new Error('本地语音识别准备已取消'))
    await task.settled.catch(() => undefined)
    return this.status()
  }

  /**
   * 更换模型 / VAD 路径或下载源后生效：准备中拒绝修改；否则停掉旧 worker、清掉旧缓存、
   * 按新配置重新检查磁盘（不自动下载）。由设置分区保存路径后调用。
   */
  async reconfigure(config: LocalAsrConfig, paths: LocalAsrRuntimePaths): Promise<void> {
    if (this.disposed) throw new Error('本地语音识别插件已停用')
    if (this.status().preparing) {
      throw new Error('模型正在准备中，请先取消下载或等待完成后再修改路径')
    }
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    const task = this.task
    if (task !== null) {
      this.task = null
      if (!task.completed) task.abort.abort(new Error('模型路径已更新'))
      await task.settled.catch(() => undefined)
    }
    await this.tail.catch(() => undefined)
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    await this.stopWorker(false)
    if (this.disposed) return
    this.config = config
    this.paths = paths
    this.runtime = null
    this.state = { phase: 'unprepared' }
    this.inspect()
  }

  private createTask(kind: PrepareTask['kind']): PrepareTask {
    return {
      kind,
      abort: new AbortController(),
      settled: Promise.resolve(),
      completed: false,
      timedOut: false,
    }
  }

  private async runTask(task: PrepareTask, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    try {
      await run(task.abort.signal)
    } catch (error) {
      if (this.disposed || this.task !== task) return
      if (task.timedOut) {
        this.setState({ phase: 'failed', problem: '准备本地语音识别模型超时' })
        return
      }
      if (task.abort.signal.aborted) {
        this.setState({ phase: 'cancelled' })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      this.setState({ phase: 'failed', problem: message })
      this.logger.warn(`local-asr ${task.kind} failed: ${message}`)
    }
  }

  private reportProgress(progress: PrepareProgress): void {
    if (this.disposed) return
    const now = Date.now()
    if (
      progress.phase === 'downloading' &&
      this.state.phase === 'downloading' &&
      progress.resource === this.state.resource &&
      progress.completedBytes !== progress.totalBytes &&
      now - this.lastProgressAt < this.config.progressIntervalMs
    ) {
      return
    }
    this.lastProgressAt = now
    this.setState({
      phase: progress.phase,
      step: progress.step,
      ...(progress.resource === undefined ? {} : { resource: progress.resource }),
      ...(progress.completedBytes === undefined ? {} : { completedBytes: progress.completedBytes }),
      ...(progress.totalBytes === undefined ? {} : { totalBytes: progress.totalBytes }),
    })
  }

  /**
   * 转写一段 WAV（串行队列；取消会终止正在跑的推理并回收之）。
   *
   * @throws LocalAsrError（模型未准备 / 输入不合法 / 超时 / 其他失败）
   */
  transcribe(input: LocalAsrTranscribeRequest, signal?: AbortSignal): Promise<LocalAsrTranscript> {
    if (this.runtime === null || this.disposed) {
      return Promise.reject(
        new LocalAsrError('unavailable', '本地离线语音识别模型未就绪：请到「设置 → 语音输入 → 本地语音识别」下载模型'),
      )
    }
    const language: LocalAsrLanguage = input.language ?? 'auto'
    return this.enqueue(async (combined) => await this.execute(input.audio, language, combined), signal)
  }

  private enqueue<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lifetime = this.lifetime.signal
    const combined = signal === undefined ? lifetime : AbortSignal.any([signal, lifetime])
    if (combined.aborted) {
      const reason = combined.reason
      return Promise.reject(reason instanceof Error ? reason : new LocalAsrError('failed', '已取消'))
    }
    if (this.pending >= this.config.maxPending) {
      return Promise.reject(new LocalAsrError('failed', '本地语音识别排队已满，请稍后再试'))
    }
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    this.pending += 1
    const job = this.tail.then(async () => {
      combined.throwIfAborted()
      return await run(combined)
    })
    this.tail = job
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.pending -= 1
        if (this.pending === 0 && !this.disposed) this.scheduleIdle()
      })
    return job
  }

  private scheduleIdle(): void {
    if (this.config.idleTimeoutMs <= 0 || this.worker === null) return
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      this.tail = this.tail
        .then(async () => {
          if (this.pending === 0) await this.stopWorker()
        })
        .catch((error: unknown) => {
          this.logger.warn(`local-asr idle cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
        })
    }, this.config.idleTimeoutMs)
    ;(this.idleTimer as unknown as { unref?: () => void }).unref?.()
  }

  private async execute(audio: Uint8Array, language: LocalAsrLanguage, signal: AbortSignal): Promise<LocalAsrTranscript> {
    try {
      validateInput(audio, language, this.config.maxAudioBytes)
    } catch (error) {
      if (error instanceof LocalAsrInputError) throw new LocalAsrError('invalid_audio', error.message)
      throw error
    }
    const startedAt = Date.now()
    const timeoutController = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      timeoutController.abort(new Error('本地语音识别超时'))
    }, this.config.inferenceTimeoutMs)
    const callSignal = AbortSignal.any([signal, timeoutController.signal])
    let worker: WorkerHandle | null = null
    try {
      worker = await this.startWorker(signal)
      const response = await fetch(`${worker.url}/transcribe?language=${encodeURIComponent(language)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${worker.token}`,
          'content-type': 'audio/wav',
        },
        body: Buffer.from(audio),
        signal: callSignal,
      })
      const text = await readBoundedBody(response, this.config.maxResponseBytes)
      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch {
        throw new Error('本地识别进程返回了无法解析的响应')
      }
      if (!response.ok) {
        const record = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
        const message = typeof record.error === 'string' ? record.error : `本地识别进程返回 HTTP ${String(response.status)}`
        if (response.status === 400 || response.status === 413) throw new LocalAsrError('invalid_audio', message)
        throw new Error(message)
      }
      const result = payload as Partial<LocalAsrTranscript>
      if (
        typeof result.text !== 'string' ||
        typeof result.audioSeconds !== 'number' ||
        typeof result.inferenceSeconds !== 'number'
      ) {
        throw new Error('本地识别进程返回的结果格式不正确')
      }
      const durationMs = Date.now() - startedAt
      // 日志只记长度与耗时，不记识别出的文字（用户说的是私事）。
      this.logger.info(
        `local-asr transcribe bytes=${String(audio.length)} chars=${String(result.text.length)} ms=${String(durationMs)}`,
      )
      return {
        text: result.text,
        audioSeconds: result.audioSeconds,
        inferenceSeconds: result.inferenceSeconds,
      }
    } catch (error) {
      if (error instanceof LocalAsrError) throw error
      if (error instanceof LocalAsrInputError) throw new LocalAsrError('invalid_audio', error.message)
      // 非输入类失败：回收进程，下一次转写重新拉起，避免把半坏状态留在后台。
      await this.stopWorker(this.runtime !== null)
      if (timedOut) throw new LocalAsrError('timeout', '本地语音识别超时')
      if (signal.aborted) throw new LocalAsrError('failed', '已取消')
      const message = error instanceof Error ? error.message : String(error)
      throw new LocalAsrError('failed', `本地语音识别失败：${message}`)
    } finally {
      clearTimeout(timer)
    }
  }

  private async startWorker(signal: AbortSignal): Promise<WorkerHandle> {
    if (this.worker !== null && !this.worker.closed) return this.worker
    const runtime = this.runtime
    if (runtime === null) throw new LocalAsrError('unavailable', '本地离线语音识别模型未就绪')
    this.setState({ phase: 'loading', step: 'load' })
    const token = randomBytes(32).toString('hex')
    const payload = JSON.stringify({
      model: runtime.model,
      tokens: runtime.tokens,
      vad: runtime.vad,
      threads: this.config.threads,
      segmentSeconds: this.config.segmentSeconds,
      vadThreshold: this.config.vadThreshold,
      minSpeechSeconds: this.config.minSpeechSeconds,
      minSilenceSeconds: this.config.minSilenceSeconds,
      vadOnsetPaddingSeconds: this.config.vadOnsetPaddingSeconds,
      maxAudioBytes: this.config.maxAudioBytes,
    })
    const child = spawn(process.execPath, [this.workerScript, payload], {
      cwd: runtime.modelDirectory,
      env: { ...process.env, PNEUMA_LOCAL_ASR_TOKEN: token, ELECTRON_RUN_AS_NODE: '1' },
      // stdin 必须是管道：父进程退出 / 崩溃时管道关闭，worker 侦测到 EOF 自行退出，
      // 不会在 Windows 上变成占几百 MB 的孤儿进程（见 worker.ts）。
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.children.add(child)
    const untrack = (): void => {
      this.children.delete(child)
    }
    child.once('exit', untrack)
    child.once('error', untrack)
    child.stdin?.on('error', () => undefined)
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-this.config.maxLogBytes)
    })
    try {
      const port = await this.readWorkerPort(child, signal, () => stderr)
      const worker: WorkerHandle = { child, url: `http://127.0.0.1:${String(port)}`, token, closed: false }
      this.worker = worker
      const exited = (): void => {
        worker.closed = true
        if (this.worker === worker) {
          this.worker = null
          if (!this.disposed && this.runtime !== null && this.state.phase !== 'unprepared') {
            this.setState({ phase: 'standby', step: 'verify' })
          }
        }
      }
      child.once('exit', exited)
      child.once('error', (error) => {
        stderr = `${stderr}\n${error.message}`.slice(-this.config.maxLogBytes)
        exited()
      })
      if (!this.disposed) this.setState({ phase: 'ready', step: 'load' })
      return worker
    } catch (error) {
      await this.terminateChild(child)
      const message = error instanceof Error ? error.message : String(error)
      // 启动失败也要把状态机从 loading 放回 standby 并记下原因：否则 preparing 永远为真，
      // 设置面板的下载 / 路径控件全被禁掉，reconfigure 也会被「正在准备中」挡死。
      if (!this.disposed && this.runtime !== null) {
        this.setState({ phase: 'standby', step: 'load', problem: `本地识别进程启动失败：${message}` })
      }
      throw new LocalAsrError('failed', `本地识别进程启动失败：${message}`)
    }
  }

  /** 读 worker stdout 的首行 `{"port":N}`；退出 / 超限 / 取消都立刻失败。 */
  private readWorkerPort(
    child: ChildProcess,
    signal: AbortSignal,
    getStderr: () => string,
  ): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const stdout = child.stdout
      if (stdout === null) {
        reject(new Error('子进程没有 stdout'))
        return
      }
      let text = ''
      let done = false
      const finish = (error: Error | null, port?: number): void => {
        if (done) return
        done = true
        stdout.off('data', onData)
        stdout.off('error', onError)
        child.off('exit', onExit)
        child.off('error', onError)
        signal.removeEventListener('abort', onAbort)
        if (error !== null) reject(error)
        else resolve(port ?? 0)
      }
      const onData = (chunk: Buffer | string): void => {
        text += chunk.toString()
        if (Buffer.byteLength(text) > this.config.maxLogBytes) {
          finish(new Error('worker 就绪输出超过大小上限'))
          return
        }
        const end = text.indexOf('\n')
        if (end < 0) return
        try {
          const parsed: unknown = JSON.parse(text.slice(0, end))
          const port =
            typeof parsed === 'object' && parsed !== null ? (parsed as { port?: unknown }).port : undefined
          if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error('无效端口')
          }
          finish(null, port)
        } catch (error) {
          finish(new Error(`无效的 worker 就绪输出：${error instanceof Error ? error.message : String(error)}`))
        }
      }
      const onError = (error: Error): void => {
        finish(error)
      }
      const onExit = (code: number | null, killSignal: NodeJS.Signals | null): void => {
        const detail = getStderr().trim()
        finish(new Error(`worker 在就绪前退出（${String(code ?? killSignal)}）${detail === '' ? '' : `：${detail}`}`))
      }
      const onAbort = (): void => {
        const reason = signal.reason
        finish(reason instanceof Error ? reason : new Error('已取消'))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      stdout.on('data', onData)
      stdout.on('error', onError)
      child.once('exit', onExit)
      child.once('error', onError)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** 终止子进程并等待退出（超时强杀）；不抛错。 */
  private terminateChild(child: ChildProcess): Promise<void> {
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      let finished = false
      const finish = (): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已经退出 / 平台不支持
        }
        finish()
      }, this.config.graceMs)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      child.once('exit', finish)
      try {
        child.kill()
      } catch {
        finish()
      }
    })
  }

  private async stopWorker(publish = true): Promise<void> {
    const worker = this.worker
    if (worker === null) {
      if (publish && !this.disposed && this.runtime !== null && this.state.phase !== 'standby') {
        this.setState({ phase: 'standby', step: 'verify' })
      }
      return
    }
    worker.closed = true
    this.worker = null
    await this.terminateChild(worker.child)
    if (publish && !this.disposed && this.runtime !== null) {
      this.setState({ phase: 'standby', step: 'verify' })
    }
  }

  /** 同步杀掉子进程（不等待退出）：退出路径不给异步机会，调用后进程立即不再持有 worker。 */
  private killChildSync(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill('SIGKILL')
    } catch {
      try {
        child.kill()
      } catch {
        // 已经退出 / 平台不支持
      }
    }
  }

  /**
   * 同步收尾：宿主 `dsc/exit` 后进程马上退出，`dispose()` 里的 `await` 来不及跑完。
   *
   * 与异步 `dispose()` 的差别：这里只发信号、不等 gracefully，并且把启动途中尚未挂在
   * `this.worker` 上的子进程也一并杀掉，保证不留孤儿。
   */
  disposeSync(): void {
    this.disposed = true
    try {
      this.lifetime.abort(new Error('本地语音识别插件已停用'))
    } catch {
      // 已经中止
    }
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    try {
      this.task?.abort.abort(new Error('本地语音识别插件已停用'))
    } catch {
      // 已经中止
    }
    this.task = null
    const worker = this.worker
    if (worker !== null) {
      worker.closed = true
      this.worker = null
    }
    for (const child of [...this.children]) this.killChildSync(child)
    this.children.clear()
  }

  /** 收掉 worker、队列与准备任务（插件卸载时调）。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort(new Error('本地语音识别插件已停用'))
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    this.task?.abort.abort(new Error('本地语音识别插件已停用'))
    await this.tail.catch(() => undefined)
    await this.task?.settled.catch(() => undefined)
    await this.stopWorker(false)
  }

  /** 供测试 / 诊断：当前改成「已检查到模型」之外不暴露内部状态。 */
  workerRunning(): boolean {
    return this.worker !== null && !this.worker.closed
  }
}
