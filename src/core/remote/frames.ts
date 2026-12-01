/**
 * 远程协议的帧流：**宿主级全局 seq** + 全量/增量 diff + 最近 120 帧环形缓冲。
 *
 * 协议 v3 定下的几条（宿主与手机界面两批共用的契约；那份界面 2026-11-23 起就是插件壳本身）：
 *
 *   全量帧  `{type:'snapshot', seq, full:true, ...快照字段}`
 *   增量帧  `{type:'delta', seq, full:false, meta, added, updated, removedIds, liveEntries}`
 *
 * 条目按 `id` 认同（正数 id 的已定稿条目）：与上一帧相比新出现的进 `added`、
 * `JSON.stringify` 不同的进 `updated`、消失的进 `removedIds`。`liveEntries`（负 id 的直播尾）
 * 每帧全量带——它本来就每几十毫秒整段改写，做 diff 只会更贵。`meta`（除 entries 与
 * liveEntries 之外的所有快照字段）也每帧全量带：它很小，而且 status/surfaces 里的东西
 * 没有稳定身份可以拿来做 diff。
 *
 * 为什么要有全量锚：增量是可以无限长的。客户端一旦漏了一帧（进程被杀、缓冲被覆盖），
 * 靠增量永远补不回来。所以「连续 50 帧 delta」或「距上一全量 30 秒」必须重新发一帧全量，
 * 会话切换（sessionId 变号）立刻发全量——那时条目的 id 空间整体换了一套，diff 没有意义。
 *
 * 这个模块是纯逻辑（不碰 cordis、不碰网络），所以 `scripts/remote-host-test.mjs`
 * 能直接把 diff 规则与锚帧节奏逐格对掉。
 *
 * @module dsc/core/remote/frames
 */

/** 环形缓冲留多少帧（重连补帧能补多远）。 */
export const FRAME_BUFFER_SIZE = 120

/** 连续多少帧 delta 之后必须给一帧全量。 */
export const FULL_ANCHOR_FRAMES = 50

/** 距上一帧全量多久必须再给一帧全量。 */
export const FULL_ANCHOR_MS = 30_000

/** 造帧只要这三样：会话身份、已定稿条目、直播尾；其余字段原样进 meta。 */
export interface FrameInput {
  sessionId: string
  entries: readonly { id: number }[]
  liveEntries: readonly unknown[]
}

/** 造出来的一帧：seq 与「原样的 JSON 文本」（缓冲里存的就是这份文本，重发不重算）。 */
export interface BuiltFrame {
  seq: number
  full: boolean
  text: string
}

export interface FrameHubOptions {
  /** 取时刻（自检注入假钟，测 30 秒锚）。 */
  now?: () => number
  capacity?: number
  anchorFrames?: number
  anchorMs?: number
}

export class RemoteFrameHub {
  private readonly now: () => number
  private readonly capacity: number
  private readonly anchorFrames: number
  private readonly anchorMs: number
  /** 全局单调递增的帧号；跨连接、跨重连连续。 */
  private seq = 0
  /** 最近 capacity 帧（seq + 原样文本）。 */
  private readonly buffer: { seq: number; text: string }[] = []
  /** 上一帧的条目：id → JSON 文本（用来判「改了没有」）。 */
  private prevEntries = new Map<number, string>()
  /** 上一帧的 id 顺序（removedIds 按它出，顺序稳定好对账）。 */
  private prevOrder: number[] = []
  /**
   * 上一帧拿到的那份条目数组（引用）。同一个数组再来一帧 = 快照没重建 = 一条都没动，
   * 这一帧可以整段跳过逐条序列化（2026-12-02「多会话时切会话延迟巨大」）。
   *
   * 为什么这条是真收益：宿主在流式期间每 80ms 造一帧，而 `getSnapshot()` 有缓存——后台
   * 会话的活动、状态/用量的推进都不会重建条目表。以前每一帧都把 1600 多条目重新
   * `JSON.stringify` 一遍（实测 8MB 会话约 10-15ms/帧，12.5 帧/秒就是持续 15% 的 CPU），
   * 事件循环一直有人排队，点会话的那次 invoke 自然要等。
   */
  private prevInput: readonly { id: number }[] | null = null
  /**
   * 单个条目 → 它的 JSON 文本。条目是**不可变**的（`adapter/transcript.ts` 改一条就换一个
   * 新对象，从不原地改字段），所以同一个对象引用永远对应同一段文本，可以安全复用。
   *
   * 为什么还要这一层：快照会因为「状态变了」重建（模型切换、压缩进度、用量），条目表跟着
   * 换引用但对象没变——那时第二节的引用判等失效，只有这一层能免掉整表重新序列化。
   */
  private readonly entryJson = new WeakMap<object, string>()
  private deltasSinceFull = 0
  private lastFullAt = 0
  private lastSessionId: string | null = null
  private emitted = false

  constructor(options: FrameHubOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.capacity = options.capacity ?? FRAME_BUFFER_SIZE
    this.anchorFrames = options.anchorFrames ?? FULL_ANCHOR_FRAMES
    this.anchorMs = options.anchorMs ?? FULL_ANCHOR_MS
  }

  /** 到现在为止一共造过几帧（= 最新一帧的 seq）。 */
  get lastSeq(): number {
    return this.seq
  }

  /** 缓冲里最老那一帧的 seq；缓冲空时 null。 */
  get oldestSeq(): number | null {
    return this.buffer[0]?.seq ?? null
  }

  /** 缓冲里最新那一帧的 seq；缓冲空时 null。 */
  get newestSeq(): number | null {
    const last = this.buffer[this.buffer.length - 1]
    return last === undefined ? null : last.seq
  }

  /** 缓冲里有几帧。 */
  get buffered(): number {
    return this.buffer.length
  }

  /**
   * 造下一帧：决定全量还是增量、算 diff、递增 seq、写环形缓冲。
   *
   * @param snapshot - 当前快照（会话身份 + 条目 + 其余字段）
   * @param forceFull - 强制全量（新连接接不上缓冲、断线期间漏了变化时用）
   */
  build<T extends FrameInput>(snapshot: T, forceFull = false): BuiltFrame {
    const record = snapshot as unknown as Record<string, unknown>
    const sessionChanged = this.emitted && this.lastSessionId !== snapshot.sessionId
    const full =
      forceFull ||
      !this.emitted ||
      sessionChanged ||
      this.deltasSinceFull >= this.anchorFrames ||
      this.now() - this.lastFullAt >= this.anchorMs

    // 先把字节造出来、把该记的都算进本地变量，**全都成功之后**再一次性提交状态。
    // 之前是先自增 seq 再序列化：万一序列化抛错（快照里有循环引用之类），这一号就白吃了，
    // 所有客户端下一帧都会看到跳号，各自重开一次流换全量——自愈但白跑一个往返。
    const seq = this.seq + 1
    let nextEntries = new Map<number, string>()
    let nextOrder: number[] = []
    let deltasSinceFull = this.deltasSinceFull
    let lastFullAt = this.lastFullAt
    let text: string

    if (full) {
      text = JSON.stringify({ type: 'snapshot', seq, full: true, ...record })
      for (const entry of snapshot.entries) {
        nextEntries.set(entry.id, this.jsonOf(entry))
        nextOrder.push(entry.id)
      }
      deltasSinceFull = 0
      lastFullAt = this.now()
    } else {
      const added: unknown[] = []
      const updated: unknown[] = []
      // 同一个条目数组对象：什么都没动，连逐条比较都省掉（见 prevInput 的注释）。
      const untouched = this.emitted && this.prevInput === snapshot.entries
      if (untouched) {
        nextEntries = this.prevEntries
        nextOrder = this.prevOrder
      } else {
        for (const entry of snapshot.entries ?? []) {
          const before = this.prevEntries.get(entry.id)
          if (before === undefined) {
            added.push(entry)
            nextEntries.set(entry.id, this.jsonOf(entry))
          } else {
            const json = this.jsonOf(entry)
            if (before !== json) updated.push(entry)
            nextEntries.set(entry.id, json)
          }
          nextOrder.push(entry.id)
        }
      }
      const removedIds: number[] = []
      for (const id of this.prevOrder) {
        if (!nextEntries.has(id)) removedIds.push(id)
      }
      const meta: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(record)) {
        if (key === 'entries' || key === 'liveEntries') continue
        meta[key] = value
      }
      text = JSON.stringify({
        type: 'delta',
        seq,
        full: false,
        meta,
        added,
        updated,
        removedIds,
        liveEntries: snapshot.liveEntries ?? [],
      })
      deltasSinceFull = this.deltasSinceFull + 1
    }

    // —— 提交：到这里为止没有抛错，状态与帧号一起前进。
    this.seq = seq
    this.prevEntries = nextEntries
    this.prevOrder = nextOrder
    this.prevInput = snapshot.entries
    this.deltasSinceFull = deltasSinceFull
    this.lastFullAt = lastFullAt
    this.lastSessionId = snapshot.sessionId
    this.emitted = true
    this.buffer.push({ seq, text })
    while (this.buffer.length > this.capacity) this.buffer.shift()
    return { seq, full, text }
  }

  /**
   * 一个条目的 JSON 文本：同一个对象只序列化一次（见 entryJson 的注释）。
   *
   * 判据是**对象引用**，所以前提是条目不可变。`adapter/transcript.ts` 全篇都是
   * 「改一条就换一个新对象」（`this.list[i] = stamp({...last, text: ...})`），
   * 唯一原地改的是直播段（`appendSegment` 的 `last.text += text`），而直播尾走
   * `liveEntries`、每帧全量带、不经过这里——两边正好不重叠。
   */
  private jsonOf(entry: object): string {
    const cached = this.entryJson.get(entry)
    if (cached !== undefined) return cached
    const json = JSON.stringify(entry)
    this.entryJson.set(entry, json)
    return json
  }

  /**
   * 重连补帧。
   *
   * @param after - 客户端已经收到的最后一帧 seq（0 或负数 = 要全量）
   * @returns 该补发的帧文本（按 seq 升序，原样）；接不上（要全量）时返回 null
   */
  resume(after: number): string[] | null {
    if (!Number.isFinite(after) || after <= 0) return null
    const oldest = this.oldestSeq
    const newest = this.newestSeq
    // 客户端手上的 seq 落在缓冲窗口之外就没法补：比最老还旧 = 已经滚出去了；
    // 比最新还新 = 宿主这一进程重启过（seq 从头来过），客户端的号是上一世的。
    // 两种都退回「hello + 全量帧」——协议里给接不上的客户端准备的就是这条路。
    if (oldest === null || newest === null || after < oldest || after > newest) return null
    const out: string[] = []
    for (const frame of this.buffer) {
      if (frame.seq > after) out.push(frame.text)
    }
    return out
  }
}
