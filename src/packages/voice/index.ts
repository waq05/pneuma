/**
 * voice 插件：把一段刚录好的音频换成文字，交给输入框直接显示。
 *
 * ## 它做什么、不做什么
 *
 * 做：收下界面递来的音频引用（`/api/attachments/<sha>`）→ 读附件字节 → 用你配好的端点
 * 发一次转写请求 → 把文本交回去。带取消票据，用户按住 Escape 时当场收摊。
 *
 * 不做：**不认识麦克风**。采集在页面里（`getUserMedia` + AudioWorklet），这里只处理已经
 * 落成附件的那段字节。这样宿主不必碰设备权限，手机壳也能共用同一条链路。
 *
 * 不做：**不记识别文本**。日志里只有分类与耗时——音频和转写结果都不落盘，落盘的只有
 * 用户最后发出去的那句话（会话 jsonl 本来就记这个）。
 *
 * ## 为什么第一版是「说完再识别」
 *
 * 实时流式要服务端配合（VAD、断句、部分结果合并），numa 没有自己的 ASR 服务。批量这一条
 * 的体验差别只在「说话时看不到字」，而竞态复杂度低一个量级。设计稿 §4.1 写了权衡。
 *
 * @module dsc/plugins/voice
 */
import { readFile } from 'node:fs/promises'
import type { Plugin } from '@deepseek-ai/cordis'
import { attachmentStore, parseAttachmentUrl } from '@pneuma/runtime/core/attachments.js'
import { readConfig } from '@pneuma/runtime/core/config.js'
import { buildWavHeader } from '@pneuma/runtime/core/voice.js'
import type { VoiceSurface, VoiceTranscribeInput, VoiceTranscribeView } from '@pneuma/runtime/contract.js'
import type { VoiceService } from '@pneuma/runtime/services/types.js'
import { DEFAULT_VOICE_CONFIG, isVoiceConfigured, resolveVoiceConfig } from './config.js'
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
     * 找到这次要用的端点。
     *
     * 密钥与 baseUrl 都来自 `config.yaml` 的 `providers.<name>`（就是你聊天在用的那份配置），
     * 所以这个插件不需要第二套凭据。缺哪一项就报哪一项，不含糊。
     */
    const resolveEndpoint = (configProvider: string): { baseUrl: string; apiKey: string; provider: string } => {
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

    const service: VoiceService = {
      async transcribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeView> {
        const settings = resolveVoiceConfig(config)
        if (!isVoiceConfigured(settings)) {
          throw voiceFailure('unconfigured', '设置 → 语音输入里还没有填转写模型')
        }
        const endpoint = resolveEndpoint(settings.provider)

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
          const language =
            input.language === undefined
              ? settings.language === 'auto'
                ? undefined
                : settings.language
              : input.language
          const result = await transcribeAudio({
            baseUrl: endpoint.baseUrl,
            apiKey: endpoint.apiKey,
            model: settings.model,
            ...(language === undefined ? {} : { language }),
            audio: wav,
            signal: controller.signal,
          })
          const durationMs = Date.now() - startedAt
          // 日志只有长度与耗时：**不记识别出的文字**（用户说的是私事）。
          ctx.logger.info(
            `voice transcribe provider=${endpoint.provider} model=${settings.model} bytes=${String(audio.length)} chars=${String(result.text.length)} ms=${String(durationMs)}`,
          )
          return {
            text: result.text,
            durationMs,
            provider: endpoint.provider,
            model: settings.model,
          }
        } catch (error) {
          const code = error instanceof VoiceEngineError ? error.code : 'failed'
          ctx.logger.warn(
            `voice transcribe failed provider=${endpoint.provider} model=${settings.model} bytes=${String(audio.length)} code=${code} ms=${String(Date.now() - startedAt)}`,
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
     */
    ctx.effect(
      () =>
        ctx.surfaces.register('voice', (): VoiceSurface => {
          const settings = resolveVoiceConfig(config)
          return {
            configured: isVoiceConfigured(settings),
            maxSeconds: settings.maxSeconds || DEFAULT_VOICE_CONFIG.maxSeconds,
            device: settings.device,
          }
        }),
      'voice: surfaces.register',
    )
    /**
     * 设置分区（order 15，紧挨 OCR 的 13）：麦克风、模型、语言、单次上限。
     *
     * `inSettings: true` = 这一页进桌面端设置页。不传的话它只挂在插件中心那张卡上——
     * 用户按「设置 → 语音输入」找不到页面（上一版就是这样，报错文案指了个空）。
     */
    ctx.effect(
      () =>
        ctx.settings.registerSection(
          createVoiceSection({ getConfig: () => resolveVoiceConfig(config) }),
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
