/**
 * 本地离线语音识别（local-asr）契约：模型准备状态、管理方法与转写结果。
 *
 * 模型文件（SenseVoiceSmall int8 + tokens + Silero VAD，约 230 MiB）不随应用分发，
 * 首次使用前由设置页按需下载并做大小 + SHA-256 校验；识别在独立子进程里用
 * sherpa-onnx 的 CPU 推理完成，宿主只负责模型管理与调度。
 *
 * @module dsc/contract/local-asr
 */

/** 本地识别支持的语言提示：auto = 自动识别（中英混合推荐），其余为 SenseVoice 支持的单语。 */
export type LocalAsrLanguage = 'auto' | 'zh' | 'en' | 'yue' | 'ja' | 'ko'

/** 本地识别支持的语言清单（顺序也是界面展示顺序）。 */
export const LOCAL_ASR_LANGUAGES: readonly LocalAsrLanguage[] = ['auto', 'zh', 'en', 'yue', 'ja', 'ko']

/** 本地模型标识（转写结果与日志里的 model 字段）。 */
export const LOCAL_ASR_MODEL_ID = 'sensevoice-small-int8'

/** 模型准备 / 运行状态机。 */
export type LocalAsrPhase =
  /** 激活时检查过磁盘，模型缺失。 */
  | 'unprepared'
  /** 正在检查缓存或准备资源。 */
  | 'checking'
  /** 正在下载模型文件。 */
  | 'downloading'
  /** 正在校验已下载文件。 */
  | 'verifying'
  /** 正在加载原生识别器（子进程启动）。 */
  | 'loading'
  /** 模型已校验且已加载，可以直接转写。 */
  | 'ready'
  /** 模型已校验，子进程尚未启动（空闲时自动回收后回到这里）。 */
  | 'standby'
  /** 用户取消了准备。 */
  | 'cancelled'
  /** 准备或运行失败；problem 里是给用户看的原因。 */
  | 'failed'

/** 准备步骤（界面用于显示进度文案）。 */
export type LocalAsrStep = 'check' | 'model' | 'tokens' | 'vad' | 'verify' | 'load'

/** 本地离线语音识别的状态视图（`localAsrStatus` / 设置面板轮询）。 */
export interface LocalAsrStatusView {
  /** 插件是否在运行（false = 插件停用时的占位状态）。 */
  pluginRunning: boolean
  phase: LocalAsrPhase
  /** 此刻能不能直接转写（ready 或 standby）。 */
  ready: boolean
  /** 是否有后台准备任务在跑（含下载 / 校验 / 加载）。 */
  preparing: boolean
  step?: LocalAsrStep
  /** 正在处理的资源文件名（下载进度用）。 */
  resource?: string
  completedBytes?: number
  totalBytes?: number
  /** 0–100 的整数进度（总大小已知且正在下载时给出）。 */
  percent?: number
  /** 模型缓存目录（SenseVoice 模型与 tokens）。 */
  modelDir: string
  /** 模型文件路径（已解析）。 */
  modelPath?: string
  /** Silero VAD 文件路径。 */
  vadPath?: string
  /** 支持的语言提示。 */
  languages: LocalAsrLanguage[]
  /** 可选的下载源（界面展示 / 手动切换用）。 */
  downloadSources: string[]
  /** 失败原因（phase=failed 或缺模型时的说明）。 */
  problem?: string
}

/** `localAsrPrepare` 的可选入参。 */
export interface LocalAsrPrepareInput {
  /** 指定下载源（必须是本插件声明的下载源之一）；省略 = 按探测结果自动选择并回退。 */
  downloadSource?: string
}

/** 一次本地转写请求（宿主内部服务用）。 */
export interface LocalAsrTranscribeRequest {
  /** 完整的 16kHz 单声道 16 位 PCM WAV 字节。 */
  audio: Uint8Array
  /** 语言提示；省略 = auto。 */
  language?: LocalAsrLanguage
}

/** 一次本地转写结果（宿主内部服务用）。 */
export interface LocalAsrTranscript {
  text: string
  /** 音频时长（秒）。 */
  audioSeconds: number
  /** 推理耗时（秒）。 */
  inferenceSeconds: number
}

declare module './snapshot.js' {
  interface DscRuntime {
    /** 读本地离线语音识别的准备状态（只读，不触发下载）。 */
    localAsrStatus(): Promise<LocalAsrStatusView>
    /** 开始准备模型（后台下载 + 校验；立即返回状态，进度靠轮询状态）。 */
    localAsrPrepare(input?: LocalAsrPrepareInput): Promise<LocalAsrStatusView>
    /** 取消正在进行的模型准备（幂等：没有准备任务时返回当前状态）。 */
    localAsrCancel(): Promise<LocalAsrStatusView>
  }
}
