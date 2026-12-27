/**
 * 语音输入的对外契约：批量转写（一次请求）+ 实时流式识别（开始 / 送块 / 结束 / 取消）。
 *
 * 分工写在签名里：**页面负责录音，宿主负责转写**。所以这里没有「开始录音」这类方法——
 * 麦克风只在浏览器语境里存在（桌面窗口、本机浏览器、手机壳都是同一份网页），而宿主要做的
 * 只是把音频换成文字。
 *
 * 两条路：`voiceTranscribe` 是批量（录完整段 → 一次请求 → 最终文本）；`voiceStart` +
 * `voiceAudio` + `voiceFinish` 是实时（见 {@link VoiceStreamEvent}，宿主把中间结果经
 * 界面事件 `voice` 推回来）。界面按 `surfaces.voice.realtime` 选走哪条——实时通道配好时
 * 走实时，否则走批量（DeepSeek / OpenAI 兼容）。
 *
 * `requestId` 由页面生成（uuid），取消与结果都按它对齐：分屏里两个输入框同时录音时，
 * 各收各的结果，不会串。
 *
 * @module dsc/contract/voice
 */
import type { VoiceErrorCode } from '../core/voice.js'

/** 一次转写请求。 */
export interface VoiceTranscribeInput {
  /**
   * 录音在附件仓库里的引用（`/api/attachments/<sha>`）。
   *
   * 为什么走附件而不是把字节塞进 invoke 的实参：界面通道是 JSON，几 MB 的 PCM 转 base64
   * 既多占三分之一体积、又要多一次全量解析；附件口本来就是收裸字节的（`POST /api/attachments`）。
   */
  audioRef: string
  /** 识别语言；省略 = 跟随设置（`auto` 时按界面语言）。 */
  language?: 'zh' | 'en'
  /**
   * 音频是**裸 PCM** 时的采样格式；给了就把字节当成 PCM、由宿主补 44 字节 WAV 头。
   *
   * 为什么要这个字段：WAV 头只有一处实现（`core/voice.ts` 的 `buildWavHeader`，有探针逐字节
   * 钉住），页面就不必再写一遍——两份实现里错一份，端点会报「不支持的格式」，而本地听着
   * 完全正常。
   */
  format?: { sampleRate: number; channels: number }
  /** 取消票据：页面生成的 uuid，`voiceCancel` 按它撤。 */
  requestId: string
}

/** 转写结果。**只有最终文本**：批量识别没有中间态（实时通道走 `voiceStart` 那一套）。 */
export interface VoiceTranscribeView {
  text: string
  /** 这次识别花了多久（毫秒）：界面用它决定要不要给一句「有点慢」的提示。 */
  durationMs: number
  /** 实际用到的通道（`deepseek` / `openai` / `local`）与模型名（界面在设置页回显 / 排错时看它）。 */
  provider: string
  model: string
}

/** 开始一次实时识别。 */
export interface VoiceStartInput {
  /** 票据：页面生成的 uuid；实时事件、结束、取消都按它对齐。 */
  requestId: string
  /** 识别语言；省略 = 跟随设置（`auto` 时按界面语言）。 */
  language?: 'zh' | 'en'
}

/**
 * 一个实时音频块：16kHz 单声道 PCM16LE 的 base64。
 *
 * 为什么用 base64：界面通道（`POST /api/invoke`）是 JSON，带不了二进制；每块 100ms
 * 只有 3200 字节（base64 后约 4.3KB），本地网卡上按 10Hz 送没有压力。
 */
export interface VoiceAudioInput {
  requestId: string
  chunk: string
}

/**
 * 宿主 → 页面的实时识别事件（SSE `event: voice`）。
 *
 * `partial` 是**当前已识别文本的完整快照**（整段替换，不是增量）——服务端每次回的是
 * 全量文本，界面拿它整段替换输入框里的语音文字；`final` 是最终文本（可能为空串）。
 */
export type VoiceStreamEvent =
  | { requestId: string; type: 'started' }
  | { requestId: string; type: 'partial'; text: string }
  | { requestId: string; type: 'final'; text: string }
  | { requestId: string; type: 'error'; code: VoiceErrorCode; message: string }

/**
 * 语音输入这一片界面投影（`surfaces.voice`）。
 *
 * 界面要靠它决定三件事：麦克风钮**画不画**（用不了就不画，而不是画出来点了才报错）、
 * 录到多久自动停（`maxSeconds`）、录的时候用哪个麦克风（`device`）。三者都是宿主知道、
 * 页面猜不出来的。
 */
export interface VoiceSurface {
  /**
   * **此刻能不能发请求**，不是「配置文件写过没」。
   *
   * `deepseek` 通道有 `DEEPSEEK_API_KEY` 就算能用（用户什么都不配也可以），`openai` 通道
   * 才要求写 `voice:` 段且端点解析得出来。
   */
  configured: boolean
  /** 单次录音上限（秒）：到点自动停止并照常识别。 */
  maxSeconds: number
  /**
   * 设置里选中的麦克风设备名（`MediaDeviceInfo.label`）；空串 = 系统默认输入。
   *
   * 为什么给名字而不是 `deviceId`：deviceId 由浏览器按 origin 派生，而界面服务的端口每次
   * 启动都不同，origin 一变 deviceId 就失效；设备名跨 origin 稳定。页面拿到名字后自己
   * 枚举、自己匹配出 deviceId（匹配不到就回落系统默认）。
   */
  device: string
  /**
   * 实时流式识别可用吗：true = 走 `voiceStart` / `voiceAudio` / `voiceFinish` 并收
   * `event: voice`；false / 缺席 = 走批量 `voiceTranscribe`（老宿主没有这个字段，按批量）。
   */
  realtime?: boolean
}

declare module './snapshot.js' {
  interface DscRuntime {
    /**
     * 转写一段录音。
     *
     * 失败时抛错，错误信息是给用户看的一句话（宿主侧中文原文，已按「网络 / 密钥 / 太短 /
     * 没听清」等分好类）。界面据此在输入框下面显示那一行，**不解析错误码**。
     */
    voiceTranscribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeView>
    /**
     * 开始一次实时识别：宿主连上实时 ASR 服务，之后每块音频用 `voiceAudio` 送，
     * 结束时 `voiceFinish`；中间结果从界面事件 `voice` 回来（{@link VoiceStreamEvent}）。
     */
    voiceStart(input: VoiceStartInput): Promise<void>
    /** 送一个实时音频块（16kHz 单声道 PCM16LE，base64）。连接的建立与排队由宿主负责。 */
    voiceAudio(input: VoiceAudioInput): Promise<void>
    /** 结束实时识别：宿主发完尾包后等服务端给出最终文本（经 `voice` 事件的 `final`）。 */
    voiceFinish(requestId: string): Promise<void>
    /** 撤掉一次正在进行的转写或实时识别；不认识票据返回 false（已经结束的也算不认识）。 */
    voiceCancel(requestId: string): Promise<boolean>
  }
}
