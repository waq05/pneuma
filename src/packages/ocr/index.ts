/**
 * OCR 识图（`@pneuma/ocr`）：一个 `ocr_image` 工具 + 三引擎（视觉模型 / Windows 本地 / 阿里云读光）。
 *
 * 这个包默认关（`cordis.patch.yml` 里 `disabled: true`），也标了 `experimental`：它要用户先配
 * 引擎（模型勾图片输入、装 Windows OCR 语言包、或填阿里云 AccessKey）才真正能识别，属于
 * 「装上不等于配好」的那一类。启用后工具常驻（没配也挂着，调用时返回一句可执行的指路）——
 * 工具消失会让模型退回 shell 猜路径，比一句明确提示更难查。
 *
 * 对外服务（可选）：`ctx.get('ocr')` 拿到 `{ registerEngine, listEngines }`，
 * 第三方插件可以注册自己的引擎；服务由本包持有，插件卸载时整张注册表一起注销。
 *
 * @module @pneuma/ocr
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import { readOcrConfig } from './config.js'
import type { EngineRegistry, OcrEngine } from './engines.js'
import { createEngineRegistry } from './engines.js'
import { createAliyunCloudEngine } from './engines/cloud-aliyun.js'
import { createVisionEngine } from './engines/vision.js'
import { createWindowsEngine } from './engines/windows.js'
import { createOcrSection } from './settings.js'
import { createOcrTool } from './tools.js'

/** 设置面与引擎名字的取词器（字典是本包的 `locale/ui.zh.json` / `ui.en.json`）。 */
const t = hostT(import.meta.dirname)

/** 对外服务：第三方插件用它注册/列出 OCR 引擎。 */
export interface OcrService {
  /** 注册一个引擎；id 重复当场抛错。返回退订函数。 */
  registerEngine(engine: OcrEngine): () => void
  /** 当前注册的引擎（id + 显示名）。 */
  listEngines(): { id: string; label: string }[]
}

export const ocrPlugin: Plugin.Object = {
  name: 'ocr',
  inject: ['llm', 'settings', 'tools'],
  apply(ctx, passed) {
    /** 现读配置：设置页保存后下一次调用即生效，不必重启宿主。 */
    const current = (): ReturnType<typeof readOcrConfig> => readOcrConfig(passed)
    const registry: EngineRegistry = createEngineRegistry()
    const offVision = registry.register(createVisionEngine({ llm: ctx.llm, label: t('engine.vision.label') }))
    const offWindows = registry.register(createWindowsEngine({ label: t('engine.windows.label') }))
    const offCloud = registry.register(
      createAliyunCloudEngine({ label: t('engine.cloud.label'), getConfig: current }),
    )

    const service: OcrService = {
      registerEngine: (engine) => registry.register(engine),
      listEngines: () => registry.list().map((engine) => ({ id: engine.id, label: engine.label })),
    }
    const offService = ctx.provide('ocr', service)
    ctx.effect(() => offService, 'ocr: provide')

    const tool = createOcrTool({
      getConfig: current,
      registry,
      emitNotice: (text) => ctx.emit('dsc/notice', text),
    })
    const offTool = ctx.tools.register(tool)
    ctx.effect(() => offTool, 'ocr: tools.register')

    const offSection = ctx.settings.registerSection(createOcrSection({ getConfig: current, registry }), {
      inSettings: true,
    })
    ctx.effect(() => offSection, 'ocr: settings.registerSection')

    return () => {
      offSection()
      offTool()
      offService()
      offCloud()
      offWindows()
      offVision()
      registry.dispose()
    }
  },
}
