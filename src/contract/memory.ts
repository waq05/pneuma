/**
 * 契约分域：memory
 *
 * 长期记忆的纯类型（分格、条目、配置、写入选项）。定义从
 * `src/packages/memory/memory.ts` 搬来（逐字未改）：契约层不再依赖功能包，
 * 服务契约（`services/types.ts`）与界面侧都能直接用这些名字。
 *
 * 本文件必须保持 Node-free（浏览器侧会 import）：只有类型，不 import 任何 Node 内置模块。
 *
 * @module dsc/contract/memory
 */

/** 记忆分格。`global` 是跨项目的事实，`user` 是用户本人，`workspace` 只属于当前仓库。 */
export type MemoryTarget = 'global' | 'user' | 'workspace'

/**
 * 记忆条目的类型（照 ZCode 的类型枚举收成三档）：
 *   - `fact`：默认档，客观事实（构建命令、仓库布局这类）；
 *   - `feedback`：用户纠正 / 确认过的做法，正文建议带 Why 与 How to apply；
 *   - `reference`：外部资料 / 出处指针，本身不是结论。
 *
 * 存储形状向后兼容：只有非默认类型才在条目前加 `[feedback] ` / `[reference] ` 前缀，
 * 老的纯文本条目（没有前缀）一律读成 `fact`，文件不必迁移。
 */
export type MemoryType = 'fact' | 'feedback' | 'reference'

/** 一条写入操作。`replace` 与 `remove` 靠 `oldText` 定位条目。 */
export interface MemoryOperation {
  action: 'add' | 'replace' | 'remove'
  target: MemoryTarget
  /** `add` / `replace` 的新内容。 */
  content?: string
  /** `replace` / `remove` 要动的条目里的片段（只允许唯一匹配）。 */
  oldText?: string
  /** 条目类型；不填按 `fact`（`replace` 不填时沿用原条目的类型）。 */
  type?: MemoryType
}

/** 一格现在的样子。 */
export interface MemoryCell {
  target: MemoryTarget
  filePath: string
  /** 磁盘上已有的条目（原样，没过安检）。 */
  entries: string[]
  /** 已用字数（连分隔符一起算）。 */
  used: number
  /** 这一格的字数上限。 */
  limit: number
  /** 文件还不存在（第一次写入时才创建）。 */
  missing: boolean
  /** 读这份文件时发现的毛病（比如被外面改过，已备份）。 */
  problem: string
}

/** 长期记忆的全部可调值（插件配置 `memory` 那一节读出来的形状）。 */
export interface MemoryConfig {
  /** 总开关：关掉之后既不注入也不许写，文件原样留在盘上。 */
  enabled: boolean
  /** `user` 这一格参不参与（关掉等于不认识用户偏好）。 */
  userProfile: boolean
  /** `workspace` 这一格参不参与。 */
  workspace: boolean
  /** 三格各自的中文字数上限（含 `§` 分隔符）。 */
  limits: Record<MemoryTarget, number>
  /** 每次写入都要用户点头（默认关：点头点到模型懒得记，记忆就废了）。 */
  writeApproval: boolean
  /**
   * 主回合写记忆降频：只直写 `feedback` / `remove` / 用户明确要求记的事，其余排队等做梦。
   *
   * 为什么用布尔而不是 `'off' | 'feedback-only' | 'auto'` 字符串枚举：设置页只有一个
   * switch，枚举会在「开关 ↔ 字符串」之间多一层映射，而多出来的那几档现在没有产品含义。
   * 将来真要加中间档，再把这个字段升级成枚举（读侧按 `true` / 字符串都兼容即可）。
   */
  feedbackOnly: boolean
  /** 每隔多少轮用户发言做一次无人值守复盘。0 = 不做。 */
  reviewEveryTurns: number
  /** 复盘开关（默认关：回合末复盘交给后台做梦，只有不想开做梦的人才需要它）。 */
  reviewEnabled: boolean
  /** 会话打开时自动做一次保守整理（只移不删）。 */
  pruneEnabled: boolean
  /** 多久没被引用（也没被用过）算陈旧，整理时移进归档区。0 = 只要没被引用就移。 */
  pruneAfterDays: number
  /**
   * 一格用到百分之多少开始允许「指针降级」：把长条目改写成一行动指针，正文搬进 `notes/`。
   * 默认 90；填 0 等于关掉降级。
   */
  demoteAtPercent: number
  /** 注入时记忆栏的行数上限（超了截断并说明，不动磁盘）。 */
  maxIndexLines: number
  /** 注入时记忆栏的字符数上限。 */
  maxIndexChars: number

  // ── 知识库（M5）────────────────────────────────────────────────────────────
  //
  // 六个字段与其它配置字段一样是**必填**：默认值只在 `DEFAULT_MEMORY_CONFIG` 里定义一次
  // （`packages/memory/memory.ts`），`readConfig` 负责把配置里读到的值夹进区间。写成必填
  // 是为了让「漏填」在 `tsc` 阶段就红，而不是让知识库静默关着。

  /**
   * 知识库总开关（M5，默认 false）。
   *
   * 关着时 `wiki` 工具的 write / archive 拒收、索引不注入；read / list / stat 照常可用
   * （页面已经在盘上，读了有用）。
   */
  wikiEnabled: boolean
  /** 知识库页数上限（默认 200，`readConfig` 夹 10..500，与台账上限 500 对齐）。 */
  wikiMaxPages: number
  /** 知识库总字节上限（默认 524288 = 512 KB，`readConfig` 夹 65536..16777216）。 */
  wikiTotalBytes: number
  /** 单页 UTF-8 字节上限（默认 8192 = 8 KB，`readConfig` 夹 1024..65536，且不超过总上限）。 */
  wikiMaxPageBytes: number
  /** 索引注入行数上限（默认 30，含省略行；`readConfig` 夹 5..200）。 */
  wikiInjectLines: number
  /** 每轮做梦最多写几页（默认 2；`readConfig` 夹 0..10，0 = 只读不建）。 */
  wikiPagesPerDream: number
}

/** 一批操作的结果。 */
export interface MemoryWriteResult {
  ok: boolean
  /** 失败原因（给人看的话）。 */
  error: string
  /** 每条操作各自的结果说明，长度与入参一致；失败时是空数组。 */
  notes: string[]
  /** 涉及的格子现在的样子（失败时也回吐，让模型当场看到该合并什么）。 */
  cells: MemoryCell[]
}

/**
 * 一条记忆的出处：谁写的、哪条会话、什么时刻。
 *
 * M3 起每次落盘成功后由调用方（`memory/index.ts`）记进 `~/.dsc/memory/.origin.json`，
 * 供核对候选判断「这条是不是新写进来、还没人核对过」。
 */
export interface WriteOrigin {
  /** 发起写入的会话 id；服务侧人工写入没有会话，用空串。 */
  sessionId: string
  /** 发起写入的会话文件路径；不知道时用空串。 */
  file: string
  /** 写入时刻（毫秒）。 */
  at: number
  /** 谁写的：做梦轮 / 普通 agent 会话 / 服务侧（设置页、脚本）。 */
  source: 'dream' | 'agent' | 'user'
}

/** 落盘的选项。 */
export interface WriteOptions {
  /** 各格上限。 */
  limits?: Partial<Record<MemoryTarget, number>>
  /** 只允许 add：无人值守的自动复盘走这条路，不许删改既有条目。 */
  addOnly?: boolean
  /** 外部改动检测，默认开。关掉就等于允许盖掉别人的编辑。 */
  guardDrift?: boolean
  /**
   * 这次写入的出处；只是透传字段，`applyMemoryOperations` 不消费、也不落台账
   * （台账由调用方在落盘成功后记，见 `memory/index.ts`）。
   */
  origin?: WriteOrigin
  /** 降级线（百分比）。不传按默认 90；0 = 关掉降级（指针形式的 replace 一律拒）。 */
  demoteAtPercent?: number
  /**
   * 这个工作区里某个 slug 的知识库页存不存在（M5 的 wiki 指针降级用）。
   *
   * `planOperations` 是纯函数、没有 cwd，所以由 `applyMemoryOperations` 用
   * `existsSync(wikiFileOf(cwd, slug))` 造一个闭包传进去；单测可以直接传假函数。
   */
  wikiPageExists?: (slug: string) => boolean
}

/**
 * 一条能看到的记忆条目（做梦轮开工时给的料）。
 *
 * 与 {@link MemoryCell} 的区别：Cell 是「一格 + 文件路径 + 额度」的现状，这里只挑
 * 做梦真正要看的三个事实（哪格、什么类型、正文）。M2/M3 加候选集时也复用这个形状。
 */
export interface DreamCellView {
  /** 条目在哪一格。 */
  target: MemoryTarget
  /** 条目类型；不填按 `fact` 理解（与磁盘上「没有前缀 = 事实」一致）。 */
  type?: MemoryType
  /** 条目正文（已去掉 `[类型]` 前缀）。 */
  text: string
  /** 正文长度（字符数，不含前缀与分隔符）：做梦器据此判断还剩多少额度。 */
  chars: number
}

/**
 * 待沉淀队列里的一条：主回合按降频策略没直写、排到做梦时落盘的事实。
 *
 * 为什么放在契约层：写它的是记忆包（工具入口），读它的是做梦包（开工时给料）
 * 与记忆包自己（边界匹配、落盘后删除）。三个位置跨两个功能包，形状只能有一份。
 */
export interface PendingItem {
  /** 队列内唯一 id（只在本机队列里用，给模型看的提示词里不出现）。 */
  id: string
  /** 入队时刻（毫秒）：判过期、淘汰最老的都按它。 */
  at: number
  /** 要写进哪一格。 */
  target: MemoryTarget
  /** 条目类型。 */
  type: MemoryType
  /** 条目正文。 */
  content: string
  /** 入队时那条会话的 id（追溯用；会话可能早关了，不保证还能打开）。 */
  sessionId?: string
  /** 为什么进队：现在只有写记忆降频这一种，留成字面量便于以后加别的来源。 */
  reason: 'write-policy'
}

/**
 * 做梦轮看到的一条待沉淀事实：提示词里只给这三样，不给内部 `id` 与入队时间。
 *
 * 与 {@link PendingItem} 分开是因为两者受众不同：模型看到的是「要写什么」，
 * 工具入口删队列条目要的是 `id`。做梦器不碰队列文件，它只拿到这份视图。
 */
export interface DreamPendingView {
  /** 队列内唯一 id：做梦轮落盘后按它从队列里删。 */
  id: string
  /** 写进哪一格。 */
  target: MemoryTarget
  /** 条目类型。 */
  type: MemoryType
  /** 条目正文。 */
  content: string
}

/** 核对判定的三种结论。 */
export type VerifyVerdict = 'confirmed' | 'corrected' | 'dropped'

/**
 * 做梦轮看到的一条核对候选（M3）。
 *
 * 候选由记忆包在开工时算好（`memory-verify.ts` 的 `verifyCandidates`），做梦轮只准对
 * 这些条目给判定、也只准改写/删除这些条目——提示词里只渲染格子、类型、正文与原因，
 * 内部 `key` 不给模型看。
 */
export interface DreamCandidateView {
  /** 内部键（与 `.usage.json` / `.verify.json` 同一把尺子）；提示词里不许渲染它。 */
  key: string
  /** 条目在哪一格。 */
  target: MemoryTarget
  /** 条目类型（正文已去掉类型前缀）。 */
  type: MemoryType
  /** 条目正文（去前缀）。 */
  text: string
  /** 为什么进候选。`demote` = 这一格额度紧张、这条偏长，可以改写成指针（正文搬进 notes/）。 */
  reason: 'demote' | 'stale' | 'dead-weight' | 'fresh'
  /** 这条条目是谁在什么时候写的（没有台账就没有这个字段）。 */
  origin?: { file: string; sessionId: string; at: number }
}

/** 一轮做梦核对判定的计数。 */
export interface DreamVerdictTally {
  confirmed: number
  corrected: number
  dropped: number
}

/**
 * 一次做梦的输入：做梦轮开工时由记忆服务交出去的那一份现场快照。
 *
 * M1 是「工作区 + 会话 + 开工时刻 + 条目快照」四样；M2 加 `pending`（待沉淀队列）；
 * M3 加 `candidates`（核对候选）。新字段都是**可选**的：M1/M2 的调用点与包级测试
 * 不用改形状，做梦器按 `?? []` 处理即可。
 */
export interface DreamBrief {
  /** 这一轮针对的工作区（`workspace` 那一格与 dream 会话都按它取）。 */
  cwd: string
  /** 这一轮做梦用的会话 id：记忆工具按它认「这是做梦轮」。 */
  sessionId: string
  /** 开工时刻（毫秒）。 */
  startedAt: number
  /** 开工那一刻三格里的条目快照，一条一格。 */
  cells: DreamCellView[]
  /** 主回合排队等落盘的事实（最多 20 条）；没有队列时是空数组或省略。 */
  pending?: DreamPendingView[]
  /** 这一轮要核对的候选（最多 5 条，已按 demote > stale > dead-weight > fresh 排序）；没有时省略。 */
  candidates?: DreamCandidateView[]
  /**
   * 知识库现状（M5）：只在 `wikiEnabled === true` 时给，关着时字段缺席，旧调用方零改动。
   */
  wiki?: DreamWikiView
}

/**
 * 一轮做梦的账：落在 `~/.dsc/memory/.dreams.json` 的 `records` 里。
 *
 * 为什么账本全局一份、记录里带 `cwd`：预算按全局算（多个工作区不叠加放大每日轮数），
 * 同时每轮归属哪个工作区还得看得见。
 */
export interface DreamRecord {
  /** 这一轮的 id（与 dream 会话文件同名：事后想翻日志，拿它就能找到文件）。 */
  id: string
  /** 做梦会话 id（工具写入的归属）。 */
  sessionId: string
  /** 这一轮针对的工作区。 */
  cwd: string
  /** 开工时刻（毫秒）。 */
  startedAt: number
  /** 收工时刻；还在跑、或进程被杀时没有。 */
  endedAt?: number
  /** 收尾判定：做完 / 没料可做跳过 / 被用户打断 / 出错。 */
  outcome: 'done' | 'skipped' | 'aborted' | 'failed'
  /** 这一轮里工具调用的次数（工具名 → 调用次数）。 */
  ops: Record<string, number>
  /** 发了几次模型请求。 */
  requests: number
  /** 这一轮花的输入 token（端点没上报时没有）。 */
  inputTokens?: number
  /** 这一轮花的输出 token（端点没上报时没有）。 */
  outputTokens?: number
  /** dream 会话文件路径；一轮都没说话（文件没落盘）时没有。 */
  file?: string
  /** 这一轮被接受的核对判定计数（M3）；没有核对的轮不写这个字段。 */
  verdicts?: DreamVerdictTally
  /** 失败原因（`outcome === 'failed'` 时有）。 */
  error?: string
}

// ── 知识库（M5）──────────────────────────────────────────────────────────────
//
// 知识库是「跨来源整理」的一层：一页 Markdown 由 ≥2 个文件来源拼出结论，页与页之间用
// slug 互链。存储层（`packages/memory/memory-wiki.ts`）负责落盘与解析，这里只放跨包
// 复用的形状——工具入参、列表视图、`stat` 读数、做梦时的索引视图。

/**
 * 知识库页面：做梦轮用 `wiki` 工具的 write 动作交进来的原始输入。
 *
 * 正文不写 front matter（那几个头部字段由存储层按本结构渲染）；`updated` 也是写入时刻
 * 生成的，调用方不用给。
 */
export interface WikiPageInput {
  /** 页面文件名（不含 `.md`），字符集与 M4 指针一致：字母 / 数字 / 中文 / 下划线 / 短横线。 */
  slug: string
  /** 页标题（一行，进 `list`；注入索引只用 slug + summary，见 Q1 口径）。 */
  title: string
  /** 一句话摘要（一行，进索引；正文首行不稳，所以显式要求）。 */
  summary: string
  /** 至少 2 个**不同**来源；`path` 或 `path:行号`。 */
  sources: string[]
  /** 页间链接（目标页的 slug），每个目标必须已存在。 */
  links?: string[]
  /** 正文（Markdown），不许以 `---` 开头。 */
  body: string
}

/**
 * 一页的元数据（索引、列表、`stat` 用）。
 *
 * 正文不在这里：要正文走 `read`。`bytes` 是整页（front matter + 正文）的 UTF-8 字节数，
 * 与三道刹车里的单页上限同一把尺子。
 */
export interface WikiPageView {
  slug: string
  title: string
  summary: string
  sources: string[]
  links: string[]
  /** 最后一次写入的日期 `YYYY-MM-DD`；手抄进来的页没有这个字段时是空串。 */
  updated: string
  /** 整页 UTF-8 字节数。 */
  bytes: number
  /** 被 `read` 过几次（来自台账 `.wiki.json`）。 */
  reads: number
}

/** `/memory wiki stat` 的读数（工具侧 `stat` 动作同口径）。 */
export interface WikiStat {
  /** 知识库当前是开还是关（由配置决定；关着时其余读数照样给，便于人工判断盘上有什么）。 */
  enabled: boolean
  /** 好页数（坏页不计，坏页单独报）。 */
  pages: number
  /** 好页总字节数。 */
  bytes: number
  /** `index.md` 现有的行数。 */
  indexLines: number
  /** `index.md` 的 UTF-8 字节数。 */
  indexBytes: number
  /** 读不出来或缺字段、连来源都不够 2 个的页数（列表与索引都会跳过它们）。 */
  brokenPages: number
  /** `.archive/` 里的页数（只移不删，删不掉的证据都在这里）。 */
  archived: number
}

/**
 * 做梦开工时给知识库的索引视图。
 *
 * 只给「已排序的索引行」，不给整页正文：做梦轮要的是「盘上已经有什么」，避免建同义页；
 * 真要看某一页细节，用 `wiki` 工具的 read 动作。
 */
export interface DreamWikiView {
  enabled: boolean
  /** 好页数。 */
  pages: number
  /** 已按读次数排序、最多 60 行，未渲染成文本。 */
  index: string[]
}

