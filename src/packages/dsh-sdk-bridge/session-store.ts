/**
 * SDK 会话绑定的持久化：客户端 `sessionId` ↔ numa 会话 jsonl。
 *
 * 为什么必须落盘：`session/resume` 可能发生在**另一个进程**——SDK 客户端重启后拿同一个
 * sessionId 回来，上一进程的内存映射已经不在了。只认内存映射的话，恢复会回 `-32602`，
 * 明明日志还在磁盘上却读不回来（`gaps-e2e` 抓到的正是这一条）。
 *
 * 文件：`<DSC_HOME>/sdk-sessions.json`，形状
 * `{ "version": 1, "bindings": [ { "sessionId": "...", "filePath": "..." } ] }`。
 * 路径用 `core/path-policy` 的 `dscPath` 生成，不硬拼 HOME。
 *
 * 读写一律 **best-effort**：写失败只往 stderr 打一行，绝不让协议请求失败（映射丢了的
 * 后果是「这个进程里 resume 不回去」，比让 initialize 直接崩掉轻）。
 *
 * @module @pneuma/dsh-sdk-bridge/session-store
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { dscPath } from '@pneuma/runtime/core/path-policy.js'

/** 落盘的一条绑定。 */
export interface PersistedBinding {
  /** 客户端给的 DSH 会话 id（不透明字符串）。 */
  readonly sessionId: string
  /** 这条会话的 jsonl 绝对路径。 */
  readonly filePath: string
}

/** 绑定存储在本模块用到的两个动作。 */
export interface SessionStorePort {
  /** 记一条绑定（同 id 覆盖）。写失败只打 stderr。 */
  remember(sessionId: string, filePath: string): void
  /**
   * 按客户端 sessionId 查落盘的绑定。
   *
   * @returns 找到且文件存在 → `{ filePath }`；找到但文件已经不在 → `{ missing }`；
   *   根本没记过 → undefined。
   */
  lookup(sessionId: string): { readonly filePath: string } | { readonly missing: string } | undefined
}

/** 落盘位置：DSC_HOME 下的固定文件名。 */
const STORE_FILE = dscPath('sdk-sessions.json')

/** 最多留这么多条：一进程一会话，正常远用不到；只防手改出一个无限长的文件。 */
const MAX_BINDINGS = 100

/**
 * 读文件里的全部绑定（不做存在性过滤）。
 *
 * 坏文件、半截 JSON、字段类型不对一律当空：映射表坏了只会让 resume 回一条参数错，
 * 不该把整个 bridge 启动拖垮。
 */
function readBindings(): PersistedBinding[] {
  try {
    const doc = JSON.parse(readFileSync(STORE_FILE, 'utf8')) as { bindings?: unknown }
    if (!Array.isArray(doc.bindings)) return []
    const bindings: PersistedBinding[] = []
    for (const raw of doc.bindings) {
      if (raw === null || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      if (typeof item.sessionId !== 'string' || item.sessionId === '') continue
      if (typeof item.filePath !== 'string' || item.filePath === '') continue
      bindings.push({ sessionId: item.sessionId, filePath: item.filePath })
    }
    return bindings
  } catch {
    return []
  }
}

/** 写回全部绑定；失败只打 stderr（resume 退化成「只能本进程恢复」，不影响当前请求）。 */
function writeBindings(bindings: PersistedBinding[]): void {
  try {
    mkdirSync(dirname(STORE_FILE), { recursive: true })
    writeFileSync(STORE_FILE, `${JSON.stringify({ version: 1, bindings }, null, 2)}\n`, 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[dsh-sdk-bridge] 会话映射写不进去（${message}）：resume 只在本次进程内可用\n`)
  }
}

/**
 * 建一个真实落盘的绑定存储。
 *
 * 为什么不把落盘塞进 `createSessionMap()` 的 `bind()`：单元测试拿假会话 id 与假路径
 * 建映射表，`bind()` 一写就会把 `/fake/...` 灌进开发者真实的 `~/.dsc`。落盘只由 bridge
 * 装配时注入，测试的假 deps 不提供这个口子，天然不碰盘。
 */
export function createSessionStore(): SessionStorePort {
  return {
    remember(sessionId: string, filePath: string): void {
      const rest = readBindings().filter((item) => item.sessionId !== sessionId)
      writeBindings([...rest, { sessionId, filePath }].slice(-MAX_BINDINGS))
    },

    lookup(sessionId: string): { readonly filePath: string } | { readonly missing: string } | undefined {
      const all = readBindings()
      const hit = all.find((item) => item.sessionId === sessionId)
      // 顺手清掉失效绑定（路径已经不存在的），别让文件无限长；同一次写里完成，
      // 少一次磁盘往返。命中但文件不在时也要清，并在返回值里说清「文件没了」。
      const live = all.filter((item) => existsSync(item.filePath))
      if (live.length !== all.length) writeBindings(live)
      if (hit === undefined) return undefined
      if (!existsSync(hit.filePath)) return { missing: hit.filePath }
      return { filePath: hit.filePath }
    },
  }
}
