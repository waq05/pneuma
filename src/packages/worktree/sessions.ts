/**
 * 工作树的两个判断，抽成纯函数是为了能钉住：**谁在用这棵树**、**凭什么拒绝删除**。
 *
 * 这两个判断错了，后果都是「删掉别人正在写的目录」，而它在界面上表现为「会话莫名其妙报错」，
 * 离真因隔着很远。所以规则写在这里（零依赖、无 I/O），`index.ts` 只负责把事实喂进来。
 *
 * @module dsc/plugins/worktree/sessions
 */
import { isPathInside } from '@pneuma/runtime/core/worktree.js'
import type { WorktreeErrorCode } from '@pneuma/runtime/core/worktree.js'

/** 判断归属要的三个字段（会话列表投影与当前会话共用这一份形状）。 */
export interface SessionRow {
  id: string
  cwd: string
  worktree?: { root: string; repo?: string }
}

/**
 * 哪些会话在这棵工作树里。
 *
 * 两条都算：
 *   1. `worktree.root` 相等——工作树会话自己声明的那一条；
 *   2. cwd 落在树里——同目录 fork 出来的子会话、以及任何还没写 worktree 字段的会话。
 *
 * 为什么两条都要：只按 (1) 会漏掉子会话（它们从父行继承 cwd，不一定带 worktree 字段）；
 * 只按 (2) 会漏掉「目录还在、但会话的 root 记的是另一条路径」的奇怪情况（比如用户把
 * 目录挪过）。队友会话共享父会话的 cwd，所以它们会被第 (2) 条找出来——删树时最该看见的
 * 就是它们。
 */
export function sessionsUnder(sessions: readonly SessionRow[], worktreeRoot: string): string[] {
  return sessions
    .filter((session) =>
      session.worktree?.root === worktreeRoot
        ? true
        : session.cwd !== '' && isPathInside(worktreeRoot, session.cwd),
    )
    .map((session) => session.id)
}

/** 删除被拒的原因（与 `core/worktree.ts` 的错误码同一套）。 */
export interface RemovalRefusal {
  code: WorktreeErrorCode
  message: string
}

/**
 * 能不能删这棵工作树。
 *
 * 判定顺序（先看最危险的）：
 *   1. **有会话正在跑 → 拒**。删掉正被写的目录，那个会话会当场炸在半截。
 *   2. **有终端开着在这棵树里 → 拒**（ZCode 同款）。Windows 上目录占用还会让删除报原文，
 *      不如先挡住并说清关哪个。
 *   3. **源仓库已不存在、还有会话在用 → 拒**（ZCode §3.11 同款）：没法检查改动，
 *      不能把可能有未提交内容的工作树当作「安全可删」；没有会话时允许删。
 *   4. **有改动且没要求丢弃 → 拒**。改动删了就找不回来（工作树不像主检出那样还有
 *      reflog 之外的指望）。
 *   5. **目录已不存在（dirty 读到 null）→ 不拒，交给调用方走「移除失效登记」**。
 *      这种情况没有东西可删，用户要的只是把清单里那条清掉。
 *
 * 注意这里**不因为「有会话在用」就拒**：干净的工作树允许删，用它的会话之后按
 * 「目录不存在」降级为只读（docs 设计稿 §5.7）。这一条与 ZCode 同口径，但它依赖
 * 界面侧的只读降级真的存在——那一条没落地之前，删除前会在界面上给出提醒。
 *
 * @param dirty - `isDirty` 的结果；null = 读不到（多半是目录已经没了）
 * @param terminals - 初始目录落在这棵树里的终端数量（省略按 0）
 * @param sourceMissing - 源仓库目录已经不存在（无法检查改动）
 */
export function removalRefusal(input: {
  dirty: boolean | null
  force: boolean
  running: number
  users: number
  terminals?: number
  sourceMissing?: boolean
}): RemovalRefusal | null {
  if (input.running > 0) {
    return {
      code: 'worktree-in-use',
      message: `这条工作树里有 ${String(input.running)} 条会话正在运行，先等它们结束`,
    }
  }
  if ((input.terminals ?? 0) > 0) {
    return {
      code: 'worktree-in-use',
      message: `这棵工作树里还有 ${String(input.terminals ?? 0)} 个终端开着，先关掉再删`,
    }
  }
  if (input.sourceMissing === true && input.users > 0) {
    return {
      code: 'worktree-in-use',
      message: `源仓库已不存在，无法检查未提交的改动；还有 ${String(input.users)} 条会话在使用这棵工作树，不能删除`,
    }
  }
  if (input.dirty === null) return null
  if (input.dirty && !input.force) {
    return {
      code: 'worktree-dirty',
      message:
        input.users > 0
          ? `这条工作树里还有 ${String(input.users)} 条会话，并且有未提交的改动；确认丢弃再删`
          : '这条工作树有未提交的改动；确认丢弃再删',
    }
  }
  return null
}
