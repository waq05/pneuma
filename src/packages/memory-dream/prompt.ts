/**
 * 做梦指令：一轮做梦时模型看到的全部话术。
 *
 * 只写两个函数，产物都是纯字符串（不读磁盘、不看配置）：
 *   - {@link dreamSystemPrompt}：身份、边界、这一轮能看到的条目快照 / 核对候选 /
 *     待沉淀队列、规矩与做法；
 *   - {@link dreamPrompt}：`followup` 那一句开工口令。
 *
 * 为什么条目快照放进系统提示：做梦每轮新建一条会话，前缀缓存本来也命中不了；
 * 放系统提示里与「做法」挨着读，模型不容易把快照当成用户安排的任务。
 *
 * 内容刻意短：做梦是后台轮，模型读得越少越不容易自作主张；细节都靠工具现场去查。
 * 提示词里**不出现**内部键（候选的 `key`、队列的 `id`、出处里的会话文件路径）——
 * 模型看到就会开始抄，抄错还会把工具入口的匹配带偏。
 *
 * @module dsc/plugins/memory-dream/prompt
 */
import type { DreamBrief, DreamCandidateView, DreamCellView, DreamPendingView, DreamWikiView, MemoryTarget, MemoryType } from '@pneuma/runtime/contract.js'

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

/** 候选原因的说明（模型据此知道为什么值得核对）。 */
const REASON_LABELS: Record<DreamCandidateView['reason'], string> = {
  demote: '这一格快满了，这条偏长，可降级成指针',
  stale: '久未使用',
  'dead-weight': '注入多轮零引用',
  fresh: '新写入待核对',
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
 * 核对候选：一条一行，只给格子、类型、正文与原因（`key` 与出处文件不渲染）。
 *
 * 这些是这一轮**唯一**可以 `replace` / `remove` 的条目——工具入口会按候选集硬拦，
 * 所以提示词里要把这个边界说清楚，不能只说「只准动给出的条目」。
 */
function renderCandidates(candidates: readonly DreamCandidateView[]): string {
  if (candidates.length === 0) return '（这一轮没有要核对的条目。）'
  return candidates
    .map(
      (candidate) =>
        `- [${TARGET_LABELS[candidate.target]}/${TYPE_LABELS[candidate.type]}] ${candidate.text}（原因：${REASON_LABELS[candidate.reason]}）`,
    )
    .join('\n')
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
 * 知识库索引（M5）：一行一页，直接来自 `readWikiIndexLines` 的口径
 * （`- <slug> —— <summary>（N 源，用过 M 次）`）。
 *
 * 空索引要**明说**：留一段空白会让模型以为「索引没给 = 不用建」，而恰恰是空库时最该建
 * 第一批页。页数 > 0 而索引为空说明索引文件坏了/没写成（`beginDream` 会先重算一次，
 * 仍空就只剩坏页），这时别误报「还没有页面」——让模型先 `wiki list` 看盘上有什么。
 */
function renderWikiIndex(wiki: DreamWikiView): string {
  if (wiki.index.length === 0) {
    return wiki.pages > 0 ? '（索引暂时读不出来，先用 wiki list 看盘上已经有什么。）' : '（还没有知识库页面。）'
  }
  return wiki.index.join('\n')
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
    '【核对候选】',
    '这几条是程序挑出来「该核对」的（最多 5 条）：每条用 memory 的 verdicts 给一个结论。',
    renderCandidates(brief.candidates ?? []),
    '',
    '【待沉淀队列】',
    '这些是主回合排队、等你在做梦时落盘的事实：用 memory 的 add 一条一条写进对应格子；',
    '写不下就留着，下一轮还会给（队列有 200 条上限、30 天过期，不是永久保存）。',
    renderPending(brief.pending ?? []),
    // M5：知识库只在这一轮真的开着时才渲染（`brief.wiki` 缺席 = 设置里关着，整段不出现）。
    ...(brief.wiki?.enabled === true
      ? [
          '',
          '【知识库索引】',
          '这些是已经建好的跨来源页面（这里只有索引，看细节用 wiki 的 read）：',
          renderWikiIndex(brief.wiki),
        ]
      : []),
    '',
    '【规矩】',
    `1. 工具只用 memory、session_search、read、grep${brief.wiki?.enabled === true ? '、wiki' : ''}（知识库开启时才有 wiki；别的调用会被拒）。`,
    '2. 核对：对【核对候选】里每一条用 memory 的 verdicts 给一个结论——confirmed（原样成立）、',
    '   corrected（给新正文 content 与 quote：quote 是你查到的原文片段（transcript / 代码 / 工单），',
    '   必须出现在 content 里）、dropped（不成立，删掉进归档）。',
    '   定位用整条候选正文最稳；同一条正文在多个格子出现时，带上 target 指明哪一格。',
    '3. 降级：候选里标「可降级成指针」的，用 verdicts 的 corrected 改写成一行',
    '   `详见 notes/<文件名>.md —— <摘要>`；<摘要> 必须原样取自这条正文（子串），quote 填同一句摘要；',
    '   旧正文会自动搬进 notes/，正文随时可以用 read 打开。别自己写文件（建知识库页只能用 wiki 的 write）。',
    '   已有知识库页、且这一格到降级线时，指针也可以写成 `详见 wiki/<slug>.md —— <摘要>`（页必须已存在；',
    '   摘要同样原样取自正文，quote 填同一句）；指向不存在的页会被拒。',
    '4. 落盘队列：add 只准新增上面【待沉淀队列】里的事实（一条 add 对一条，格子和类型要对）。',
    '5. 别的 replace / remove 只准动【核对候选】里的条目，越界会被拒。',
    '6. 额度写满整批拒；没有该做的事立刻收工。',
    ...(brief.wiki?.enabled === true
      ? [
          '7. 知识库：只把「跨 ≥2 个来源才拼得出的结论」建页；sources 写文件路径（≥2 个不同来源），',
          '   links 只连已存在的页；正文不超过设置里的单页上限（默认 8 KB）、写结论与出处，别抄原文；每轮写页数有硬预算，超了会被拒。',
          // 依赖 M6-B 的 wiki `missing` 动作（列出被引用但还不存在的页）：动作没实现时工具回执会说
          // 「动作要选一个…」，模型照旧能按索引建页，不会卡死。
          "   建页前先跑 wiki 的 action:'missing'：它列出被别的页引用、但还不存在的页——先补这些缺口，别凭印象新建。",
          '8. 知识库已有同主题页就 write 覆盖更新，别建同义页；确实没用的 archive（只移不删）。',
          '   页核对：索引里 updated 较早的页，用 read 打开正文、按 sources 逐条复核结论还成不成立；',
          '   不成立了就 write 改成现在的事实，整页都过时就 archive。',
          '   主回合不能写库，别试权限之外的调用，该收工就收工。',
        ]
      : []),
    '',
    '【这一轮的活：回顾 → 核对判定 → 消化队列 → 额度紧时降级 → 建/维护知识库】',
    '- 回顾：先用 session_search / read / grep 查支持某条候选的原始依据，确认它还成立。',
    '- 核对判定：每条候选给一个结论；confirmed 不改盘，纠正（改正文）与删除都算判错后的处理。',
    '- 消化队列：把【待沉淀队列】里的事实一条 add 对一条写进对应格子。',
    '- 额度紧时降级：格子快到上限、候选里标「可降级成指针」的，按第 3 条改写成指针行。',
    '- 抽象与补料并进核对：几条同一件事的零碎事实合并成一条，缺关键前提或出处的用 corrected 补全。',
    '- 建/维护知识库：先核对、后建库（知识库关着就跳过这一步）；有缺口先补、updated 较早的旧页按 sources 复核，最后把跨来源的结论写成页，库里的页要能指回来源。',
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
  return '现在开始这一轮做梦。按系统提示里的顺序做：回顾 → 核对判定 → 消化队列 → 额度紧时降级 → 建/维护知识库（库关着就跳过）；没有真正该做的就直接说「这一轮没东西可做」收工，别硬改。'
}
