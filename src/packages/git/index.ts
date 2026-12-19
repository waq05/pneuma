/**
 * git 插件：把「当前工作区的分支 + 改动计数」登记成快照面（`surfaces.git`），并提供
 * `git` 服务（写类 op 落盘后催拍一拍，见 `desktop-dock` 的接线）。
 *
 * ## 为什么这片读数住在宿主
 *
 * 输入框上那颗分支钮（壳 `plugins/composer`）要**一直**显示当前分支，状态面板的
 * 「Git 工具」区也有同一行分支与改动数。界面自己各拉一次 `dock git-status` 的话，同一份
 * 读数就是每个组件一拍；宿主的快照面是「谁要谁来读」的那一处（与 goal / todos / plan
 * 这些面同一套）。
 *
 * 这一片是**轻读**：一条分支名 + 一条 `git status --porcelain -z`（只数条数）。状态面板
 * 那条重读（`stats: true`：还要每文件增删行数、未跟踪文件按内容数行）留在壳里按它自己
 * 更松的节奏走——两处要的东西本来就不同（这里要的是「哪个分支、脏不脏」）。
 *
 * ## 节奏与「没人看就不拍」
 *
 * 拍一拍按三档走（有改动 12s / 干净 30s / 不是仓库 60s），另有事件催拍：回合收工、换会话、
 * 写类 git op 落盘。但**只有界面真的连着时才拍**——快照的 `read()` 只在有人连着界面时发生
 * （`core/ui-events.ts`：没有连接就不造帧），所以「这一片最近被读过」就是「界面活着」的
 * 代理。CLI / TUI 会话里没人看这颗钮，每 12 秒跑一次 `git status` 是纯浪费 CPU。
 *
 * @module dsc/plugins/git
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { git, parsePorcelainZ, repoPrefix, toWorkspacePath } from '@pneuma/runtime/core/git-exec.js'
import { sameGitSurface as sameGit } from '@pneuma/runtime/core/git-surface.js'
import type { GitSurface } from '@pneuma/runtime/contract.js'
import type { GitService } from '@pneuma/runtime/services/types.js'

/** 空读数（不是仓库 / 还没读到）：界面按「整块不画」处理。 */
const EMPTY_GIT: GitSurface = { repo: false, branch: '', detached: false, dirtyFileCount: 0 }

/** 三档节奏（毫秒）：与状态面板同一套（有改动最勤，不是仓库最松）。 */
const POLL_DIRTY_MS = 12_000
const POLL_CLEAN_MS = 30_000
const POLL_IDLE_MS = 60_000
/**
 * 「界面还活着」的窗口（毫秒）：这么久没人读过这一片就不拍了。
 * 比最慢那一档（60s）短是故意的——窗口只用来判断「还有没有人要这个读数」，
 * 真正的节奏在 {@link POLL_DIRTY_MS} 那三档里。
 */
const INTEREST_MS = 20_000
/** 没界面时的巡检节拍（毫秒）：只问一句「有人来了吗」，不跑 git。 */
const IDLE_TICK_MS = 5_000

export const gitPlugin: Plugin.Object = {
  name: 'git',
  inject: ['session', 'surfaces'],
  provide: 'git',
  apply(ctx) {
    let cache: GitSurface = EMPTY_GIT
    /** 这一片最后一次被快照读走的时刻（0 = 从没有人读过 = 没有界面连着）。 */
    let lastReadAt = 0
    /** 最后一次真跑过 git 的时刻（0 = 还没跑过）：用来判断手上的读数过没过期。 */
    let fetchedAt = 0
    let timer: NodeJS.Timeout | null = null
    /** 定时器已排到哪个时刻：催拍与定时器相遇时只跑一次，不重排到更晚。 */
    let dueAt = 0
    /** 一拍还在跑时不再起第二拍（git 慢的时候）。 */
    let busy = false
    /**
     * 这一拍跑着的时候又有人催拍：等它收尾立刻补一拍。
     *
     * 为什么不能直接丢掉：`read()` 收尾会按新读数重排下一拍（干净 30s / 有改动 12s），
     * 而催拍偏偏都落在**读数刚过期**的时刻（写类 op 落盘、回合收工、换工作区）。丢掉
     * 这一次，界面就得拿着上一个工作区的读数等整整一个巡检周期——实测切会话撞进一次
     * 读取里，状态面板要 13.2–13.5 秒才回到当前工作区（2026-11-06 用真内核量过）。
     */
    let pendingRefresh = false
    /**
     * 手上这份 {@link cache} 属于哪个工作目录（null = 还没读过）。
     *
     * 用来回答「这次换会话要不要重拍」：读数只有一份、跟着当前会话的目录走，
     * 同一个工作区里换会话读到的还是同一份，重拍纯属白拉三个 git 子进程
     * （2026-11-03 量到每次切会话约 30–50ms 的进程创建开销）。
     */
    let cacheCwd: string | null = null

    const schedule = (ms: number): void => {
      const at = Date.now() + ms
      if (timer !== null && at >= dueAt) return
      if (timer !== null) clearTimeout(timer)
      dueAt = at
      timer = setTimeout(() => {
        timer = null
        void tick()
      }, ms)
    }

    /**
     * 这一拍该读哪个工作目录；没有活动会话时返回 null。
     *
     * 定时器是后台轮询：宿主收摊（或页面已经关掉）之后它还会被排到一次，这时
     * ctx.session 已经是 inactive context，取 current() 会抛
     * 「cannot get required service "session" in inactive context」。
     * 那不是错误，是「没活可干」的正常状态（收摊）——所以这里吞掉，让这一拍安静收尾，
     * 绝不把异常从异步 tick 里抛出去：那里的 rejection 没有任何人接，会把整个宿主进程带崩。
     */
    const readCwd = (): string | null => {
      try {
        return ctx.session.current().meta.cwd
      } catch {
        return null
      }
    }

    /** 读一拍：分支名 + 改动条数。读不动（不是仓库 / git 不在 / 目录没了）按空读数记。 */
    const read = async (): Promise<void> => {
      // 没有活动会话（宿主正在收摊）：这一拍直接收尾，不读、也不再排下一拍。
      const cwd = readCwd()
      if (cwd === null) return
      cacheCwd = cwd
      let next: GitSurface
      try {
        // 先问一句「这儿是不是仓库」：不然「不是仓库」与「空仓库（还没提交过）」
        // 是同一种失败（`rev-parse --abbrev-ref HEAD` 两边都报错），分不开。
        await git(cwd, ['rev-parse', '--git-dir'], 5000)
        const head = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
          .then((out) => out.trim())
          .catch(() => '')
        const detached = head === 'HEAD'
        const branch = detached
          ? await git(cwd, ['rev-parse', '--short', 'HEAD']).then((out) => out.trim()).catch(() => 'HEAD')
          : head === ''
            ? '(无提交)'
            : head
        const prefix = await repoPrefix(cwd)
        const porcelain = await git(cwd, ['status', '--porcelain=v1', '-z'])
        // 条数按**工作目录内**算（与「变更」页签、状态面板那条读同一个口径）：
        // 仓库根在会话工作目录之上时，别把外面的改动数进来。
        const dirtyFileCount = parsePorcelainZ(porcelain).filter(
          (entry) => toWorkspacePath(entry.file, prefix) !== null,
        ).length
        // 读不到分支名 = 这个仓库没有可用的 HEAD（一次提交都没有，含 clone 半途失败停在
        // `refs/heads/.invalid` 那种）。界面据此把工作树开关置灰：树要按 HEAD 检出。
        next = { repo: true, branch, detached, dirtyFileCount, ...(head === '' ? { headMissing: true } : {}) }
      } catch {
        next = EMPTY_GIT
      }
      const changed = !sameGit(cache, next)
      cache = next
      fetchedAt = Date.now()
      // 读数变了就推一帧：界面读的是快照（不是推事件），不广播的话这颗钮要等到
      // 下一次别的原因引起的推帧才更新。
      if (changed) ctx.emit('dsc/changed')
      schedule(next.repo === false ? POLL_IDLE_MS : next.dirtyFileCount > 0 ? POLL_DIRTY_MS : POLL_CLEAN_MS)
    }

    const tick = async (): Promise<void> => {
      if (busy) {
        pendingRefresh = true
        return
      }
      // 没人读过这一片（没有界面连着）：只留一条便宜的巡检，不跑 git。
      if (Date.now() - lastReadAt > INTEREST_MS) {
        schedule(IDLE_TICK_MS)
        return
      }
      busy = true
      try {
        await read()
      } finally {
        busy = false
        // 读的这段时间里有人催过拍：这一份可能是催拍之前的读数，立刻补一拍（幂等，
        // 顶多白拉三个 git 子进程，比让界面停在旧读数上便宜得多）。
        if (pendingRefresh) {
          pendingRefresh = false
          schedule(0)
        }
      }
    }

    /** 催拍：写类 op 落了盘 / 回合收工 / 换了会话，立刻重取（界面正盯着的那一刻）。 */
    const refresh = (): void => {
      schedule(0)
    }

    const service: GitService = {
      snapshot(): GitSurface {
        return cache
      },
      refresh,
    }
    ctx.provide('git', service)

    // 界面要的那一片：读的时候**顺便记一笔「有人要」**（这就是上面 INTEREST_MS 的判据），
    // 并且按需补一拍——两种情况必须当场拍，不能等下一个巡检：
    //   1. 这一片第一次被读（界面刚连上）：这一拍决定那颗钮**出不出现**，等 5 秒的巡检
    //      就是「打开窗口后半天没有这颗钮」（实机走查抓到的正是这一条）；
    //   2. 读数已经过期（停过一阵又有人来读）：慢档那一档（30s）之后回来的一帧说明
    //      「界面又来要了」，此刻手上的值已经过时。
    ctx.effect(() => ctx.surfaces.register('git', (): GitSurface => {
      const now = Date.now()
      const first = lastReadAt === 0
      lastReadAt = now
      if (first || now - fetchedAt > POLL_CLEAN_MS) schedule(0)
      return cache
    }), 'git: surfaces.register')

    // 三处催拍：回合收工（这一轮可能落了文件/切了分支）、换会话（换了工作区）、
    // 以及写类 git op 自己调 refresh()（那条在 desktop-dock 里）。
    ctx.on('dsc/turn-end', refresh)
    // 换会话只在**工作目录真的变了**时才重拍：同一个工作区里的会话共用一个仓库读数，
    // 每切一次就拉三个 git 子进程是纯浪费（读数本身由巡检按 12s/30s 的节奏保鲜）。
    ctx.on('dsc/session-open', ({ session }) => {
      if (session.meta.cwd !== cacheCwd) refresh()
    })
  },
}
