/**
 * 做梦账本：`~/.dsc/memory/.dreams.json`，全局一份。
 *
 * 为什么放在记忆目录、而不是做梦器自己的目录：账本按轮记的是「记忆被动过几刀」，
 * 与三格记忆是同一件事的两面；用户想查「昨晚做梦改了什么」，从记忆目录一处就能翻到。
 *
 * 文件形状（与设计文档 §5.4 一致；写入方是 memory-dream 包，本文件只读）：
 *
 * ```json
 * { "version": 1, "budget": { "lastAt": 0, "day": "", "count": 0, "failures": 0 },
 *   "records": [ { "id": "…", "sessionId": "…", "cwd": "…", "startedAt": 0, … } ] }
 * ```
 *
 * 读取一律「读不到当空账」：文件不存在、半截 JSON、字段被外面改坏，都返回空数组。
 * 账本是给用户看的审计面，它坏掉不该让宿主启动或记忆工具跟着抛错。
 *
 * @module dsc/plugins/memory/dreams
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DreamRecord } from '@pneuma/runtime/contract.js'
import { memoryRoot } from './memory.js'

/** 账本路径（`~/.dsc/memory/.dreams.json`）。 */
export function dreamsFile(): string {
  return join(memoryRoot(), '.dreams.json')
}

/** 账本最多留最近多少轮：再多只是让 `/dream list` 越读越慢。 */
export const DREAM_RECORDS_KEEP = 20

/** 判定读进来的这一行够不够当一条账：缺 id / 时间 / 判定的，一律当脏数据丢掉。 */
function isDreamRecord(value: unknown): value is DreamRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.id === 'string' &&
    row.id !== '' &&
    typeof row.sessionId === 'string' &&
    typeof row.cwd === 'string' &&
    typeof row.startedAt === 'number' &&
    Number.isFinite(row.startedAt) &&
    (row.outcome === 'done' || row.outcome === 'skipped' || row.outcome === 'aborted' || row.outcome === 'failed')
  )
}

/**
 * 读做梦历史：最近的在前，最多 {@link DREAM_RECORDS_KEEP} 条。
 *
 * 文件不存在 / 坏掉 / 形状不对时返回空数组（见模块头注释）。
 */
export function readDreams(): DreamRecord[] {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(dreamsFile(), 'utf8')) as unknown
  } catch {
    return []
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return []
  const records = (raw as Record<string, unknown>)['records']
  if (!Array.isArray(records)) return []
  return records
    .filter(isDreamRecord)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, DREAM_RECORDS_KEEP)
}
