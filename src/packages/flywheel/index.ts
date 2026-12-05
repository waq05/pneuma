/**
 * flywheel 插件：数据飞轮的采集与回灌入口。
 *
 * 它只做三件事：
 *   1. 每轮结束（`dsc/turn-end`）把当前会话新闭合的回合追加进 L1 分片；
 *   2. `/flywheel index` 手工全量回填、`/flywheel status` 看当前账面；
 *   3. `/fb up|down <原因>` 给**上一轮**打标，写进反馈流。
 *
 * 为什么不在回合中同步索引：一轮结束时解析一份可能是几 MB 的会话日志要几十到上百毫秒，
 * 卡在事件回调里就是界面掉帧。所以 `setImmediate` 挪到事件循环下一拍；失败也不吭声——
 * 下一轮会重来，而「这一轮没入账」比「这一轮入账失败弹框打断用户」轻得多。
 *
 * 为什么打标按「上一个回合」而不是让用户挑轮次：`/fb` 是在两轮之间敲的，最近的那个
 * 回合就是他刚看到的那一轮。挑轮次是给报表工具用的，不是给人用的。
 *
 * @module dsc/packages/flywheel
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import {
  FEEDBACK_REASONS,
  appendFeedback,
  attachFeedback,
  dayOf,
  defaultRoots,
  exportsDir,
  indexSessions,
  installIdFile,
  listShardFiles,
  readFeedback,
  readTurns,
  reportsDir,
  turnCountOf,
  type FeedbackReason,
  type IndexReport,
} from '@pneuma/runtime/core/flywheel-index.js'
import { buildExport, ensureInstallId, formatExportMarkdown } from '@pneuma/runtime/core/flywheel-collect.js'
import { formatReport, mine } from '@pneuma/runtime/core/flywheel-mine.js'
import { DSC_VERSION } from '@pneuma/runtime/core/version.js'

/** 命令里列原因时用的提示串。 */
const REASON_HINT = FEEDBACK_REASONS.join(' | ')

/** 打标备注的上限：它不是日记，只是给报表里一列人话。 */
const NOTE_MAX = 200

function isReason(value: string): value is FeedbackReason {
  return (FEEDBACK_REASONS as readonly string[]).includes(value)
}

/** 一次索引的结果说成人话。 */
function summarize(report: IndexReport): string {
  const parts = [`扫了 ${String(report.scanned)} 个会话`]
  if (report.turns > 0) parts.push(`新入账 ${String(report.turns)} 轮`)
  if (report.dropped > 0) parts.push(`作废 ${String(report.dropped)} 轮`)
  if (report.skipped > 0) parts.push(`跳过 ${String(report.skipped)} 个没变`)
  if (report.errors.length > 0) parts.push(`失败 ${String(report.errors.length)} 个（${report.errors[0] ?? ''}）`)
  return parts.join('，')
}

export const flywheelPlugin: Plugin.Object = {
  name: 'flywheel',
  inject: ['commands', 'session'],
  apply(ctx) {
    /** 索引是同步 IO + 解析，同一时刻只跑一份；撞上了就跳过（下一轮会补）。 */
    let indexing = false

    /**
     * 跑一次索引。撞上正在跑的、或抛错，都只回一句话，不往外抛。
     *
     * @param only - 只索引这些文件（缺省全量）。
     * @param dropTail - 这些会话的最后一个回合先不发（活会话轮中索引时用）。
     */
    const run = (only?: readonly string[], dropTail?: (sid: string) => boolean): IndexReport | null => {
      if (indexing) return null
      indexing = true
      try {
        return indexSessions({ only, dropTail, app: DSC_VERSION })
      } catch {
        return null
      } finally {
        indexing = false
      }
    }

    // 每轮结束把这一轮记进 L1。挪到下一拍，别卡在事件回调里。
    ctx.on('dsc/turn-end', () => {
      setImmediate(() => {
        let file: string | undefined
        try {
          file = ctx.session.current().filePath
        } catch {
          // 上下文已失活（插件卸载、宿主退出）：这一轮不记，没有损失。
          return
        }
        if (file === undefined) return
        // 按 turn-end 触发时最后一个回合**刚跑完**，正是要发的那条，不能裁尾。
        run([file], () => false)
      })
    })

    ctx.effect(() => ctx.commands.register(
      { name: 'flywheel', args: '<index | status | report [天数] | export [天数|reset]>', description: '数据飞轮：回合流水、问题周报、导出计数（本地，不上传）' },
      ({ args, ui }) => {
        const head = args[0] ?? 'status'
        if (head === 'index') {
          // 手工回填也要给**正在跑的这条会话**留出尾巴：它最后那个回合可能还没结束，
          // 记成 completed 会污染统计。别的会话都是死的，最后一个回合就是闭合的。
          let live: string | undefined
          try {
            live = ctx.session.current().meta.id
          } catch {
            live = undefined
          }
          const report = run(undefined, (sid) => sid === live)
          ui.notice(report === null ? '索引没跑成：另一个窗口正在写，或者出了错' : summarize(report))
          return
        }
        if (head === 'report') {
          const given = Number.parseInt(args[1] ?? '', 10)
          const days = Number.isFinite(given) && given > 0 ? Math.min(given, 365) : 7
          const roots = defaultRoots()
          const turns = readTurns(roots)
          if (turns.length === 0) {
            ui.notice('飞轮还是空的，没有东西可报。先敲 /flywheel index 回填已有会话。')
            return
          }
          const report = mine(attachFeedback(turns, readFeedback(roots)), { days })
          const text = formatReport(report)
          const dir = reportsDir(roots)
          // 文件名用本地日期，与分片命名同一个口径（`dayOf`）。
          const file = join(dir, `${dayOf(report.to)}.md`)
          try {
            mkdirSync(dir, { recursive: true })
            writeFileSync(file, `${text}\n`, 'utf8')
          } catch (error) {
            ui.notice(`周报没写成：${error instanceof Error ? error.message : String(error)}`)
            return
          }
          const high = report.signatures.filter((signature) => signature.level === 'high')
          ui.notice(
            high.length === 0
              ? `最近 ${String(days)} 天：${String(report.turns)} 轮，本周无高置信项。周报：${file}`
              : `最近 ${String(days)} 天：${String(report.turns)} 轮，${String(high.length)} 条高置信项——${high.map((signature) => signature.title).join('；')}\n周报：${file}`,
          )
          return
        }
        if (head === 'export') {
          const roots = defaultRoots()
          // `/flywheel export reset`：删掉安装标识，下一次导出重新生成（换一个身份）。
          if ((args[1] ?? '') === 'reset') {
            try {
              rmSync(installIdFile(roots), { force: true })
            } catch (error) {
              ui.notice(`重置失败：${error instanceof Error ? error.message : String(error)}`)
              return
            }
            ui.notice('安装标识已删掉，下一次 /flywheel export 会重新生成一个。')
            return
          }
          const given = Number.parseInt(args[1] ?? '', 10)
          const days = Number.isFinite(given) && given > 0 ? Math.min(given, 365) : 7
          const turns = readTurns(roots)
          if (turns.length === 0) {
            ui.notice('飞轮还是空的，没有东西可导。先敲 /flywheel index 回填已有会话。')
            return
          }
          const now = Date.now()
          const from = now - days * 24 * 3_600_000
          const window = turns.filter((turn) => turn.ts >= from && turn.ts <= now)
          const marked = attachFeedback(window, readFeedback(roots))
          const install = ensureInstallId(installIdFile(roots))
          const payload = buildExport(marked, {
            install,
            app: DSC_VERSION,
            from: dayOf(from),
            to: dayOf(now),
          })
          const dir = exportsDir(roots)
          const stem = `${payload.from}_${payload.to}`
          try {
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, `${stem}.json`), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
            writeFileSync(join(dir, `${stem}.md`), formatExportMarkdown(payload), 'utf8')
          } catch (error) {
            ui.notice(`导出没写成：${error instanceof Error ? error.message : String(error)}`)
            return
          }
          ui.notice(
            `导出好了：${String(payload.days.length)} 天、${String(window.length)} 轮、安装标识 ${install}。\n` +
            `文件：${join(dir, stem)}.json 与 .md\n` +
            '里面只有计数，没有你的对话内容与文件路径。删掉 install-id 可以换一个身份（/flywheel export reset）。',
          )
          return
        }
        if (head === 'status') {
          const roots = defaultRoots()
          const turns = readTurns(roots)
          const feedback = readFeedback(roots)
          const shards = listShardFiles(roots)
          if (turns.length === 0) {
            ui.notice('飞轮还是空的。敲 /flywheel index 把已有会话回填进来。')
            return
          }
          const days = new Set(turns.map((turn) => new Date(turn.ts).toISOString().slice(0, 10)))
          const marked = attachFeedback(turns, feedback).filter((turn) => turn.fb !== undefined).length
          ui.notice(
            `${String(shards.length)} 个分片、${String(turns.length)} 轮（覆盖 ${String(days.size)} 天），已打标 ${String(marked)} 轮。` +
            `打标用 /fb up 或 /fb down <${REASON_HINT}>`,
          )
          return
        }
        ui.notice('用法：/flywheel index（回填已有会话）、/flywheel status（看账面）、/flywheel report [天数]（出周报）')
      },
    ), 'flywheel: commands.register')

    ctx.effect(() => ctx.commands.register(
      { name: 'fb', args: '<up | down <原因> | list>', description: '给上一轮打标：赞，或踩并说清为什么' },
      ({ args, ui }) => {
        const head = (args[0] ?? '').trim()
        if (head === 'list') {
          ui.notice(readFeedback().slice(-10).map((record) => {
            const when = new Date(record.ts).toLocaleString()
            const why = record.reason === undefined ? '' : `（${record.reason}）`
            return `${when} 第 ${String(record.turn)} 轮 ${record.fb === 'up' ? '👍' : '👎'}${why}`
          }).join('\n') || '还没有打过标。')
          return
        }
        if (head !== 'up' && head !== 'down') {
          ui.notice('用法：/fb up 或 /fb down <wrong | incomplete | overreach | slow | other> [一句备注]')
          return
        }

        let file: string
        let sid: string
        try {
          const session = ctx.session.current()
          file = session.filePath
          sid = session.meta.id
        } catch {
          ui.notice('拿不到当前会话，这一标没记下。')
          return
        }

        const count = turnCountOf(file)
        if (count === 0) {
          ui.notice('这个会话还没有跑完的回合，没什么可标的。')
          return
        }

        let reason: FeedbackReason | undefined
        let note: string | undefined
        if (head === 'down') {
          const given = (args[1] ?? '').trim()
          if (given === '') {
            ui.notice(`踩要说明原因：/fb down <${REASON_HINT}>`)
            return
          }
          if (!isReason(given)) {
            ui.notice(`原因只认这五个：${REASON_HINT}`)
            return
          }
          reason = given
          const rest = args.slice(2).join(' ').trim()
          if (rest !== '') note = rest.slice(0, NOTE_MAX)
        }

        const turn = count - 1
        try {
          appendFeedback({
            sid,
            turn,
            ts: Date.now(),
            fb: head,
            ...(reason === undefined ? {} : { reason }),
            ...(note === undefined ? {} : { note }),
          })
        } catch (error) {
          ui.notice(`打标没写进去：${error instanceof Error ? error.message : String(error)}`)
          return
        }
        const tail = reason === undefined ? '' : `（${reason}）`
        ui.notice(`记下了：第 ${String(turn)} 轮 ${head === 'up' ? '👍' : '👎'}${tail}`)
      },
    ), 'flywheel: commands.register fb')
  },
}
