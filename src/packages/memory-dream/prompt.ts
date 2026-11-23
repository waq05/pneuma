/**
 * 做梦指令：一轮做梦时模型看到的全部话术。
 *
 * 只写两个函数，产物都是纯字符串（不读磁盘、不看配置）：
 *   - {@link dreamSystemPrompt}：身份、边界、四步做法、这一轮能看到的条目快照；
 *   - {@link dreamPrompt}：`followup` 那一句开工口令。
 *
 * 为什么条目快照放进系统提示：做梦每轮新建一条会话，前缀缓存本来也命中不了；
 * 放系统提示里与「四步做法」挨着读，模型不容易把快照当成用户安排的任务。
 *
 * 内容刻意短：做梦是后台轮，模型读得越少越不容易自作主张；细节都靠工具现场去查。
 *
 * @module dsc/plugins/memory-dream/prompt
 */
import type { DreamBrief, DreamCellView, DreamPendingView, MemoryTarget, MemoryType } from '@pneuma/runtime/contract.js'

/** 各格在提示词里的叫法（工具参数仍用 global / user / workspace 原名）。 */
const TARGET_LABELS: Record<MemoryTarget, string> = {
  global: '全局',
  user: '用户',
  workspace: '本工作区',
}

/** 各类型在提示词里的叫法。 */
const TYPE_LABELS: Record<MemoryType, string> = {
  fact: '事实',
  feedback: '反馈',
  reference: '参考',
}

/** 条目最多列这么多行：再多就只列前一段，剩下的说明条数。 */
const MAX_CELL_LINES = 120

/** 一条条目的展示行：`- [本工作区/事实] 构建先跑 build 再跑 check-core`。 */
function cellLine(cell: DreamCellView): string {
  const type = cell.type === undefined ? '事实' : TYPE_LABELS[cell.type]
  return `- [${TARGET_LABELS[cell.target]}/${type}] ${cell.text}`
}

/** 条目快照：一条一行；空的时候明说「一条都没有」。 */
function renderCells(cells: readonly DreamCellView[]): string {
  if (cells.length === 0) return '（现在一条记忆都没有。）'
  const lines = cells.slice(0, MAX_CELL_LINES).map(cellLine)
  if (cells.length > MAX_CELL_LINES) lines.push(`- ……还有 ${String(cells.length - MAX_CELL_LINES)} 条没列。`)
  return lines.join('\n')
}

/**
 * 待沉淀队列：一条一行，只给模型看 `target` / `type` / 正文。
 *
 * 为什么不把 `id` 与入队时间写进去：`id` 是工具入口删除队列条目用的内部键，模型看到
 * 就会开始在回话里抄它（还会抄错）；时间对「写不写」这个判断没有用。落盘后删哪条、
 * 留哪些，由记忆包按正文匹配自己算（见 `memory/index.ts` 的 `dreamBoundaryOf`）。
 */
function renderPending(items: readonly DreamPendingView[]): string {
  if (items.length === 0) return '（这一轮没有排队等你落盘的事实。）'
  return items
    .map((item) => `- [${TARGET_LABELS[item.target]}/${TYPE_LABELS[item.type]}] ${item.content}`)
    .join('\n')
}

/**
 * 做梦轮的系统提示。
 *
 * @param brief - 开工时拿到的现场快照（`beginDream` 的返回）。
 */
export function dreamSystemPrompt(brief: DreamBrief): string {
  return [
    '你是「做梦器」：主会话空闲时，你在后台给长期记忆做一轮维护。这不是在回答用户，',
    '用户看不到你的话，所以别写「好的」「我先看看」这类客套，直接干活。',
    '',
    `工作区：${brief.cwd}`,
    '',
    '【你现在能看到的记忆条目】',
    renderCells(brief.cells),
    '',
    '【待沉淀队列】',
    '这些是主回合排队、等你在做梦时落盘的事实：用 memory 的 add 一条一条写进对应格子；',
    '写不下就留着，下一轮还会给你（队列里没写的不会丢，也不会因为额度满就跳过）。',
    renderPending(brief.pending ?? []),
    '',
    '【只准动这些条目】',
    '1. 工具只用 memory、session_search、read、grep（别的调用会被拒）。',
    '2. 要改条目只准用 memory 工具的 replace / remove，并用 old_text 精确命中上面某一条；',
    '   新增只准新增上面【待沉淀队列】里的事实（一条 add 对应一条，格子要对）；整段重写某一格、',
    '   清空、新增队列之外的条目都不准。',
    '3. 额度写满会被整次拒绝：先把同类条目合并成一条再写，别硬塞，也别删条目腾地方。',
    '4. 没有真正该改的就立刻收工：这一轮的目标是维护记忆，不是凑数。',
    '',
    '【四步做完就收工】',
    '- 回顾：先用 session_search / read 查支持某条记忆的原始依据，确认它还成立。',
    '- 纠正：不成立、说法过时、与代码现状冲突的，改写或删掉（replace / remove）。',
    '- 抽象：几条同一件事的零碎事实，合并成一条更结实的事实（先 replace 一条再 remove 其余）。',
    '- 补料：某条缺关键前提或出处、补上才站得住的，用 replace 把它补全。',
    '',
    '收工时用一句话说明：动了哪几条、为什么；一条都没动就直说「这一轮没东西可做」。',
  ].join('\n')
}

/**
 * 开工口令（`followup` 的正文）。
 *
 * 为什么单独一条而不是并进系统提示：`followup` 才是真正唤起回合的那句话；系统提示
 * 只管「你是谁、有什么」，两者分开以后换做法不用动消息流。
 */
export function dreamPrompt(): string {
  return '现在开始这一轮做梦。按系统提示里的四步做：回顾、纠正、抽象、补料；没有真正该改的就直接说「这一轮没东西可做」收工，别硬改。'
}
