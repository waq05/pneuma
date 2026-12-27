/**
 * 工作树（受管 worktree）的对外契约：界面读的进度、管理弹窗的行、三个动作。
 *
 * 核心模型只有一句话（docs/voice-input-and-worktree-design.md §5.1）：
 * **worktree 不是新的工作区，它只是会话的 cwd。** 会话的身份仍是 jsonl 与 uuid，
 * 换的只是「在哪跑」。
 *
 * 所以这里有两条界线，写错了会连带一堆界面出错：
 *
 *   - **归属靠 `SessionSummary.worktree.repo`，不靠 cwd。** numa 没有工作区身份，
 *     侧栏按 cwd 分桶；不额外给一条「源仓库」的线索，工作树会话会自己变成一个项目。
 *   - **进度只放「正在创建」那一小片。** worktree 清单不进快照：它要么问 git 要么缓存，
 *     而管理弹窗是点开才用的低频界面，每次点开现拉一次就够（`listWorktrees`）。
 *
 * @module dsc/contract/worktree
 */
import type { UserFileAttachment } from '../core/attachments.js'

/**
 * 创建阶段。
 *
 * 只有两档、没有「失败」：失败时宿主回滚干净并**把记录删掉**、同时把错误抛给调用方，
 * 由输入框下面那行错误提示说话（`git` 的原文尾部会带在消息里）。这样不会留下一条
 * 「等着用户点重试」的悬空记录——重试卡是后面的事，先把「失败不留垃圾」做对。
 */
export type WorktreePhase = 'creating' | 'starting-session'

/** 一条正在进行的创建工作树。创建期间它是界面唯一的数据源（会话那时还不存在）。 */
export interface WorktreeCreationView {
  id: string
  /** 源仓库根（绝对路径）。 */
  repo: string
  phase: WorktreePhase
  /** bucket 预留后才有的工作树路径。 */
  worktreePath: string | null
  /** git 的输出（等宽字体直接上屏），只保留末尾 `WORKTREE_OUTPUT_LIMIT` 个字符。 */
  output: string
}

/** 界面读的那一片：只有「正在创建」。空数组 = 空闲。 */
export interface WorktreeSurface {
  creations: WorktreeCreationView[]
}

/** 管理页 / 弹窗的一行：一个由 numa 管理的工作树。 */
export interface ManagedWorktreeView {
  /** 工作树根目录。 */
  path: string
  /** 4 位 hex 的 bucket（一条工作树独占一个）。 */
  bucket: string
  /** 目录名，等于源仓库的 basename。 */
  name: string
  /** 源仓库根。 */
  repo: string
  /** HEAD 短 SHA（前 7 位）；读不到时为空串。 */
  head: string
  /** HEAD 提交说明（`git log -1 --format=%s`）；读不到时为空串。 */
  commitSubject: string
  /** 分支短名；detached 时为 null。 */
  branch: string | null
  /**
   * 有没有未提交的改动（含未跟踪文件）。
   *
   * 三态：`true` = 有改动；`false` = 没有改动（或目录已不存在、没有东西可丢）；
   * `null` = **读不到改动**——目录还在，但 `git status` 失败 / 超时 / `.git` 损坏，
   * 或者源仓库已不存在导致无法检查。`null` 不是「目录缺失」（目录是否存在看 `missing`），
   * 删除时后端不会把 `null` 当成干净目录静默 `rm -rf`。
   */
  dirty: boolean | null
  /**
   * 工作树目录已经不存在（git 登记失效或用户在 numa 之外删掉了目录）。
   *
   * 注意：登记失效但目录仍在（例如 `.git` 文件损坏）不算 `missing`——这时 `dirty` 为
   * `null`，界面走常规删除确认并明确提示无法检查改动。
   */
  missing: boolean
  /** 源仓库目录已经不存在（无法再检查改动；只能清理工作树目录 / 失效登记）。 */
  sourceMissing: boolean
  /** 工作树创建时间（`.git` 的 mtime）；目录缺失或读不到时为 null。 */
  createdAt: number | null
  /** 运行在这个工作树里的会话（jsonl 路径，含已归档会话）；空数组 = 没人用。 */
  sessions: string[]
  /**
   * 仍在使用这棵树、会挡住删除的**未归档**会话数（归档会话只展示，不算占用）。
   *
   * 旧宿主可能不给这一格：界面按 `sessions.length` 兜底。
   */
  activeSessionCount?: number
}

/** 一棵工作树的占用与最近修改时间（逐个计算，设置页用）。 */
export interface WorktreeUsageView {
  /** 目录内文件大小之和（不跟随符号链接）。 */
  bytes: number
  /** 遍历到的条目里最大的 mtime（epoch 毫秒）；空目录退回目录本身。 */
  modifiedAt: number | null
}

/**
 * 在工作树里开一条新会话：建树 → 开会话（cwd = 树）→ 发首条消息。
 *
 * 为什么是**一个**方法而不是界面分三步调：
 *   - 分步会闪一个空会话（`newSessionIn` 一回来界面就切过去，首条消息还没发）；
 *   - 建树失败时界面要能整体回退到草稿，分步做就得自己维护中间状态。
 * 宿主内部按顺序做这三步，任何一步失败都清掉残留再抛错。
 */
export interface CreateWorktreeSessionInput {
  /**
   * 从哪个目录找源仓库：界面传**当前会话的 cwd**（或用户选的项目目录）。
   * 宿主用 `git rev-parse --show-toplevel` 解析真正的仓库根，不信任这里就是仓库根。
   */
  repo: string
  /** 从哪个 ref 检出。省略 = 当前 HEAD。 */
  ref?: string
  /** 首条消息正文（可能为空串——只发一张图也算）。 */
  text: string
  /** 随首条消息发送的图片引用（`/api/attachments/<sha>`）。 */
  images?: string[]
  /** 随首条消息发送的文件元数据（模型侧只看到路径句柄）。 */
  files?: UserFileAttachment[]
}

/** 删掉一个由 numa 管理的工作树。 */
export interface RemoveWorktreeInput {
  path: string
  /**
   * 允许丢弃未提交的改动。
   *
   * 有未提交改动时要它（确认框里已经写明会丢什么）；有会话正在跑一律拒，不看这一位。
   */
  force?: boolean
  /**
   * 源仓库根（界面行上带着的那一格）。
   *
   * 目录已经缺失时宿主无法从工作树目录反推源仓库，用这一格兜底去找 git 登记；
   * 老调用方不传时宿主会从会话元数据里找，再找不到才按「不归我们管」拒掉。
   */
  repo?: string
}

/** 从某条会话分叉到一条新工作树里的入参。 */
export interface ForkWorktreeSessionInput {
  /** 源会话 jsonl 路径。 */
  sessionPath: string
  /** 复制到第几条用户消息之前（与 forkSession 的 index 同口径）。 */
  beforeUserMessage: number
  /** 从哪个 ref 检出；省略 = 源会话当前 HEAD。 */
  ref?: string
  /** 是否把源目录里未提交的改动（暂存 / 未暂存 / 未跟踪）一起带进新树。 */
  carryChanges?: boolean
}

/** `forkSession` 的可选第三参：给工作树分叉留的口子。 */
export interface ForkSessionOptions {
  /** 有值 = 先建一条新工作树，再把会话分叉进去。 */
  worktree?: {
    ref?: string
    carryChanges?: boolean
  }
}

declare module './snapshot.js' {
  interface DscRuntime {
    /**
     * 在新建的工作树里开一条会话并发出首条消息。
     *
     * 失败时抛错，错误信息是给用户看的一句话；界面据此保留草稿、显示失败卡。
     * @returns 新会话的 jsonl 路径（界面一般不用它——会话已经切过去了）
     */
    createWorktreeSession(input: CreateWorktreeSessionInput): Promise<{ sessionPath: string }>
    /**
     * 列出受管工作树：给 `repo` = 只列那个仓库；不给 = 列本机全部受管工作树（设置页）。
     * 管理弹窗 / 设置页是点开才用的低频界面，每次现拉一次就够。
     */
    listWorktrees(input?: { repo?: string }): Promise<ManagedWorktreeView[]>
    /** 算一棵受管工作树的占用与最近修改时间（设置页逐棵调用；目录缺失返回 null）。 */
    measureWorktree(input: { path: string }): Promise<WorktreeUsageView | null>
    /** 删除一个由 numa 管理的工作树；有会话在用 / 终端还开着 / 有改动时抛错。 */
    removeWorktree(input: RemoveWorktreeInput): Promise<void>
  }
}
