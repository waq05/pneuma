/**
 * 页面侧的录音与上传（语音输入唯一碰麦克风的地方）。
 *
 * ## 为什么采 PCM 而不是 `MediaRecorder`
 *
 * `MediaRecorder` 给的是 WebM/Opus 容器，不少转写网关不认；而 PCM 是所有端点都能接的最小
 * 公约数。重采样交给 `AudioContext({ sampleRate: 16000 })`（Chromium 自己做），
 * worklet 只做 Float32 → Int16 与 100ms 分块。
 *
 * ## 为什么不上传 WAV、只上传裸 PCM
 *
 * WAV 头只有 44 字节，但「怎么拼」只能有一份实现：拼错了端点会报「不支持的格式」，而本地
 * 听着完全正常——这是最难查的一类 bug。所以头由宿主用 `core/voice.ts` 的 `buildWavHeader`
 * 补（那一份有探针逐字节钉住），页面只负责把采样交上去。
 *
 * ## 为什么 worklet 从同源路径加载，而不是 Blob URL
 *
 * 上一版把 worklet 源码塞进 `URL.createObjectURL(new Blob(...))` 再交给
 * `audioWorklet.addModule()`。那条路**从来没成功过**：Chromium 只接受同源（或 CORS 放行）
 * 的模块 URL，`blob:` 与 `data:` 一律报 `AbortError: Unable to load a worklet's module.`。
 * 而且这个 AbortError 会被 `classifyGetUserMediaError` 误判成「麦克风被占用」，把排查引向
 * 设备。现在源码由宿主经 {@link VOICE_WORKLET_PATH} 原样伺服，页面只记地址。
 *
 * @module dsc-ui-shell/plugins/composer/voice
 */
import { VOICE_WORKLET_PATH } from '@dsc/ui'

const SAMPLE_RATE = 16000

/**
 * 录音管线自身的失败（与设备无关）。
 *
 * 为什么要单独一个类型：`getUserMedia` 的报错按 DOMException.name 分类（设备/权限/被占用），
 * 而 worklet 加载失败、节点建不起来是「管线没搭好」——上一版把它们混在一起，导致 worklet
 * 的 `AbortError` 被显示成「麦克风被占用」。带上它之后，界面能给出各自的文案。
 */
export class VoiceCaptureError extends Error {
  /** 断在哪一步：加载 worklet 模块，还是建节点。 */
  readonly stage: 'worklet' | 'node'

  constructor(stage: 'worklet' | 'node', detail: string) {
    super(detail)
    this.name = 'VoiceCaptureError'
    this.stage = stage
  }
}

/**
 * 把识别结果插到光标处（纯函数，单测在 `voice-insert.spec.ts`）。
 *
 * 三条规则：光标在中间就插在中间；光标越界（刚换过会话、输入框被清空）就追加到末尾；
 * 插入点前是空白（或行首）时补一个空格，免得「你好」接在「padding」后面变成 `padding你好`。
 */
export function insertAtCaret(value: string, text: string, caret: number): { value: string; caret: number } {
  const trimmed = text.trim()
  if (trimmed === '') return { value, caret }
  const at = Math.min(Math.max(caret, 0), value.length)
  const before = value.slice(0, at)
  const after = value.slice(at)
  const needsSpace = before !== '' && !/\s$/.test(before)
  const inserted = `${needsSpace ? ' ' : ''}${trimmed}`
  return { value: `${before}${inserted}${after}`, caret: at + inserted.length }
}

/** 一次录音的统计（交给 `classifyCapture` 判「太短 / 静音 / 太轻」）。 */
export interface VoiceCaptureStats {
  peak: number
  durationMs: number
  bytes: number
  allZero: boolean
}

/** 录音句柄。 */
export interface VoiceCapture {
  /** 停止采集：flush 出不足 100ms 的尾块后返回全部 PCM 与统计。 */
  stop(): Promise<{ pcm: Uint8Array; stats: VoiceCaptureStats }>
  /** 立刻释放设备，不再等尾块（取消 / 组件卸载）。 */
  abort(): void
  /**
   * true = 设置里选的设备没找到，这次用了系统默认。
   *
   * 为什么要这个标记：设备被拔掉、换了 USB 口、改了名字都会落到这一支。静默回落会让用户
   * 以为「我明明选了那个麦克风」，却听到一个完全不同的输入在录。
   */
  fellBack: boolean
}

/**
 * 按设备名找输入设备。
 *
 * 配置里存的是 `MediaDeviceInfo.label`（名字），而 `getUserMedia` 只认 `deviceId`；
 * 名字找不到时返回 undefined，由调用方决定「回落默认」还是报错。
 *
 * @param label - 设备名（已 trim）
 */
async function findInputByLabel(label: string): Promise<MediaDeviceInfo | undefined> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.find((device) => device.kind === 'audioinput' && device.label.trim() === label)
  } catch {
    // 枚举失败（权限被撤、老浏览器）不该让录音整体失败：当没找到，走系统默认。
    return undefined
  }
}

/**
 * 开始录音。
 *
 * @param onLevel - 每个 100ms 块的峰值（满量程 1），给波形用
 * @param onEnded - 录音中设备被拔掉（音轨 ended）
 * @param deviceLabel - 设置里选的设备名；空串 = 系统默认。名字找不到时回落默认
 * @throws `getUserMedia` 的 DOMException 原样抛出，由调用方按 name 分类
 * @throws {@link VoiceCaptureError} 设备开得动但录音管线没搭起来（worklet / 节点）
 */
export async function startVoiceCapture(
  onLevel: (peak: number) => void,
  onEnded: () => void,
  deviceLabel = '',
  onChunk?: (bytes: Uint8Array) => void,
): Promise<VoiceCapture> {
  const target = deviceLabel === '' ? undefined : await findInputByLabel(deviceLabel)
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      ...(target === undefined ? {} : { deviceId: { exact: target.deviceId } }),
    },
  })
  const fellBack = deviceLabel !== '' && target === undefined
  const context = new AudioContext({ sampleRate: SAMPLE_RATE })
  let released = false
  /** 全部 PCM 块（按到达顺序）。录音通常几秒，几 MB 内存，比边录边传简单得多。 */
  const chunks: Uint8Array[] = []
  let peak = 0
  let samples = 0
  let allZero = true
  const release = (): void => {
    if (released) return
    released = true
    for (const track of stream.getTracks()) track.stop()
    void context.close().catch(() => undefined)
  }
  try {
    // 同源加载（宿主原样伺服；见 `core/voice.ts` 的 VOICE_WORKLET_SOURCE）。
    await context.audioWorklet.addModule(VOICE_WORKLET_PATH)
  } catch (error) {
    release()
    throw new VoiceCaptureError(
      'worklet',
      error instanceof Error ? error.message : String(error),
    )
  }
  const source = context.createMediaStreamSource(stream)
  let node: AudioWorkletNode
  try {
    node = new AudioWorkletNode(context, 'dsc-pcm-capture', { numberOfInputs: 1, numberOfOutputs: 0 })
  } catch (error) {
    release()
    throw new VoiceCaptureError(
      'node',
      error instanceof Error ? error.message : String(error),
    )
  }
  let resolveFlushed: (() => void) | null = null
  node.port.onmessage = (event: MessageEvent<{ type: string; bytes?: Uint8Array; peak?: number }>) => {
    if (released) return
    if (event.data.type === 'audio' && event.data.bytes !== undefined) {
      const bytes = event.data.bytes
      chunks.push(bytes)
      samples += bytes.byteLength / 2
      peak = Math.max(peak, event.data.peak ?? 0)
      if (allZero) {
        for (const value of bytes) {
          if (value !== 0) {
            allZero = false
            break
          }
        }
      }
      onLevel(event.data.peak ?? 0)
      // 实时流式通道要边录边送：每个 100ms 的块（含 flush 的尾块）原样交给调用方。
      // 批量模式不传 onChunk，仍只在 stop() 时一次性拿走全部 PCM。
      if (onChunk !== undefined) onChunk(bytes)
    } else if (event.data.type === 'flushed') {
      resolveFlushed?.()
    }
  }
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (!released) onEnded()
    })
  }
  source.connect(node)
  return {
    async stop() {
      if (!released) {
        const flushed = new Promise<void>((resolve) => {
          resolveFlushed = resolve
        })
        // flush 之前不要 release：尾块正是在这之后才送出来的（ZCode 踩过：停止后丢音频会截掉最后一个音节）。
        node.port.postMessage('flush')
        await flushed
      }
      release()
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
      const pcm = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        pcm.set(chunk, offset)
        offset += chunk.byteLength
      }
      return {
        pcm,
        stats: { peak, durationMs: (samples / SAMPLE_RATE) * 1000, bytes: total, allZero },
      }
    },
    abort: release,
    fellBack,
  }
}

/**
 * 把一段字节编码成 base64（实时送块用：界面通道是 JSON，带不了二进制）。
 *
 * 分片拼字符串：`String.fromCharCode(...bytes)` 对 3200 字节的块没问题，但别依赖
 * 调用方的参数上限——按 32KB 一段切，多大都稳。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step))
  }
  return btoa(binary)
}

/**
 * 把 PCM 交到附件仓库，拿回引用（`/api/attachments/<sha>`）。
 *
 * 走的是宿主的裸字节口（与图片、视频同一条）：几 MB 的采样不该塞进 JSON 实参里。
 *
 * @throws 上传失败时抛错，消息是宿主给的那句（已经能读）
 */
export async function uploadPcm(pcm: Uint8Array): Promise<string> {
  const response = await fetch('/api/attachments?name=speech.pcm', {
    method: 'POST',
    // 用 Blob 而不是直接给 Uint8Array：TS 的 BodyInit 只认 ArrayBuffer 支撑的视图，
    // 而 Blob 同时把 content-type 说清了（宿主按魔数嗅探，但先声明一遍没坏处）。
    body: new Blob([new Uint8Array(pcm)], { type: 'application/octet-stream' }),
    // 同源请求自带会话 Cookie，不需要额外头。
  })
  const body = (await response.json().catch(() => null)) as
    | { ok?: boolean; error?: string; attachment?: { url?: string } }
    | null
  if (!response.ok || body?.ok !== true || typeof body.attachment?.url !== 'string') {
    throw new Error(body?.error ?? `上传录音失败（${String(response.status)}）`)
  }
  return body.attachment.url
}
