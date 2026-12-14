/**
 * voice 插件：把一段刚录好的音频换成文字，交给输入框直接显示。
 *
 * ## 它做什么、不做什么
 *
 * 做：收下界面递来的音频引用（`/api/attachments/<sha>`）→ 读附件字节 → 按配置的通道
 * 发一次转写请求 → 把文本交回去。带取消票据，用户按住 Escape 时当场收摊。
 *
 * 不做：**不认识麦克风**。采集在页面里（`getUserMedia` + AudioWorklet），这里只处理已经
 * 落成附件的那段字节。这样宿主不必碰设备权限，手机壳也能共用同一条链路。
 *
 * 不做：**不记识别文本**。日志里只有分类与耗时——音频和转写结果都不落盘，落盘的只有
 * 用户最后发出去的那句话（会话 jsonl 本来就记这个）。
 *
 * ## 两条通道
 *
 * - `deepseek`（缺省）：DeepSeek 官方 `POST /v1/tools/asr`。端点与密钥借 `config.yaml`
 *   里 `deepseek` 端点那一份——**用户不需要为语音再配一遍**，有聊天用的 key 就能听写。
 * - `openai`：任意 OpenAI 兼容端点。需要用户显式写 `voice:` 段（端点 + 模型名）。
 *
 * 为什么默认前者：跟 DSH 的云端模式是同一条接口、同一个计费口子，且零额外注册。
 * 后者留着给「端点已经换到别家」的人。
 *
 * @module dsc/plugins/voice
 */
import { readFile } from 'node:fs/promises'
import type { Plugin } from '@deepseek-ai/cordis'
import { attachmentStore, parseAttachmentUrl } from '@pneuma/runtime/core/attachments.js'
import { readConfig, resolveCredentialRef } from '@pneuma/runtime/core/config.js'
import { buildWavHeader, VOICE_DEEPSEEK_MAX_SECONDS } from '@pneuma/runtime/core/voice.js'
import type { VoiceSurface, VoiceTranscribeInput, VoiceTranscribeView } from '@pneuma/runtime/contract.js'
import type { VoiceService } from '@pneuma/runtime/services/types.js'
import {
  DEEPSEEK_BASE_URL,
  DEEPSEEK_CREDENTIAL,
  DEFAULT_VOICE_CONFIG,
  resolveVoiceConfig,
  voiceReady,
  type VoiceConfig,
} from './config.js'
import { VoiceEngineError, transcribeAudio, voiceFailure } from './engine.js'
import { createVoiceSection } from './settings.js'

export const voicePlugin: Plugin.Object = {
  name: 'voice',
  inject: ['surfaces', 'settings'],
  provide: 'voice',
  apply(ctx, config) {
    /** 正在跑的转写：requestId → 取消控制器。同一时刻可以有多条（分屏的两个输入框）。 */
    const running = new Map<string, AbortController>()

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
          '还没有 DeepSeek 的 API key：请在 config.yaml 的 deepseek 端点里配一个 DEEPSEEK_API_KEY',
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
        throw voiceFailure('unconfigured', `config.yaml 里没有端点 ${name === '' ? '（默认端点也没配）' : name}`)
      }
      if (provider.apiKey.trim() === '') {
        throw voiceFailure('unauthorized', `端点 ${name} 还没有配 API key`)
      }
      return { baseUrl: provider.baseUrl, apiKey: provider.apiKey, provider: name }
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
      if (!voiceReady(settings, () => true)) return false
      try {
        resolveOpenAiEndpoint(settings.provider)
        return true
      } catch {
        return false
      }
    }

    const service: VoiceService = {
      async transcribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeView> {
        const settings = resolveVoiceConfig(config)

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
        try {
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

      cancel(requestId: string): boolean {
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
          }),
          { inSettings: true },
        ),
      'voice: settings.registerSection',
    )
    // 插件卸载时把在跑的请求都收掉：宿主退出不该留一个悬着的 fetch。
    ctx.effect(
      () => () => {
        for (const controller of running.values()) controller.abort()
        running.clear()
      },
      'voice: abort running transcriptions',
    )
  },
}
