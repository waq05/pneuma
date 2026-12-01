/**
 * 界面壳侧的帧归并：把宿主推来的全量/增量帧并进一份快照。
 *
 * 线协议由 `core/remote/frames.ts` 定：全量 `{type:'snapshot', seq, full:true, ...字段铺平}`、
 * 增量 `{type:'delta', seq, full:false, meta, added, updated, removedIds, liveEntries}`。
 *
 * 这里只有**严格版**一份实现：界面壳与宿主永远同一次构建一起发（壳就是从宿主的 `/` 里取回来的），
 * 认不出的帧直接当错误处理——把「容忍」换成「早暴露」，省掉的兜底代码不必维护两遍口径。
 * （历史上还有一份「容忍版本漂移」的归并实现，是给已删除的经典档手机界面用的，2026-11-23
 * 随经典档一起删了；现在手机加载的也是这份壳，严格版对两边同时生效。）
 *
 * 条目按 id 合并后统一按 id 升序：宿主发号递增，id 序就是时间序，比维护插入序少一处状态。
 *
 * 另外这里**认帧号**（`seq`）：首帧必须是全量、游标只许前进、增量不许跳号。
 * 漏帧当场就能发现，不必等下一帧全量锚。
 *
 * @module dsc/ui/frames
 */

import { asRecord } from '../../core/records.js'

/** 帧里的条目：id 是宿主发的正数（负 id 是直播尾，走 liveEntries）。 */
export interface HostEntry {
  id: number
  [key: string]: unknown
}

/** 归并后的快照：`meta`（除 entries / liveEntries 之外的字段）+ 条目 + 直播尾。 */
export interface HostSnapshot {
  seq: number
  entries: HostEntry[]
  liveEntries: HostEntry[]
  [key: string]: unknown
}

/** 认不出的帧抛这个（严格版：宁可报错也不要画出一份半对不对的状态）。 */
export class HostFrameError extends Error {}

/**
 * 帧号中间缺了几帧抛这个。
 *
 * 为什么单独成一个类型：缺口的处理方式与「帧认不出」不同——认不出的帧扔掉就行，缺口却
 * 永远补不回来（增量是相对上一帧的差），只能整条通道重开去换一帧全量。调用方
 * （`ui-shell/src/host-channel.ts`）据此主动断开 EventSource 触发干净重连。
 *
 * 继承 HostFrameError：只判「帧有问题」的调用方不必改。
 */
export class HostFrameGapError extends HostFrameError {}

/** 帧顶层是不是全量（先看 `full`，再看 `type`）。 */
export function isFullFrame(raw: unknown): boolean {
  const frame = asRecord(raw)
  if (frame === null) return false
  if (frame['full'] === true) return true
  if (frame['full'] === false) return false
  return frame['type'] === 'snapshot'
}

/** 帧顶层的 seq。 */
export function readFrameSeq(raw: unknown): number | null {
  const frame = asRecord(raw)
  if (frame === null) return null
  const value = frame['seq']
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 收下一段条目：只认带有限数字 id 的对象。 */
function readEntries(raw: unknown): HostEntry[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new HostFrameError('条目字段不是数组')
  const out: HostEntry[] = []
  for (const item of raw) {
    const entry = asRecord(item)
    const id = entry?.['id']
    if (entry === null || typeof id !== 'number' || !Number.isFinite(id)) {
      throw new HostFrameError('条目缺少数字 id')
    }
    out.push(entry as HostEntry)
  }
  return out
}

/** 收下 removedIds：只认有限数字。 */
function readRemovedIds(raw: unknown): number[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new HostFrameError('removedIds 不是数组')
  const out: number[] = []
  for (const item of raw) {
    if (typeof item === 'number' && Number.isFinite(item)) out.push(item)
  }
  return out
}

/**
 * 把一帧并进当前快照。
 *
 * 三条序号不变量（对齐 `packages/api/gateway/src/client/snapshot-stream.ts` 的语义：
 * 每一代（一次连接）的第一帧必须是全量，游标只许前进）：
 *
 *   1. `previous === null` 时只收全量帧：增量是相对上一帧的差，没有基准可并；
 *   2. `seq <= previous.seq`（重复帧、回退帧）直接丢掉，返回原状态——重连补帧会重发；
 *   3. 增量帧 `seq > previous.seq + 1`（缺口）抛 {@link HostFrameGapError}。
 *      全量帧不查缺口：它自带完整状态，跳多远都能直接顶上（跨窗口重连给的正是这种）。
 *
 * @param previous - 当前快照（首帧传 null）
 * @param raw - 宿主推来的一帧（已 JSON 解析）
 * @returns 新的快照；回退/重复帧返回传入的 `previous`（引用不变）
 * @throws {HostFrameGapError} 增量帧跳号（缺口）
 * @throws {HostFrameError} 帧认不出（不是对象、缺 seq、首帧不是全量、条目形状不对）
 */
export function applyHostFrame(previous: HostSnapshot | null, raw: unknown): HostSnapshot {
  const frame = asRecord(raw)
  if (frame === null) throw new HostFrameError('帧不是对象')
  const seq = readFrameSeq(frame)
  if (seq === null) throw new HostFrameError('帧缺少 seq')
  const full = isFullFrame(frame)

  if (previous === null && !full) throw new HostFrameError('第一帧必须是全量帧')

  if (previous !== null) {
    // 回退或重复：丢弃而不是报错——重连补帧本来就可能重发，报错会把正常重连打成故障。
    if (seq <= previous.seq) return previous
    if (!full && seq > previous.seq + 1) {
      throw new HostFrameGapError(`帧号跳号：手上有 seq ${String(previous.seq)}，收到 seq ${String(seq)}`)
    }
  }

  if (full) {
    const meta: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(frame)) {
      if (key === 'entries' || key === 'liveEntries' || key === 'type' || key === 'full') continue
      meta[key] = value
    }
    return { ...meta, seq, entries: readEntries(frame['entries']), liveEntries: readEntries(frame['liveEntries']) }
  }

  const meta = asRecord(frame['meta'])
  if (meta === null) throw new HostFrameError('增量帧缺少 meta')
  const removedIds = readRemovedIds(frame['removedIds'])
  const updated = readEntries(frame['updated'])
  const added = readEntries(frame['added'])
  /**
   * 条目一条没变时**沿用上一帧的数组引用**（2026-12-02「切会话切换延迟巨大」）。
   *
   * 为什么这条值得单独写：宿主在流式期间每 80ms 推一帧，而其中绝大多数帧只带 meta
   * （状态、用量、时钟）与 liveEntries（直播尾），已定稿条目一条没动。以前这里无条件
   * 重建数组，`useHostSelector(readEntries)` 每次都拿到新引用，于是**整个对话流每帧重渲染**
   * ——一屏几百条工具行，每 80ms 重算一遍轮次与折叠组。静息时看不出，一开多个会话
   * （后台回合不停推帧）就变成「点什么都要等一下」。
   *
   * 只判「三张表都空」就够：那时合并结果与上一帧逐条相同（removedIds / updated / added
   * 各自为空，既不删也不改也不加），引用复用不改变语义。
   */
  const touched = removedIds.length > 0 || updated.length > 0 || added.length > 0
  if (!touched && previous !== null) {
    // liveEntries 仍按帧取（它本来就是每帧全量）；meta 里的字段照旧铺在顶层。
    const liveEntries = 'liveEntries' in frame ? readEntries(frame['liveEntries']) : (previous.liveEntries ?? [])
    return { ...previous, ...meta, seq, liveEntries }
  }
  const byId = new Map<number, HostEntry>()
  for (const entry of previous?.entries ?? []) byId.set(entry.id, entry)
  for (const id of removedIds) byId.delete(id)
  for (const entry of updated) byId.set(entry.id, entry)
  for (const entry of added) byId.set(entry.id, entry)
  const entries = [...byId.values()].sort((left, right) => left.id - right.id)
  // liveEntries 每帧全量给：缺这个字段时保留旧值（兜底，契约里不缺）。
  const liveEntries = 'liveEntries' in frame ? readEntries(frame['liveEntries']) : (previous?.liveEntries ?? [])
  return { ...(previous ?? {}), ...meta, seq, entries, liveEntries }
}
