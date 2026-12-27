/**
 * 识别子进程的环回 HTTP 传输（一次只跑一个同步推理）。
 *
 * 只监听 127.0.0.1 的随机端口，请求必须带宿主传入的 Bearer token（长度与内容都比较，
 * 用 `timingSafeEqual` 防计时侧信道）。模型加载完成后主进程才打印端口，保证「就绪」的
 * 请求打进来时识别器已经可用。响应体很小，解析前先做上限检查。
 *
 * @module @pneuma/local-asr/process-server
 */
import { timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { LocalAsrInputError } from './input.js'
import type { InferenceTranscript } from './inference.js'

/** 转写函数签名（测试可注入假实现）。 */
export type TranscribeFn = (audio: Uint8Array, language: string) => InferenceTranscript

/**
 * 启动认证的环回识别服务。
 *
 * @param token - 每个 worker 随机的认证 secret
 * @param maxAudioBytes - 保留的请求体字节上限
 * @param transcribe - 当前进程独占的同步推理函数
 */
export async function startRecognitionServer(
  token: string,
  maxAudioBytes: number,
  transcribe: TranscribeFn,
): Promise<{ server: Server; port: number }> {
  const expected = Buffer.from(`Bearer ${token}`)
  const server = createServer((request, response) => {
    const reply = (status: number, value: object): void => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    }
    const authorization = Buffer.from(request.headers.authorization ?? '')
    if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
      request.resume()
      reply(401, { error: 'Unauthorized' })
      return
    }
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method !== 'POST' || url.pathname !== '/transcribe') {
      request.resume()
      reply(404, { error: 'Unknown endpoint' })
      return
    }
    const length = Number(request.headers['content-length'])
    if (!Number.isSafeInteger(length) || length < 44 || length > maxAudioBytes) {
      request.resume()
      reply(413, { error: 'Invalid speech audio size', code: 'invalid-input' })
      return
    }
    void (async () => {
      try {
        const chunks: Buffer[] = []
        let received = 0
        for await (const chunk of request) {
          const bytes = chunk as Buffer
          received += bytes.length
          if (received > maxAudioBytes) {
            reply(413, { error: 'Invalid speech audio size', code: 'invalid-input' })
            return
          }
          chunks.push(bytes)
        }
        if (received !== length) {
          reply(400, { error: 'Incomplete speech audio', code: 'invalid-input' })
          return
        }
        const language = url.searchParams.get('language') ?? 'auto'
        reply(200, transcribe(Buffer.concat(chunks), language))
      } catch (error) {
        const input = error instanceof LocalAsrInputError
        reply(input ? 400 : 500, {
          error: error instanceof Error ? error.message : String(error),
          ...(input ? { code: 'invalid-input' } : {}),
        })
      }
    })()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address() as { port: number }
  return { server, port: address.port }
}
