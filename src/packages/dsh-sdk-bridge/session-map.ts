/**
 * 会话映射表：DSH 的 `sessionId` ↔ numa 的会话 jsonl 绝对路径。
 *
 * 为什么要这一层：DSH 的 `sessionId` 是不透明字符串，numa 认的会话标识是 jsonl
 * 路径（`contract/snapshot.ts:149`）。bridge 必须自己记一张表，`session/resume`
 * 才有路径可 `ctx.session.open`（设计 §5.4）。
 *
 * 本模块只管「存 / 取」，不管「允不允许再开第二条」：一进程一会话的政策由
 * `handlers.ts` 判断并回 -32600，因为那里才拿得到请求 id、才能回协议帧。
 *
 * @module @pneuma/dsh-sdk-bridge/session-map
 */
import { randomUUID } from 'node:crypto'

/** 一条绑定：DSH 会话 id、它对应的 numa 会话文件、以及最近一次投递的 messageId。 */
export interface SessionBinding {
  /** 客户端给的 DSH 会话 id（不透明字符串）。 */
  readonly sessionId: string
  /** 这条会话的 jsonl 绝对路径。 */
  readonly filePath: string
  /**
   * 最近一次 `session/query` / `session/prompt` 返回给客户端的 messageId。
   *
   * `followup()` 返回 void（`types.ts:873`），拿不到真实 id，所以这个值只是
   * bridge 自己造的那一个，供后续批次做「这条消息后来怎么样了」的对照。
   */
  lastMessageId: string | null
}

/** 映射表对外的读写面。 */
export interface SessionMap {
  /** 已绑定的会话条数；一进程一会话的正常值是 0 或 1。 */
  readonly size: number
  /** 唯一绑定会话的 id；一条都没有时 undefined（用来判「换了一条会话」）。 */
  soleSessionId(): string | undefined
  /** 按 DSH 会话 id 取 jsonl 路径；没绑过返回 undefined。 */
  filePathFor(sessionId: string): string | undefined
  /** 记下一条绑定。重复绑同一个 id 会覆盖路径（正常情况下不会发生）。 */
  bind(sessionId: string, filePath: string): void
  /** 记下最近一次投递的 messageId。 */
  rememberMessageId(sessionId: string, messageId: string): void
  /** 取最近一次投递的 messageId；没有投递过返回 undefined。 */
  lastMessageIdFor(sessionId: string): string | undefined
}

/**
 * 造一个 messageId。
 *
 * 为什么由 bridge 自己造：`followup()` 不返回 id，DSH 协议又要求 `session/query`
 * 回一个可对账的 messageId（设计 §7.3）。UUID v4 足够避免同进程内碰撞。
 *
 * @returns 36 字符的 UUID 字符串。
 */
export function newMessageId(): string {
  return randomUUID()
}

/**
 * 建一张空的会话映射表。
 *
 * @returns 映射表实例（每个 bridge 进程一份，不跨进程共享）。
 */
export function createSessionMap(): SessionMap {
  const bindings = new Map<string, SessionBinding>()

  return {
    get size(): number {
      return bindings.size
    },

    soleSessionId(): string | undefined {
      // 一进程一会话：表里最多一条，取第一个就是「那一条」。
      for (const sessionId of bindings.keys()) return sessionId
      return undefined
    },

    filePathFor(sessionId: string): string | undefined {
      return bindings.get(sessionId)?.filePath
    },

    bind(sessionId: string, filePath: string): void {
      const existing = bindings.get(sessionId)
      if (existing !== undefined) {
        // 同一个 id 重绑：保留已经记下的 messageId，别丢对账线索。
        bindings.set(sessionId, { sessionId, filePath, lastMessageId: existing.lastMessageId })
        return
      }
      bindings.set(sessionId, { sessionId, filePath, lastMessageId: null })
    },

    rememberMessageId(sessionId: string, messageId: string): void {
      const existing = bindings.get(sessionId)
      if (existing === undefined) return
      existing.lastMessageId = messageId
    },

    lastMessageIdFor(sessionId: string): string | undefined {
      return bindings.get(sessionId)?.lastMessageId ?? undefined
    },
  }
}
