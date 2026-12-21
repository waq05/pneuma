/**
 * World-state 的纯逻辑与类型：把「会变、值得留在上下文里的状态」做成可比较的分段。
 *
 * 为什么要有这一层（2026-12 上下文重构）：
 *   - 指令文件、技能目录、模型、环境这类状态过去拼在系统提示词里或每轮重发在请求末尾；
 *     它们一变，服务端前缀缓存从变化点起整段失效。把它们作为**会话状态记录**追加进历史，
 *     首轮发全量、之后只发变化（替换/撤销），前缀保持稳定。
 *   - 比较基线不另存状态条目：基线从「当前可见的 context 消息」派生（见
 *     {@link collectWorldStateEntries}），这样 compact / rewind / 崩溃都自然一致。
 *
 * 纯函数模块：不 import session / 插件，只做类型、稳定序列化、哈希、截断与批次文本。
 *
 * @module dsc/core/world-state
 */
import { createHash } from 'node:crypto'

/** 一条状态段要读什么（由 world-state 插件构造；session 用泛型避免 core 循环依赖）。 */
export interface WorldStateScope<S = unknown> {
  session: S
  sessionId: string
  cwd: string
  /** 这次请求组装时刻（毫秒）。同步函数里不许再读 Date.now()/new Date()。 */
  now: number
  /** 这个 agent 实际用的模型身份；子代理传工牌模型。 */
  route?: { provider: string; model: string }
  /**
   * 状态读取归属会话（缺省 = `session`）：队友会话把 world-state 记录写进自己的历史，
   * 但模式 / 沙箱 / 权限 / 目标 / 角色设定等状态归派它的 owner 会话；段读状态用它。
   */
  stateSession?: S
}

/**
 * 一个 history 通道的状态段：首轮全量、之后只发变化。
 *
 * 约定：
 *   - `read` 返回**比较快照**（小的、可 JSON 序列化的结构；不放发给模型的正文）；
 *     返回 null = 该状态当前不存在（撤销）。
 *   - `renderFull` / `renderChange` 返回最终发给模型的完整文本块（自带 `## 标题`）；
 *     `renderChange` 收到 `next === null` 时表示该状态被撤销。
 *   - `version` 变了等于「快照语义变了」：该段下次按全量重发。
 *   - `read/render` 必须同步、确定性、可重入（重试与 invariant 校验可能重复调用）。
 */
export interface WorldStateSection<S = unknown, T = unknown> {
  id: string
  /** 同一批 context 里的渲染顺序（小的在前） */
  order: number
  /** 快照/渲染语义版本；缺省 1 */
  version?: number
  /** 该段正文的字符硬上限（确定性截断） */
  budget?: number
  read(scope: WorldStateScope<S>): T | null
  renderFull(scope: WorldStateScope<S>): string | null
  renderChange(next: T | null, prev: T, scope: WorldStateScope<S>): string | null
}

/** 一条 context 记录里的状态项（写进会话日志，同时供基线派生）。 */
export interface WorldStateContextItem {
  /** 段 id（instructions / skills / model / environment / …） */
  id: string
  /** 发给模型的完整正文（自带标题与替换/撤销说明） */
  text: string
  /** true = 全量（首次 / 版本变化 / 重新出现） */
  full?: boolean
  /** 该段在写入时的语义版本 */
  version?: number
  /** 比较快照的稳定哈希（空串 = 撤销/无状态） */
  hash?: string
  /** 比较快照本体；用于后续请求派生比较基线 */
  snapshot?: unknown
}

/** 派生出的「上次已送达快照」。 */
export interface WorldStateDeliveredEntry {
  version: number
  hash: string
  snapshot: unknown
}

/** 消息上挂的隐藏状态（发请求前由 serializeMessages 剥掉）。 */
export type WorldStateMessageState = Record<string, WorldStateDeliveredEntry>

/** 批次文本抬头：说明这是程序附上的状态，不是用户发言，且同名最新为准。 */
const BATCH_HEAD =
  '（以下为程序在本次请求前自动附上的会话状态，不是用户发言。' +
  '同名状态以最新一条为准；标注「更新/替换/撤销」的只作用于之前那份同名状态。）'

/** 批次文本结尾（沿用现有「非用户发言」尾注的措辞）。 */
export const WORLD_STATE_TAIL_NOTE = '（本条是程序自动附上的，不是用户发言）'

/** 把一批状态段正文拼成一条发给模型的 user 消息文本。 */
export function formatContextBatch(texts: readonly string[]): string {
  const body = texts
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n\n')
  if (body === '') return ''
  return `${BATCH_HEAD}\n\n${body}\n\n${WORLD_STATE_TAIL_NOTE}`
}

/** 一条状态段这一批的展示动作（界面卡与日志对账用）。 */
export type WorldStateViewAction = 'full' | 'replace' | 'revoke'

/** 状态批次卡里的一段摘要。 */
export interface WorldStateSectionView {
  id: string
  action: WorldStateViewAction
  /** 这一段的正文长度（trim 后，字符） */
  chars: number
  /** 这一段的前 200 字（认出是哪段用；没有正文就没有） */
  preview?: string
}

/** 一批 world-state 更新的展示摘要（只给卡片，不上 wire）。 */
export interface WorldStateEntryView {
  sections: WorldStateSectionView[]
  /** 整批消息正文的字符数（含抬头与尾注） */
  chars: number
}

/** 预览字符数：与上下文注入卡的预览同量级（够认出是哪段，不把日志/内存撑大）。 */
const WORLD_STATE_PREVIEW_CHARS = 200

/** 从一批写入项生成本批次的展示摘要（追加/重放两侧共用同一份，保证逐字段一致）。 */
export function worldStateEntryViewOf(items: readonly WorldStateContextItem[]): WorldStateEntryView {
  const texts = items.map((item) => item.text).filter((text) => text.trim() !== '')
  const sections: WorldStateSectionView[] = []
  for (const item of items) {
    const text = item.text.trim()
    if (text === '') continue
    const action: WorldStateViewAction =
      item.hash === '' && (item.snapshot === null || item.snapshot === undefined)
        ? 'revoke'
        : item.full === true
          ? 'full'
          : 'replace'
    sections.push({
      id: item.id,
      action,
      chars: text.length,
      preview: text.slice(0, WORLD_STATE_PREVIEW_CHARS),
    })
  }
  return { sections, chars: formatContextBatch(texts).length }
}

/**
 * 稳定序列化：对象键按字典序排、数组保序、undefined 字段忽略。
 * 与 JSON.stringify 的区别只在键序——保证同一份快照在不同构造顺序下哈希一致。
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

/** 快照的稳定哈希：sha256 前 16 位十六进制（与 promptHash 同长度，日志/对照好读）。 */
export function worldStateHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 16)
}

/**
 * 头尾保留的确定性截断（沿用指令文件的老口径：留头 70%、尾 20%）。
 * 预算以内原样返回；正文没空间时只按长度切。
 */
export function truncateWorldStateText(text: string, budget: number, fileLabel = '状态段'): string {
  if (!Number.isFinite(budget) || budget <= 0 || text.length <= budget) return text
  const head = Math.floor(budget * 0.7)
  const tail = Math.floor(budget * 0.2)
  const marker = `\n…（${fileLabel} 过长，中间省略）…\n`
  if (head + tail + marker.length >= text.length) return text.slice(0, budget)
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`
}

/**
 * 从当前可见的会话消息里派生每个状态段最后一次送达的快照。
 *
 * 为什么从消息派生而不是另存 `'world-state'` 状态条目：context 记录本身就在历史里，
 * compact / rewind / 重放截掉或保留哪些消息，基线就跟着变——不会出现「state 认为已发、
 * 可见历史却没有」的漂移，也不需要 reset/epoch 原子性协议。
 *
 * @param messages 当前会话的完整消息（`Session.messages`，顺序与模型可见一致）。
 */
export function collectWorldStateEntries(
  messages: readonly { contextKind?: string; contextStates?: WorldStateMessageState }[],
): WorldStateMessageState {
  const delivered: WorldStateMessageState = {}
  for (const message of messages) {
    if (message.contextKind !== 'world-state' || message.contextStates === undefined) continue
    for (const [id, entry] of Object.entries(message.contextStates)) {
      delivered[id] = entry
    }
  }
  return delivered
}
