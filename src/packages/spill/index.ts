/**
 * spill 插件：工具输出超阈值时落盘，模型拿到的是头几行 + 文件路径 + 续读写法。
 *
 * **为什么观察者排在遮红后面（order 50 > 10）**：标记链按 order 从小到大依次加工，
 * 每一位看到的是前一位的输出。遮红（order 10）先把密钥换成占位符，溢出（order 50）
 * 落盘写下来的才是脱敏文本；如果反序，磁盘上留的是脱敏前的原文，而回给模型的预览却是
 * 脱敏的——泄漏悄无声息，谁都看不出来。shots/spill-check.mjs 把顺序故意反着挂了一次，
 * 断言原密钥真的会落进文件，证明第 4 条验的是顺序而不是巧合。
 *
 * 落盘失败（磁盘满、没有写权限）时保持原文返回：宁可这次输出大一点，也不能把工具结果弄丢；
 * 提醒本次会话只发一次，否则每条长输出都往会话流里刷一行。
 *
 * @module dsc/plugins/spill
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { formatBytes } from '@pneuma/runtime/core/bytes.js'
import { listSpillFiles, readSpillConfig, SPILL_RANGES, spillText, sweepSpillDir } from '@pneuma/runtime/core/spill.js'
import type { SpillConfig } from '@pneuma/runtime/core/spill.js'
import { writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import type { ToolObserver } from '@pneuma/runtime/core/tool-guards.js'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'

/**
 * 设置面文案的取词器：语言来自 `config.yaml` 的 `language:`，字典是本包的
 * `locale/ui.zh.json` / `ui.en.json`（与界面半用同一份文件、同一条判定）。
 */
const t = hostT(import.meta.dirname)

/** 插件在条目树里的键，也是设置分区 id。 */
const CONFIG_KEY = 'spill'

/**
 * 溢出观察者的刻度：必须大于遮红的 10。
 * 这个数一旦小于 10，密钥就会以原文形式落盘（理由见模块注释）。
 */
const OBSERVER_ORDER = 50

/** 不该溢出的工具：read 的结果就是模型点名要的那一段，再落盘只是让它去读另一个文件。 */
const SKIP_TOOLS: ReadonlySet<string> = new Set(['read'])

export const spillPlugin: Plugin.Object = {
  name: 'spill',
  inject: ['guards', 'session', 'settings', 'transcript'],
  apply(ctx, passed) {
    /** 每次都现读：设置里改完立刻生效，不必重启宿主。 */
    const config = (): SpillConfig => readSpillConfig(passed)
    /** 落盘失败只提醒一次（本次挂载内）。 */
    let warned = false
    /** 最近落盘的那份：清理时保住它，模型可能正拿着它的路径在续读。 */
    let lastSpilled: string | undefined
    /** 上次全盘清理的时刻：目录扫描是同步 IO，不能每条长输出都扫一遍。 */
    let lastSweepAt = 0

    const usage = (dir: string): { files: number; bytes: number } => {
      const files = listSpillFiles(dir)
      return { files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0) }
    }

    const observer: ToolObserver = {
      id: 'spill',
      order: OBSERVER_ORDER,
      observe(toolName: string, text: string): string {
        const cfg = config()
        if (SKIP_TOOLS.has(toolName)) return text
        if (text.length <= cfg.thresholdChars) return text
        try {
          const spilled = spillText(ctx.session.current().meta.id, text, cfg)
          lastSpilled = spilled.written.path
          // 顺手清一次，但要节流：长会话里连续几条大输出会把整个目录反复扫一遍，
          // readdir + lstat + unlink 都是同步调用，扫一次就卡一次事件循环。
          // 5 分钟一次足够让总量上限生效；刚落盘的这份始终被 keepPath 保住。
          if (Date.now() - lastSweepAt >= 5 * 60_000) {
            lastSweepAt = Date.now()
            sweepSpillDir(cfg, lastSpilled)
          }
          return spilled.text
        } catch (error) {
          if (!warned) {
            warned = true
            ctx.transcript.system(
              `长输出转存没能落盘（${errText(error)}），这次仍按原文回给模型。溢出目录：${cfg.dir}（磁盘满或没有写权限时先看它；这条提醒本次会话只说一次）`,
            )
          }
          return text
        }
      },
    }
    const offObserver = ctx.guards.registerObserver(observer)
    ctx.effect(() => offObserver, 'spill: guards.registerObserver')

    // ── 设置分区 ─────────────────────────────────────────────────────────────

    const fields = (): SettingsField[] => {
      const cfg = config()
      const now = usage(cfg.dir)
      return [
        {
          type: 'number',
          key: 'thresholdChars',
          advanced: false,
          label: t('field.thresholdChars.label'),
          min: SPILL_RANGES.thresholdChars.min,
          max: SPILL_RANGES.thresholdChars.max,
          step: 500,
          help: t('field.thresholdChars.help'),
        },
        {
          type: 'number',
          key: 'keepLines',
          label: t('field.keepLines.label'),
          min: SPILL_RANGES.keepLines.min,
          max: SPILL_RANGES.keepLines.max,
          step: 1,
          help: t('field.keepLines.help'),
        },
        {
          type: 'number',
          key: 'readChunkLines',
          label: t('field.readChunkLines.label'),
          min: SPILL_RANGES.readChunkLines.min,
          max: SPILL_RANGES.readChunkLines.max,
          step: 50,
          help: t('field.readChunkLines.help'),
        },
        {
          type: 'number',
          key: 'maxBytes',
          label: t('field.maxBytes.label'),
          min: SPILL_RANGES.maxBytes.min,
          max: SPILL_RANGES.maxBytes.max,
          step: 65_536,
          help: t('field.maxBytes.help'),
        },
        {
          type: 'number',
          key: 'retentionDays',
          label: t('field.retentionDays.label'),
          min: SPILL_RANGES.retentionDays.min,
          max: SPILL_RANGES.retentionDays.max,
          step: 1,
          help: t('field.retentionDays.help'),
        },
        {
          type: 'number',
          key: 'maxTotalBytes',
          label: t('field.maxTotalBytes.label'),
          min: SPILL_RANGES.maxTotalBytes.min,
          max: SPILL_RANGES.maxTotalBytes.max,
          step: 1_048_576,
          help: t('field.maxTotalBytes.help'),
        },
        {
          type: 'text',
          key: 'dir',
          label: t('field.dir.label'),
          mono: true,
          placeholder: t('field.dir.placeholder'),
          help: t('field.dir.help'),
          pick: 'directory',
        },
        {
          type: 'info',
          label: t('field.usage.label'),
          mono: true,
          text: `${cfg.dir}\n${t('field.usage.text', { files: now.files, bytes: formatBytes(now.bytes) })}`,
        },
        {
          type: 'button',
          action: 'cleanup',
          label: t('field.cleanup.label'),
          style: 'ghost',
          help: t('field.cleanup.help'),
        },
      ]
    }

    const section: SettingsSectionSpec = {
      id: CONFIG_KEY,
      title: t('section.title'),
      subtitle: t('section.subtitle'),
      order: 37,
      fields,
      values(): SettingsValues {
        const cfg = config()
        return {
          thresholdChars: cfg.thresholdChars,
          keepLines: cfg.keepLines,
          readChunkLines: cfg.readChunkLines,
          maxBytes: cfg.maxBytes,
          retentionDays: cfg.retentionDays,
          maxTotalBytes: cfg.maxTotalBytes,
          dir: cfg.dir,
        }
      },
      save(key, value): string | void {
        switch (key) {
          case 'thresholdChars':
          case 'keepLines':
          case 'readChunkLines':
          case 'maxBytes':
          case 'retentionDays':
          case 'maxTotalBytes': {
            const num = Number(value)
            if (!Number.isFinite(num)) return t('save.notNumber')
            // 越界的值写进去也没关系：用的时候会被夹回区间（parseSpillConfig）
            writePluginConfig(CONFIG_KEY, { [key]: Math.round(num) })
            return
          }
          case 'dir': {
            const text = String(value).trim()
            if (text === '') return t('save.dirEmpty')
            writePluginConfig(CONFIG_KEY, { dir: text })
            return
          }
          default:
            return t('save.unknownKey', { key })
        }
      },
      action(name): string | void {
        if (name !== 'cleanup') return t('action.unknownName', { name })
        lastSweepAt = Date.now()
        const result = sweepSpillDir(config(), lastSpilled)
        const summary = {
          removed: result.removed.length,
          removedBytes: formatBytes(result.removedBytes),
          kept: result.keptFiles,
          keptBytes: formatBytes(result.keptBytes),
        }
        if (result.failed.length > 0) {
          const items = result.failed
            .map((item) => t('action.cleanupItem', { path: item.path, reason: item.reason }))
            .join(t('action.cleanupSeparator'))
          return t('action.cleanupPartial', { ...summary, failed: result.failed.length, items })
        }
        return t('action.cleanupDone', summary)
      },
    }
    const offSection = ctx.settings.registerSection(section)
    ctx.effect(() => offSection, 'spill: settings.registerSection')

    return () => {
      offObserver()
      offSection()
      // 退出时顺手清一遍：只删过期的与超量的，刚落盘的那份照样保住
      sweepSpillDir(config(), lastSpilled)
    }
  },
}
