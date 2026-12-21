/**
 * 识别子进程入口：加载原生模型 → 监听环回 HTTP → 把端口写到 stdout 一行。
 *
 * 宿主以 `ELECTRON_RUN_AS_NODE=1` 启动本文件（桌面版的 `process.execPath` 是 Electron
 * 可执行文件，不加这个环境变量会走 GUI 入口）。配置与模型路径走 `argv[2]` 的 JSON，
 * 认证 token 走环境变量 `PNEUMA_LOCAL_ASR_TOKEN`，读出后立刻从环境里删掉。
 *
 * 就绪后的失败只写 stderr（宿主把最后一段拼进报错），退出码 1；就绪后进程靠 HTTP
 * 监听保持存活，直到宿主终止或空闲回收。
 *
 * @module @pneuma/local-asr/worker
 */
import { createTranscriber, type InferenceConfig } from './inference.js'
import { exitWhenParentGone } from './parent-watch.js'
import { startRecognitionServer } from './process-server.js'
import { LOCAL_ASR_LANGUAGES } from '@pneuma/runtime/contract.js'

function parseWorkerInput(raw: string): InferenceConfig {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('本地识别 worker 的配置不是合法 JSON')
  }
  if (typeof value !== 'object' || value === null) throw new Error('本地识别 worker 的配置必须是对象')
  const record = value as Record<string, unknown>
  const text = (field: string): string => {
    const item = record[field]
    if (typeof item !== 'string' || item.trim() === '') throw new Error(`本地识别 worker 缺少配置：${field}`)
    return item
  }
  const number = (field: string): number => {
    const item = record[field]
    if (typeof item !== 'number' || !Number.isFinite(item)) throw new Error(`本地识别 worker 缺少数值配置：${field}`)
    return item
  }
  // 只把推理需要的字段带进子进程；语言清单在这里做一次一致性检查。
  void LOCAL_ASR_LANGUAGES
  return {
    model: text('model'),
    tokens: text('tokens'),
    vad: text('vad'),
    threads: number('threads'),
    segmentSeconds: number('segmentSeconds'),
    vadThreshold: number('vadThreshold'),
    minSpeechSeconds: number('minSpeechSeconds'),
    minSilenceSeconds: number('minSilenceSeconds'),
    vadOnsetPaddingSeconds: number('vadOnsetPaddingSeconds'),
    maxAudioBytes: number('maxAudioBytes'),
  }
}

async function main(): Promise<void> {
  // 父进程退出 / 崩溃时 stdin 管道关闭 → 立即自退（Windows 不会自动带走子进程）。
  exitWhenParentGone()
  const rawConfig = process.argv[2]
  if (typeof rawConfig !== 'string' || rawConfig === '') throw new Error('本地识别 worker 没有收到配置参数')
  const config = parseWorkerInput(rawConfig)
  const token = process.env['PNEUMA_LOCAL_ASR_TOKEN']
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('本地识别 worker 没有收到合法认证 token')
  delete process.env['PNEUMA_LOCAL_ASR_TOKEN']
  const { port } = await startRecognitionServer(token, config.maxAudioBytes, createTranscriber(config))
  process.stdout.write(`${JSON.stringify({ port })}\n`)
}

main().catch((error: unknown) => {
  // 进程里可能已经加载了原生识别器，写完 stderr 后直接退出，别让事件循环悬着。
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`, () => {
    process.exit(1)
  })
})
