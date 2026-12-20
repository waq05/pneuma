/**
 * CPU SenseVoice 推理与 Silero 分段（只在识别子进程里运行）。
 *
 * 与 DSH 的 `speech-to-text-sensevoice/inference.ts` 同一条实现：
 * - SenseVoiceSmall int8 ONNX（`OfflineRecognizer`）用 CPU 推理；
 * - Silero VAD 按 512 采样窗口切段，段间静音 / 最短语音 / 最长段可控；
 * - 冷启动的第一段 VAD 会晚报起点，用 `vadOnsetPaddingSeconds` 从原始音频回填起音；
 * - Electron 的 V8 memory cage 要求原生缓冲区可写，`front(false)` 拿复制过的样本。
 *
 * @module @pneuma/local-asr/inference
 */
import { createRequire } from 'node:module'
import { LocalAsrInputError, validateInput } from './input.js'

/** worker 启动时的完整配置（含已校验的模型路径）。 */
export interface InferenceConfig {
  model: string
  tokens: string
  vad: string
  threads: number
  segmentSeconds: number
  vadThreshold: number
  minSpeechSeconds: number
  minSilenceSeconds: number
  vadOnsetPaddingSeconds: number
  maxAudioBytes: number
}

/** 一次推理的返回值（与 DSH 的 Transcript 同形）。 */
export interface InferenceTranscript {
  text: string
  audioSeconds: number
  inferenceSeconds: number
}

interface NativeStream {
  acceptWaveform(audio: { samples: Float32Array; sampleRate: number }): void
}

interface NativeRecognizer {
  createStream(): NativeStream
  setConfig(config: object): void
  decode(stream: NativeStream): void
  getResult(stream: NativeStream): { text: string }
}

interface NativeDetector {
  acceptWaveform(samples: Float32Array): void
  isEmpty(): boolean
  front(externalBuffer: false): { start: number; samples: Float32Array }
  pop(): void
  reset(): void
  flush(): void
}

interface SherpaModule {
  OfflineRecognizer: new (config: object) => NativeRecognizer
  Vad: new (config: object, bufferSeconds: number) => NativeDetector
}

/**
 * 加载一对原生模型，返回同步推理函数。
 *
 * @param config - 已校验的 ONNX 路径与推理 / VAD 参数
 * @returns `(wavBytes, language) => transcript`；坏输入抛 LocalAsrInputError
 */
export function createTranscriber(
  config: InferenceConfig,
): (audio: Uint8Array, language: string) => InferenceTranscript {
  // sherpa-onnx-node 是 CommonJS Node-API 绑定，没有类型声明。
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as SherpaModule
  const nativeConfig = {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: config.model, language: 'auto', useInverseTextNormalization: 1 },
      tokens: config.tokens,
      numThreads: config.threads,
      provider: 'cpu',
      debug: 0,
    },
  }
  const recognizer = new sherpa.OfflineRecognizer(nativeConfig)
  const detector = new sherpa.Vad(
    {
      sileroVad: {
        model: config.vad,
        threshold: config.vadThreshold,
        minSilenceDuration: config.minSilenceSeconds,
        minSpeechDuration: config.minSpeechSeconds,
        maxSpeechDuration: config.segmentSeconds,
        windowSize: 512,
      },
      sampleRate: 16000,
      numThreads: config.threads,
      provider: 'cpu',
      debug: 0,
    },
    config.segmentSeconds + config.minSilenceSeconds + 1,
  )
  return (audio, language) => {
    const wave = validateInput(audio, language, config.maxAudioBytes)
    const view = new DataView(audio.buffer, audio.byteOffset + wave.dataOffset, wave.dataLength)
    const samples = Float32Array.from({ length: wave.dataLength / 2 }, (_, index) =>
      view.getInt16(index * 2, true) / 32768,
    )
    nativeConfig.modelConfig.senseVoice.language = language
    recognizer.setConfig(nativeConfig)
    detector.reset()
    const started = performance.now()
    const texts: string[] = []
    const onsetPadding = Math.round(config.vadOnsetPaddingSeconds * 16000)
    let isFirstSegment = true
    const drain = (): void => {
      while (!detector.isEmpty()) {
        // Electron 的 V8 memory cage 要求复制原生缓冲区（包括 VAD 输出）。
        const segment = detector.front(false)
        let speech = segment.samples
        if (isFirstSegment) {
          isFirstSegment = false
          const from = Math.max(0, segment.start - onsetPadding)
          if (from < segment.start) {
            const restored = new Float32Array(segment.start - from + speech.length)
            restored.set(samples.subarray(from, segment.start))
            restored.set(speech, segment.start - from)
            speech = restored
          }
        }
        const stream = recognizer.createStream()
        stream.acceptWaveform({ sampleRate: 16000, samples: speech })
        recognizer.decode(stream)
        texts.push(recognizer.getResult(stream).text.trim())
        detector.pop()
      }
    }
    for (let offset = 0; offset < samples.length; offset += 512) {
      detector.acceptWaveform(samples.subarray(offset, offset + 512))
      drain()
    }
    detector.flush()
    drain()
    return {
      text: texts.filter(Boolean).join(' ').trim(),
      audioSeconds: wave.durationSeconds,
      inferenceSeconds: (performance.now() - started) / 1000,
    }
  }
}

export { LocalAsrInputError }
