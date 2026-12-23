/**
 * voice 插件：把麦克风录到的音频换成文字，交给输入框直接显示。
 *
 * ## 它做什么、不做什么
 *
 * 做（批量）：收下界面递来的音频引用（`/api/attachments/<sha>`）→ 读附件字节 → 按配置的
 * 通道发一次转写请求 → 把文本交回去。带取消票据，用户按住 Escape 时当场收摊。
 *
 * 做（实时）：`startRealtime` 在宿主侧建一个到火山引擎大模型流式语音识别的 WebSocket；
 * 页面每个 100ms 的 PCM 块经 `sendRealtime` 排队/转发，服务端回的全量文本经 `dsc/voice-event`
 * 推给界面（`partial` / `final` / `error`）；`finishRealtime` 发尾包、等最终结果。
 *
 * 不做：**不认识麦克风**。采集在页面里（`getUserMedia` + AudioWorklet），这里只处理已经
 * 落成附件或已经送来的字节。这样宿主不必碰设备权限，手机壳也能共用同一条链路。
 *
 * 不做：**不记识别文本**。日志里只有分类与耗时——音频和转写结果都不落盘，落盘的只有
 * 用户最后发出去的那句话（会话 jsonl 本来就记这个）。
 *
 * ## 四条通道
 *
 * - `deepseek`（缺省）：DeepSeek 官方 `POST /v1/tools/asr`。端点与密钥借 `config.yaml`
 *   里 `deepseek` 端点那一份——**用户不需要为语音再配一遍**，有聊天用的 key 就能听写。
 * - `openai`：任意 OpenAI 兼容端点。需要用户显式写 `voice:` 段（端点 + 模型名）。
 * - `volcengine`：火山引擎大模型实时识别（WebSocket）。需要显式写火山凭据；说话时实时出字，
 *   由宿主直接连火山（不依赖 zcode-server）。
 * - `local`：本地离线 SenseVoice（local-asr 插件的 `localAsr` 服务）。不需要凭据、不联网；
 *   模型未下载时该通道不可用（界面不画麦克风钮，设置页提示去下载）。
 *
 * 为什么缺省是前者：跟 DSH 的云端模式是同一条接口、同一个计费口子，且零额外注册。
 * 后三者留着给「端点已经换到别家」「要实时出字」或「要离线隐私」的人。
 *
 * @module dsc/plugins/voice
 */
import { readFile } from 'node:fs/promises'
import type { Plugin } from '@deepseek-ai/cordis'
import { attachmentStore, parseAttachmentUrl } from '@pneuma/runtime/core/attachments.js'
import { readConfig, resolveCredentialRef } from '@pneuma/runtime/core/config.js'
import { buildWavHeader, normalizeTranscript, VOICE_DEEPSEEK_MAX_SECONDS, VOICE_VOLCENGINE_RESOURCE_ID, type VoiceErrorCode } from '@pneuma/runtime/core/voice.js'
import { LOCAL_ASR_MODEL_ID } from '@pneuma/runtime/contract.js'
import type {
  VoiceAudioInput,
  VoiceStartInput,
  VoiceStreamEvent,
  VoiceSurface,
  VoiceTranscribeInput,
  VoiceTranscribeView,
} from '@pneuma/runtime/contract.js'
import type { VoiceService } from '@pneuma/runtime/services/types.js'
import {
  DEEPSEEK_BASE_URL,
  DEEPSEEK_CREDENTIAL,
  DEFAULT_VOICE_CONFIG,
  resolveVoiceConfig,
  voiceReady,
  volcengineAuthReady,
  type VoiceConfig,
} from './config.js'
import { VoiceEngineError, transcribeAudio, voiceFailure } from './engine.js'
import { createVoiceSection } from './settings.js'
import type { VolcengineAuth, VolcengineRealtimeSession } from './volcengine.js'

/** 实时语音模块懒加载期间先到的 start：音频块、尾包都先记在这里，等 import 完再回放。 */
interface PendingRealtimeStart {
  auth: VolcengineAuth
  requestId: string
  startedAt: number
  chunks: Buffer[]
  finished: boolean
}

export const voicePlugin: Plugin.Object = {
  name: 'voice',
  inject: ['surfaces', 'settings'],
  provide: 'voice',
  apply(ctx, config) {
    /** 正在跑的转写：requestId → 取消控制器。同一时刻可以有多条（分屏的两个输入框）。 */
    const running = new Map<string, AbortController>()
    /** 正在跑的实时识别会话：requestId → 会话。结束后从表里摘掉，迟到的音频块直接丢弃。 */
    const streams = new Map<string, VolcengineRealtimeSession>()
    /** 懒加载 import 尚未完成的实时会话（requestId → 待回放的缓冲）。 */
    const pendingStarts = new Map<string, PendingRealtimeStart>()
    let volcengineModule: Promise<typeof import('./volcengine.js')> | null = null
    const loadVolcengine = (): Promise<typeof import('./volcengine.js')> =>
      (volcengineModule ??= import('./volcengine.js').catch((error: unknown) => {
        // 首次加载失败不能把 rejected Promise 永久缓存，否则后续实时语音都起不来。
        volcengineModule = null
        throw error
      }))

    /**
     * DeepSeek 通道的端点。
     *
     * 借 `config.yaml` 里 `deepseek` 端点那一份：`baseURL` 与 `apiKeyEnv` 都由那儿来，
     * 这样用户换了私有化部署或改了凭据名，语音跟着一起变，不需要第二处配置。
     * 端点在配置里不存在时兜底官方 origin + `DEEPSEEK_API_KEY`。
     */
    const resolveDeepSeekEndpoint = (): { baseUrl: string; apiKey: string } => {
      const core = readConfig()
      const provider = core.providers['deepseek']
      if (provider !== undefined && provider.apiKey.trim() !== '') {
        return { baseUrl: provider.baseUrl, apiKey: provider.apiKey }
      }
      const apiKey = resolveCredentialRef(DEEPSEEK_CREDENTIAL)
      if (apiKey === '') {
        throw voiceFailure(
          'unconfigured',
          '尚未配置 DeepSeek API key：请在 config.yaml 的 deepseek 端点中配置 DEEPSEEK_API_KEY。',
        )
      }
      return { baseUrl: DEEPSEEK_BASE_URL, apiKey }
    }

    /**
     * 找到 `openai` 通道这次要用的端点。
     *
     * 密钥与 baseUrl 都来自 `config.yaml` 的 `providers.<name>`（就是你聊天在用的那份配置），
     * 所以这个通道不需要第二套凭据。缺哪一项就报哪一项，不含糊。
     */
    const resolveOpenAiEndpoint = (configProvider: string): { baseUrl: string; apiKey: string; provider: string } => {
      const core = readConfig()
      const name = configProvider === '' ? core.defaultProvider : configProvider
      const provider = core.providers[name]
      if (provider === undefined) {
        throw voiceFailure('unconfigured', `config.yaml 中没有端点 ${name === '' ? '（默认端点也未配置）' : name}`)
      }
      if (provider.apiKey.trim() === '') {
        throw voiceFailure('unauthorized', `端点 ${name} 还没有配 API key`)
      }
      return { baseUrl: provider.baseUrl, apiKey: provider.apiKey, provider: name }
    }

    /**
     * 火山实时通道的凭据：新版控制台 `apiKey` 优先，旧版是 `appId` + `accessToken`。
     *
     * 资源 id 统一在配置归一里补齐（空串回落 `volc.bigasr.sauc.duration`），这里只做兜底。
     */
    const resolveVolcengineAuth = (settings: VoiceConfig): VolcengineAuth => {
      if (!volcengineAuthReady(settings)) {
        throw voiceFailure(
          'unconfigured',
          '尚未配置火山实时语音识别凭据：请在「设置 → 语音输入」中填写 App ID 与 Access Token（或 API Key）。',
        )
      }
      return {
        appId: settings.appId,
        accessToken: settings.accessToken,
        apiKey: settings.apiKey,
        resourceId: settings.resourceId || VOICE_VOLCENGINE_RESOURCE_ID,
      }
    }

    /**
     * 这份配置此刻能不能发请求（界面画不画麦克风钮就看它）。
     *
     * 比 `configured` 严一档：`deepseek` 通道只要有 key 就算能用（用户什么都没配也可以），
     * `openai` 通道还要端点真能解析出来——否则画出来的钮点下去只会报错。
     */
    const usable = (settings: VoiceConfig): boolean => {
      if (settings.channel === 'deepseek') {
        try {
          resolveDeepSeekEndpoint()
          return true
        } catch {
          return false
        }
      }
      if (settings.channel === 'volcengine') return volcengineAuthReady(settings)
      if (settings.channel === 'local') return ctx.get('localAsr')?.ready() === true
      if (!voiceReady(settings, () => true)) return false
      try {
        resolveOpenAiEndpoint(settings.provider)
        return true
      } catch {
        return false
      }
    }

    /** 把一条实时识别事件推给界面（SSE `event: voice`）；发射失败不该拖垮会话。 */
    const emitVoiceEvent = (event: VoiceStreamEvent): void => {
      try {
        ctx.emit('dsc/voice-event', event)
      } catch (error) {
        ctx.logger.warn(
          `voice event emit failed request=${event.requestId} type=${event.type}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    const service: VoiceService = {
      async transcribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeView> {
        const settings = resolveVoiceConfig(config)
        if (settings.channel === 'volcengine') {
          throw voiceFailure('unconfigured', '当前选中的是实时识别通道，请使用实时语音输入。')
        }

        // 音频引用 → 附件仓库里的字节。认不出引用形状就是调用方传错了，明确说。
        const sha = parseAttachmentUrl(input.audioRef)
        if (sha === null) throw voiceFailure('failed', `不是合法的音频引用：${input.audioRef.slice(0, 60)}`)
        const store = attachmentStore()
        if (!store.has(sha)) throw voiceFailure('failed', '这段录音已经不在了，请重新录一次')
        const audio = await readFile(store.pathOf(sha))
        if (audio.length === 0) throw voiceFailure('audio_too_short')
        // 裸 PCM 的话在这里补 WAV 头：全仓库只有这一处拼头（core/voice.ts 的 buildWavHeader）。
        const wav =
          input.format === undefined
            ? audio
            : Buffer.concat([Buffer.from(buildWavHeader(audio.length)), audio])

        const controller = new AbortController()
        running.set(input.requestId, controller)
        const startedAt = Date.now()
        try {
          // 本地离线通道：不走网络、不需要端点和凭据，直接交给 local-asr 插件。
          if (settings.channel === 'local') {
            const local = ctx.get('localAsr')
            if (local === undefined) {
              throw new VoiceEngineError('unconfigured', '本地语音识别插件未启用，请到插件中心启用')
            }
            if (!local.ready()) {
              throw new VoiceEngineError(
                'unconfigured',
                '本地离线语音识别模型未就绪：请到「设置 → 语音输入 → 本地语音识别」下载模型',
              )
            }
            const language =
              input.language === undefined
                ? settings.language === 'auto'
                  ? 'auto'
                  : settings.language
                : input.language
            let result: { text: string }
            try {
              result = await local.transcribe({ audio: wav, language }, controller.signal)
            } catch (error) {
              if (error instanceof VoiceEngineError) throw error
              const detail = error instanceof Error ? error.message : String(error)
              const localCode =
                typeof (error as { code?: unknown }).code === 'string'
                  ? (error as { code: string }).code
                  : ''
              const code: VoiceErrorCode =
                localCode === 'invalid_audio'
                  ? 'invalid_audio'
                  : localCode === 'timeout'
                    ? 'timeout'
                    : localCode === 'unavailable'
                      ? 'unconfigured'
                      : detail.includes('排队已满')
                        ? 'rate_limited'
                        : 'failed'
              throw new VoiceEngineError(code, detail)
            }
            const normalized = normalizeTranscript(result.text)
            if (normalized.empty) throw voiceFailure('no_speech')
            const durationMs = Date.now() - startedAt
            ctx.logger.info(
              `voice transcribe channel=local bytes=${String(audio.length)} chars=${String(normalized.text.length)} ms=${String(durationMs)}`,
            )
            return {
              text: normalized.text,
              durationMs,
              provider: 'local',
              model: LOCAL_ASR_MODEL_ID,
            }
          }

          // 语言提示只在 openai 通道生效：DeepSeek 的服务自动判断，发过去也是被忽略。
          const language =
            input.language === undefined
              ? settings.language === 'auto'
                ? undefined
                : settings.language
              : input.language
          const endpoint =
            settings.channel === 'deepseek' ? resolveDeepSeekEndpoint() : resolveOpenAiEndpoint(settings.provider)
          const model = settings.channel === 'deepseek' ? '' : settings.model
          const result = await transcribeAudio({
            channel: settings.channel,
            baseUrl: endpoint.baseUrl,
            apiKey: endpoint.apiKey,
            model,
            ...(language === undefined || settings.channel === 'deepseek' ? {} : { language }),
            audio: wav,
            signal: controller.signal,
          })
          const durationMs = Date.now() - startedAt
          // 日志只有长度与耗时：**不记识别出的文字**（用户说的是私事）。
          ctx.logger.info(
            `voice transcribe channel=${settings.channel} endpoint=${endpoint.baseUrl} bytes=${String(audio.length)} chars=${String(result.text.length)} ms=${String(durationMs)}`,
          )
          return {
            text: result.text,
            durationMs,
            provider: settings.channel === 'deepseek' ? 'deepseek' : 'openai',
            model,
          }
        } catch (error) {
          const code = error instanceof VoiceEngineError ? error.code : 'failed'
          ctx.logger.warn(
            `voice transcribe failed channel=${settings.channel} bytes=${String(audio.length)} code=${code} ms=${String(Date.now() - startedAt)}`,
          )
          throw error
        } finally {
          running.delete(input.requestId)
        }
      },

      async startRealtime(input: VoiceStartInput): Promise<void> {
        const settings = resolveVoiceConfig(config)
        if (settings.channel !== 'volcengine') {
          throw voiceFailure('unconfigured', '当前通道不支持实时语音识别：请在「设置 → 语音输入」中选择「火山引擎实时识别」。')
        }
        const auth = resolveVolcengineAuth(settings)
        const previous = streams.get(input.requestId)
        if (previous !== undefined) previous.abort()
        const startedAt = Date.now()
        const requestId = input.requestId
        // 火山实时链路按需加载：`volcengine.js` 顶层会拉起 `ws`（CJS），多数会话不用实时语音。
        // import 完成前先把这次 start 记成 pending：并发到达的音频 / finish / cancel 会按
        // requestId 缓冲或取消，等模块就绪再统一回放，不能静默丢掉。
        const pending: PendingRealtimeStart = { auth, requestId, startedAt, chunks: [], finished: false }
        pendingStarts.set(requestId, pending)
        let VolcengineRealtimeSession: typeof import('./volcengine.js').VolcengineRealtimeSession
        try {
          ;({ VolcengineRealtimeSession } = await loadVolcengine())
        } catch (error) {
          if (pendingStarts.get(requestId) === pending) pendingStarts.delete(requestId)
          throw error
        }
        // import 期间被 cancel 或被同一 requestId 的新 start 顶掉：不再建会话。
        if (pendingStarts.get(requestId) !== pending) return
        pendingStarts.delete(requestId)
        let session: VolcengineRealtimeSession | null = null
        const isCurrent = (): boolean => session !== null && streams.get(requestId) === session
        session = new VolcengineRealtimeSession({
          auth,
          requestId,
          onStarted: () => {
            if (!isCurrent()) return
            ctx.logger.info(`voice stream started request=${requestId}`)
            emitVoiceEvent({ requestId, type: 'started' })
          },
          onPartial: (text) => {
            if (!isCurrent()) return
            emitVoiceEvent({ requestId, type: 'partial', text })
          },
          onFinal: (text) => {
            if (!isCurrent()) return
            streams.delete(requestId)
            // 日志只记长度与耗时，不记识别文本（用户说的是私事）。
            ctx.logger.info(
              `voice stream final request=${requestId} chars=${String(text.length)} ms=${String(Date.now() - startedAt)}`,
            )
            emitVoiceEvent({ requestId, type: 'final', text })
          },
          onError: (code, message) => {
            if (!isCurrent()) return
            streams.delete(requestId)
            ctx.logger.warn(
              `voice stream failed request=${requestId} code=${code} ms=${String(Date.now() - startedAt)}`,
            )
            emitVoiceEvent({ requestId, type: 'error', code, message })
          },
        })
        streams.set(requestId, session)
        session.start()
        for (const chunk of pending.chunks) session.sendAudio(chunk)
        if (pending.finished) session.finish()
      },

      async sendRealtime(input: VoiceAudioInput): Promise<void> {
        const chunk = Buffer.from(input.chunk, 'base64')
        if (chunk.length === 0) return
        const pending = pendingStarts.get(input.requestId)
        if (pending !== undefined) {
          // 懒加载期间最多缓冲约 60 秒（100ms 一块）的音频，避免异常长挂起吃内存。
          if (pending.chunks.length < 600) pending.chunks.push(chunk)
          return
        }
        const session = streams.get(input.requestId)
        // 已结束 / 过期的票据：迟到或取消后的音频块直接丢弃（与 ZCode 的 attemptId 口径一致）。
        if (session === undefined) return
        session.sendAudio(chunk)
      },

      async finishRealtime(requestId: string): Promise<void> {
        const pending = pendingStarts.get(requestId)
        if (pending !== undefined) {
          pending.finished = true
          return
        }
        streams.get(requestId)?.finish()
      },

      cancel(requestId: string): boolean {
        // import 期间取消也要生效：删掉 pending，start 完成后会发现自己已被取消。
        if (pendingStarts.delete(requestId)) return true
        const stream = streams.get(requestId)
        if (stream !== undefined) {
          stream.abort()
          streams.delete(requestId)
          return true
        }
        const controller = running.get(requestId)
        if (controller === undefined) return false
        controller.abort()
        running.delete(requestId)
        return true
      },
    }

    ctx.provide('voice', service)
    /**
     * 界面那一片：麦克风钮画不画、录到多久自动停、录的时候用哪个麦克风。
     *
     * 每次取帧现读配置：用户在设置页或 `config.yaml` 里改完，下一帧界面就跟着变，不用重启宿主。
     * 这里的 `configured` 是「此刻能不能用」，不是「配置文件写过没」——两条通道的判据不同，
     * 详见 `usable`。
     */
    ctx.effect(
      () =>
        ctx.surfaces.register('voice', (): VoiceSurface => {
          const settings = resolveVoiceConfig(config)
          const maxSeconds = settings.maxSeconds || DEFAULT_VOICE_CONFIG.maxSeconds
          return {
            configured: usable(settings),
            // DeepSeek 通道的 120 秒是服务端硬限制：配置里手写 300 也要夹回来，
            // 否则界面会老老实实录 300 秒，然后被服务端 413 打回。
            maxSeconds:
              settings.channel === 'deepseek'
                ? Math.min(maxSeconds, VOICE_DEEPSEEK_MAX_SECONDS)
                : maxSeconds,
            device: settings.device,
            // 实时通道（火山）走流式接口；选中它时界面用 voiceStart/voiceAudio/voiceFinish +
            // `event: voice`，其余通道继续走批量 voiceTranscribe。
            realtime: settings.channel === 'volcengine',
          }
        }),
      'voice: surfaces.register',
    )
    /**
     * 设置分区（order 15，紧挨 OCR 的 13）：通道、麦克风、模型、语言、单次上限。
     *
     * `inSettings: true` = 这一页进桌面端设置页。不传的话它只挂在插件中心那张卡上——
     * 用户按「设置 → 语音输入」找不到页面（上一版就是这样，报错文案指了个空）。
     */
    ctx.effect(
      () =>
        ctx.settings.registerSection(
          createVoiceSection({
            getConfig: () => resolveVoiceConfig(config),
            // 设置页只拿它显示一行状态；判定与 `usable` 同源，免得两处说法不一样。
            hasDeepSeekKey: () => {
              try {
                resolveDeepSeekEndpoint()
                return true
              } catch {
                return false
              }
            },
            localAsrStatus: () => {
              const local = ctx.get('localAsr')
              if (local === undefined) return { ready: false, problem: '本地语音识别插件未启用' }
              const status = local.status()
              return {
                ready: status.ready,
                ...(status.problem === undefined ? {} : { problem: status.problem }),
              }
            },
          }),
          { inSettings: true },
        ),
      'voice: settings.registerSection',
    )
    // 插件卸载时把在跑的请求都收掉：宿主退出不该留一个悬着的 fetch / WebSocket。
    ctx.effect(
      () => () => {
        for (const session of streams.values()) session.abort()
        streams.clear()
        pendingStarts.clear()
        for (const controller of running.values()) controller.abort()
        running.clear()
      },
      'voice: abort running transcriptions',
    )
  },
}
