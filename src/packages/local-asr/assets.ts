/**
 * 本地离线语音识别的模型资源清单（固定 revision + 大小 + SHA-256）。
 *
 * 与 DSH 的 `speech-to-text-sensevoice/runtime/assets.json` 同一组资源：SenseVoiceSmall
 * int8 量化 ONNX 模型（约 228 MiB，中文 / 英文 / 粤语 / 日语 / 韩语）、tokens 与 Silero
 * VAD。默认下载源用 hf-mirror（国内可达），失败时按配置顺序回退 Hugging Face。
 *
 * @module @pneuma/local-asr/assets
 */
import type { LocalAsrStep } from '@pneuma/runtime/contract.js'

/** 一个可下载并校验的模型文件。 */
export interface LocalAsrAsset {
  /** 落盘文件名。 */
  readonly name: string
  /** 上游固定 revision 的原始 URL（下载时会按下载源替换 origin，保留 path）。 */
  readonly url: string
  /** 期望字节数。 */
  readonly bytes: number
  /** 期望 SHA-256（小写十六进制）。 */
  readonly sha256: string
  /** 所属准备步骤（进度文案按它显示）。 */
  readonly step: Extract<LocalAsrStep, 'model' | 'tokens' | 'vad'>
}

/** 固定版本的 SenseVoiceSmall int8 模型。 */
export const SENSEVOICE_MODEL: LocalAsrAsset = {
  name: 'model.int8.onnx',
  url: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.int8.onnx',
  bytes: 239_233_841,
  sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
  step: 'model',
}

/** SenseVoice 词表。 */
export const SENSEVOICE_TOKENS: LocalAsrAsset = {
  name: 'tokens.txt',
  url: 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt',
  bytes: 315_894,
  sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  step: 'tokens',
}

/** Silero VAD（把长录音切成语音片段，避免整段送进识别器）。 */
export const SILERO_VAD: LocalAsrAsset = {
  name: 'silero_vad.onnx',
  url: 'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad.onnx',
  bytes: 1_807_522,
  sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28',
  step: 'vad',
}

/** 模型目录里的一套文件（模型 + tokens）。 */
export const SENSEVOICE_ASSETS: readonly LocalAsrAsset[] = [SENSEVOICE_MODEL, SENSEVOICE_TOKENS]

/** 全部受管资源（按下载顺序排列）。 */
export const MANAGED_ASSETS: readonly LocalAsrAsset[] = [SENSEVOICE_MODEL, SENSEVOICE_TOKENS, SILERO_VAD]

/** 首次下载总字节数（约 230 MiB），界面用来提示所需空间。 */
export const LOCAL_ASR_TOTAL_BYTES = MANAGED_ASSETS.reduce((sum, asset) => sum + asset.bytes, 0)
