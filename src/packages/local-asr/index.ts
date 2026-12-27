/**
 * local-asr 插件：选装本地离线语音识别（SenseVoiceSmall int8 + Silero VAD，sherpa-onnx）。
 *
 * 作为共享服务 `localAsr` 提供给两个消费者：
 * - voice 插件的 `local` 通道：批量把录音换成文字，不联网、不消耗云端额度；
 * - live-computer 的唤醒词监听：本地识别每个 VAD 人声片段并匹配唤醒口令。
 *
 * 激活时只检查缓存（不下载、不加载原生模型）；用户在设置页点了下载或首次转写时才
 * 准备 / 拉起子进程。模型与推理都在子进程里，崩溃或取消不会把宿主拖下水。
 *
 * @module @pneuma/local-asr
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import type { LocalAsrService } from '@pneuma/runtime/services/types.js'
import { CONFIG_KEY, resolveLocalAsrConfig, resolveRuntimePaths } from './config.js'
import { LocalAsrManager } from './manager.js'
import { createLocalAsrSection } from './settings.js'

/** 本地离线语音识别插件对象。 */
export const localAsrPlugin: Plugin.Object = {
  name: 'local-asr',
  inject: ['settings'],
  provide: 'localAsr',
  apply(ctx, passed) {
    const home = ctx.settings.about().home
    const config = resolveLocalAsrConfig(passed, home)
    const paths = resolveRuntimePaths(config)
    const manager = new LocalAsrManager({
      logger: ctx.logger,
      config,
      paths,
      onChange: () => {
        // 就绪状态变化时让快照重算 surfaces.voice（模型下载完以后麦克风钮要跟着出现）
        try {
          ctx.emit('dsc/changed')
        } catch {
          // 没有订阅者时忽略
        }
      },
    })
    const service: LocalAsrService = {
      status: () => manager.status(),
      prepare: (input) => manager.prepare(input),
      cancel: () => manager.cancel(),
      ready: () => manager.ready(),
      transcribe: (input, signal) => manager.transcribe(input, signal),
      dispose: () => manager.dispose(),
    }
    ctx.provide('localAsr', service)
    // 宿主退出时同步杀掉 worker：runtime 发完 dsc/exit 紧接着 process.exit(0)，
    // 异步 dispose() 来不及跑完（disposer 同理），不走这一步会留下占几百 MB 的孤儿进程。
    ctx.effect(
      () => ctx.on('dsc/exit', () => { manager.disposeSync() }),
      'local-asr: kill worker on exit',
    )
    // 只检查磁盘缓存，不下载也不加载模型；检查结果进 status() 供设置面板 / voice 读取。
    manager.inspect()
    ctx.effect(
      () => () => {
        void manager.dispose()
      },
      'local-asr: dispose manager',
    )
    ctx.effect(
      () =>
        ctx.settings.registerSection(
          createLocalAsrSection({
            isPreparing: () => manager.status().preparing,
            update: async (patch) => {
              writePluginConfig(CONFIG_KEY, patch)
              const nextConfig = resolveLocalAsrConfig(passed, home)
              await manager.reconfigure(nextConfig, resolveRuntimePaths(nextConfig))
            },
          }),
          { inSettings: true },
        ),
      'local-asr: settings.registerSection',
    )
  },
}
