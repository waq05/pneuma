/**
 * OCR 引擎的公共契约：接口、注册表、回落执行器，以及「一张图能不能读」的统一校验。
 *
 * 三个内置引擎各自一个文件（`engines/vision.ts` / `engines/windows.ts` /
 * `engines/cloud-aliyun.ts`），第三方插件可以用 `ctx.get('ocr')` 拿注册表再注册新引擎。
 *
 * 回落链的口径（设计 §7）：默认引擎 → 配置的回落顺序；某个引擎 `available()` 为假或
 * 识别失败就落到下一个，每次回落发一条 `dsc/notice` 说明原因；全部不可用抛错，
 * 文案指出去设置里配哪一项。
 *
 * 读图校验放在这里而不是各引擎里：上限与魔数只有一份口径，三个引擎不会各判一套。
 * 路径护栏（`readBlockReason` / `noteRead`）在工具层做——那是「哪些路径不许进对话」的
 * 唯一判定，引擎不该另写一份名单。
 *
 * @module @pneuma/ocr/engines
 */
import { promises as fs } from 'node:fs'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { parseEngineList } from './config.js'

/** OCR 输入：图片绝对路径 + 实际 MIME（工具层校验过）+ 语言。 */
export interface OcrInput {
  imagePath: string
  mime: string
  lang?: string
}

/** 一次识别结果（引擎自己填 id 与耗时）。 */
export interface OcrResult {
  text: string
  engine: string
  ms: number
}

/** 识别调用能拿到的上下文：只有取消信号，引擎不该碰别的东西。 */
export interface OcrCallContext {
  signal: AbortSignal
}

/** 一个 OCR 引擎。`available()` 只回答「现在能不能用」，不读图。 */
export interface OcrEngine {
  /** 引擎 id：设置页与工具参数 `engine` 用这个值。 */
  id: string
  /** 给人看的一行名字（设置页下拉、通知与工具回执都显示它）。 */
  label: string
  /** 当前环境可用吗（模型是否收图 / 系统有没有 OCR 语言包 / 云服务密钥齐不齐）。 */
  available(): Promise<boolean>
  /**
   * `available()` 为假时给人看的原因（可选）：设置页「测试」与回落通知用它，
   * 否则只能看到一句「不可用」。抛错由调用方兜成一句话。
   */
  unavailableReason?(): Promise<string>
  recognize(input: OcrInput, ctx: OcrCallContext): Promise<OcrResult>
}

/** 引擎注册表：内置引擎与第三方引擎共用这一份。 */
export interface EngineRegistry {
  /** 注册一个引擎；id 重复当场抛错（两个插件争一个 id 是装配错误）。返回退订函数。 */
  register(engine: OcrEngine): () => void
  /** 当前注册的引擎（注册顺序）。 */
  list(): OcrEngine[]
  /** 按 id 取；没有给 undefined。 */
  get(id: string): OcrEngine | undefined
  /** 清空（插件卸载时由 index.ts 调）。 */
  dispose(): void
}

/** 建一个空注册表。注册顺序决定 `list()` 的顺序，设置页下拉照它画。 */
export function createEngineRegistry(): EngineRegistry {
  const engines = new Map<string, OcrEngine>()
  return {
    register(engine) {
      if (engines.has(engine.id)) throw new Error(`OCR 引擎 id 重复：${engine.id}（已有同名引擎注册）`)
      engines.set(engine.id, engine)
      return () => {
        if (engines.get(engine.id) === engine) engines.delete(engine.id)
      }
    },
    list: () => [...engines.values()],
    get: (id) => engines.get(id),
    dispose: () => engines.clear(),
  }
}

/**
 * 拼回落链：默认引擎 → 配置的回落顺序（去重保序，空 id 丢掉）。
 *
 * @param defaultEngine - 默认引擎 id
 * @param fallbackOrder - 逗号分隔的回落顺序原文
 * @param requested - 工具参数里点名要的引擎；给了就排第一（它不可用仍按链回落）
 */
export function buildEngineChain(defaultEngine: string, fallbackOrder: string, requested?: string): string[] {
  const chain: string[] = []
  const push = (id: string | undefined): void => {
    const value = (id ?? '').trim().toLowerCase()
    if (value !== '' && !chain.includes(value)) chain.push(value)
  }
  push(requested)
  push(defaultEngine)
  for (const id of parseEngineList(fallbackOrder)) push(id)
  return chain
}

/** 一次回落的原因（进了通知，也进最终报错）。 */
export interface OcrSkippedEngine {
  engine: string
  label: string
  reason: string
}

/** 回落执行结果：谁识别的 + 之前跳过了谁。 */
export interface OcrRunOutcome {
  result: OcrResult
  /** 实际识别成功的引擎名字（工具回执里显示这一行）。 */
  label: string
  skipped: OcrSkippedEngine[]
}

/** 回落执行器的依赖。 */
export interface OcrRunOptions {
  registry: EngineRegistry
  /** 按序尝试的引擎 id（{@link buildEngineChain} 的结果）。 */
  chain: string[]
  input: OcrInput
  signal: AbortSignal
  /** 每次回落的原因（index.ts 接到 `ctx.emit('dsc/notice', …)`）。 */
  onNotice?: (text: string) => void
}

/** 引擎不可用原因：优先问引擎自己，问不出来（抛错）就折成一句话。 */
async function reasonOf(engine: OcrEngine): Promise<string> {
  if (engine.unavailableReason === undefined) return '当前环境下不可用（引擎没有说明原因）'
  try {
    return await engine.unavailableReason()
  } catch (error: unknown) {
    return `探测可用性失败：${errText(error)}`
  }
}

/**
 * 按链执行一次 OCR；失败/不可用就落到下一个。
 *
 * @throws 全部引擎都不可用时，错误文案列出每个引擎的原因与去哪配。
 */
export async function runOcrChain(options: OcrRunOptions): Promise<OcrRunOutcome> {
  const skipped: OcrSkippedEngine[] = []
  const notice = (text: string): void => options.onNotice?.(text)
  for (const id of options.chain) {
    if (options.signal.aborted) throw new Error('OCR 已取消（用户中断了这一轮）')
    const engine = options.registry.get(id)
    if (engine === undefined) {
      const reason = '这个引擎没有注册（插件没装或已停用）'
      skipped.push({ engine: id, label: id, reason })
      notice(`OCR 引擎「${id}」${reason}，改用下一个。`)
      continue
    }
    let usable = false
    try {
      usable = await engine.available()
    } catch (error: unknown) {
      const reason = `探测可用性失败：${errText(error)}`
      skipped.push({ engine: id, label: engine.label, reason })
      notice(`OCR 引擎「${engine.label}」${reason}，改用下一个。`)
      continue
    }
    if (!usable) {
      const reason = await reasonOf(engine)
      skipped.push({ engine: id, label: engine.label, reason })
      notice(`OCR 引擎「${engine.label}」这次不可用：${reason}；改用下一个。`)
      continue
    }
    try {
      const result = await engine.recognize(options.input, { signal: options.signal })
      return { result, label: engine.label, skipped }
    } catch (error: unknown) {
      if (options.signal.aborted) throw new Error('OCR 已取消（用户中断了这一轮）')
      const reason = errText(error)
      skipped.push({ engine: id, label: engine.label, reason })
      notice(`OCR 引擎「${engine.label}」识别失败：${reason}；改用下一个。`)
    }
  }
  const tried = skipped.map((item) => `${item.label}（${item.reason}）`).join('；')
  throw new Error(
    `OCR 没有可用的引擎${tried === '' ? '（回落链是空的）' : `，试过：${tried}`}。` +
      '到「设置 → OCR 识图」把默认引擎换成可用的（视觉模型要模型勾了图片输入；Windows 本地要装 OCR 语言包；' +
      '云服务要填好 AccessKeyId / AccessKeySecret），或改一改回落顺序。',
  )
}

/** 一张图进 OCR 的尺寸上限：与 `read_image` 同一条红线（6MB 原图 base64 后约 8MB）。 */
export const IMAGE_MAX_BYTES = 6 * 1024 * 1024

/** 认得的图片扩展名 → MIME（只收光栅格式：OCR 引擎不认 SVG）。 */
export const IMAGE_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

/** 按文件头魔数认类型；认不出给 null（不信扩展名）。 */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  return null
}

/** 读完并校验过的一张图。 */
export interface LoadedImage {
  bytes: Buffer
  mime: string
  size: number
  path: string
}

/**
 * 读一张图并校验：扩展名 → 上限 → 真实文件头。
 *
 * 校验口径照 `src/packages/tools-default/image-tool.ts`（同一份上限与扩展名清单），
 * 另加魔数判定——扩展名叫 .png 但内容不是 PNG 时当场拒，免得把错误一路带进引擎。
 * 错误文案是给用户看的，直接可以显示在工具卡上。
 */
export async function loadImageForOcr(imagePath: string): Promise<LoadedImage> {
  const extension = imagePath.slice(imagePath.lastIndexOf('.') + 1).toLowerCase()
  const declared = IMAGE_MIME[extension]
  if (declared === undefined) {
    throw new Error('ocr_image 只接受图片（png/jpg/jpeg/gif/webp/bmp）；文本文件请用 read 或 shell 读')
  }
  const stat = await fs.stat(imagePath)
  if (!stat.isFile()) throw new Error(`${imagePath} 不是普通文件`)
  if (stat.size > IMAGE_MAX_BYTES) {
    throw new Error(`这张图有 ${Math.round(stat.size / 1024 / 1024)}MB，超过 6MB 上限；先压缩或缩小再识别`)
  }
  const bytes = await fs.readFile(imagePath)
  const sniffed = sniffImageMime(bytes)
  if (sniffed === null) {
    throw new Error(`文件内容不是支持的图片（扩展名是 .${extension}，字节不像图片）；换一张图或重新导出试试`)
  }
  return { bytes, mime: sniffed, size: stat.size, path: imagePath }
}

/** 图片字节 → data URL（视觉模型的消息块用）。 */
export function dataUrlOf(mime: string, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString('base64')}`
}
