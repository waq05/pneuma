/**
 * session 插件：provide `session` 服务（当前会话 + 列表缓存 + 会话库操作）。
 * 逻辑迁自 v2 adapter/core-runtime 的初始会话/openSessionNow/refreshSessions 段。
 * 会话切换与错误提示走 dsc/session-open、dsc/notice 事件（避免与 transcript 循环依赖）。
 *
 * 列表操作（归档、恢复、永久删除、改名、置顶、分叉）只动磁盘文件与
 * `sessions/meta.json` sidecar，不碰 jsonl 本体，也不改当前会话的状态机。
 *
 * @module dsc/plugins/session
 */
import { existsSync, statSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import {
  Session,
  archiveSession,
  archivedRoot,
  countTrashFiles,
  forkSession,
  isTeammateSessionFile,
  listArchivedSessions,
  listSessions,
  loadLastSessionPath,
  purgeSession,
  readUserMessages,
  restoreSession,
  saveLastSession,
  sessionsRoot,
  trashRoot,
} from '@pneuma/runtime/core/session.js'
import type { SessionSeeds } from '@pneuma/runtime/core/session.js'
import { patchSessionMeta, readSessionMeta } from '@pneuma/runtime/core/session-meta.js'
import { isContextMessage } from '@pneuma/runtime/core/llm.js'
import { uuidOf, type SessionListItem } from '@pneuma/runtime/core/session.js'
import { errText, Transcript } from '@pneuma/runtime/adapter/transcript.js'
import type {
  ArchivedPage,
  SessionForkResult,
  SessionOpenPayload,
  SessionService,
  SessionSummary,
  SettingsMutation,
} from '@pneuma/runtime/services/types.js'
import { SessionCatalog } from './catalog.js'

export interface SessionPluginOptions {
  cwd?: string
  /** 'auto' = last-session 指针；路径 = 指定 jsonl；null = 新建。 */
  resumeSessionPath?: string | null
}

export const sessionPlugin: Plugin.Object<SessionPluginOptions> = {
  name: 'session',
  provide: 'session',
  apply(ctx, options) {
    // 宿主启动目录：只是**兜底**（会话自己带 cwd，见 `open` 的说明与 core/session 的 meta.cwd）。
    const startupCwd = options.cwd ?? process.cwd()

    // ---- 初始会话（同步确定；resume 失败回退新会话并记 startupNote） ----
    let session: Session
    let startupNote: string | null = null
    const resume = options.resumeSessionPath ?? null
    // 读指针也可能失败（`.last-session` 被外部改成目录、权限坏）：那是启动期的一次读盘，
    // 不该连累整个插件挂不上——外壳会因此没有 `ctx.session`，所有依赖它的行一起失效。
    let pointer: string | null = resume
    if (resume === 'auto') {
      try {
        pointer = loadLastSessionPath()
      } catch (error) {
        pointer = null
        startupNote = `上次会话指针读不出来（${errText(error)}），已开新会话`
      }
    }
    // 指针可能指向一个从没发过消息、因此没在磁盘上留过文件的会话：这种情况安静地开新会话。
    // 也可能指向一条队友的运行记录（2026-11-18 起它能被当会话打开）：那种不该在下次启动
    // 被恢复成「当前会话」——恢复出来的是一条没有角色工牌的普通会话，等于把队友伪装成人。
    const resumePath = pointer !== null && existsSync(pointer) && !isTeammateSessionFile(pointer) ? pointer : null
    try {
      session = resumePath !== null ? Session.load(resumePath) : Session.create(startupCwd)
    } catch (error) {
      session = Session.create(startupCwd)
      startupNote = `恢复会话失败（${errText(error)}），已开新会话`
    }
    saveLastSession(session)
    const resumedStartup = startupNote === null && resumePath !== null

    // ---- 会话列表目录 ----
    // 不再缓存一份「上次扫盘的结果数组」：目录记得住「哪一行已经被扫盘确认过」，
    // 因此文件还没出现的当前会话不会被下一次刷新抹掉（见 catalog.ts 的文件头）。
    const catalog = new SessionCatalog()
    let loading = false

    /**
     * 把当前会话写进目录。
     *
     * 队友的运行记录不进侧栏（口径同 `src/core/session.ts:1557` 的扫盘过滤）：它是别人
     * 派活的记录，用户能从状态面板的「子智能体」区点开看，但不该占一行会话。
     */
    const holdCurrent = (): void => {
      if (session.meta.origin === 'subagent') return
      catalog.hold(localRow(session))
    }

    const service: SessionService = {
      current() {
        return session
      },
      get sessions() {
        return catalog.list()
      },
      get loading() {
        return loading
      },
      get resumedStartup() {
        return resumedStartup
      },
      get startupNote() {
        return startupNote
      },
      async open(filePath?: string, cwd?: string, seeds?: SessionSeeds) {
        // 归档区的会话不能直接打开：`Session.load` 会把路径重算成活动区
        // （`src/core/session.ts:928` 的 `keepPath = false`），于是内存里这条会话的身份
        // 与磁盘上那份归档文件对不上——目录里会出现两行（归档行 + 活动影子行），
        // 归档/删除也认不出它。口径与界面一致：先恢复，再打开。
        if (filePath !== undefined && isArchivedPath(filePath)) {
          ctx.emit('dsc/notice', `这条会话在归档区里：先恢复再打开（${basename(filePath)}）`)
          return
        }
        // 已经在看这条会话：no-op（对齐 dsh 的会话实例常驻 + openState 短路）。
        // 重开一遍不是无害的刷新——它会重建 Session（加载时的中断修复给还在跑的回合
        // 补「结果未知」合成件），紧接着把正在跑的 agent 的会话顶掉，日志里同一 callId
        // 就可能留下两条结果。点击自己正在看的会话要老老实实什么都不做。
        if (filePath !== undefined && filePath === session.filePath) return
        // 目录是会话自己的数据（写进 jsonl 的 meta 行），所以在这里挑一个新目录
        // **不需要**重启宿主——与 dsh 同一形状：目录跟着会话走，进程目录只是兜底。
        // 只有新建会话（没给 filePath）时才看它；给了 filePath 时忽略（那条会话
        // 的目录是它出生时写下的，改不了也不该改）。
        let dir: string | null = null
        if (filePath === undefined) {
          // 界面指了目录就必须先过「可用」这一关（不合法当场抛，界面拿得到原因）；
          // 没指 = 落在你正在看的这条会话的目录里（dsh 的「当前工作区」口径），
          // 而不是宿主进程碰巧启动时的那个目录。
          dir =
            cwd !== undefined && cwd !== ''
              ? usableDir(cwd)
              : session.meta.cwd !== ''
                ? session.meta.cwd
                : startupCwd
        }
        try {
          // 常驻 agent 还攥着这条会话（后台回合在跑/刚切走没多久）：直接复用那个
          // 实例——再 Session.load 一遍既拿不到写租约（agent 正攥着），又会造出
          // 同一文件的两个内存副本。0.6.48 常驻多 agent 的关键接缝。
          const next =
            filePath === undefined
              ? Session.create(dir ?? startupCwd, undefined, seeds)
              : (ctx.get('agent')?.sessionFor(filePath) ?? Session.load(filePath))
          session = next
          // 目录跟手换：切走的空会话不再留行（点几次不该堆几行），新的这条当场有一行——
          // 不必等界面回来再补一次 refreshSessions，标题栏也立刻找得到它（见 catalog.ts）。
          // 归档区的会话要带 archivedAt：不然它在这份列表里长得跟活动会话一样。
          catalog.releasePlaceholders()
          if (next.meta.origin !== 'subagent') catalog.hold(localRow(next))
          // 指针写失败不该连累上面那两步：切会话本身已经成功，正文得跟着换。
          // 队友的会话不进「上次会话」指针：它是别人派活的运行记录，不是用户正在写的那条。
          if (next.meta.origin !== 'subagent') {
            try {
              saveLastSession(session)
            } catch (error) {
              ctx.emit('dsc/notice', `会话指针没写进磁盘（下次启动可能回到上一条）：${errText(error)}`)
            }
          }
          ctx.emit('dsc/session-open', { session: next, filePath } satisfies SessionOpenPayload)
        } catch (error) {
          ctx.emit('dsc/notice', `会话打开失败：${errText(error)}`)
        }
        ctx.emit('dsc/changed')
      },
      async refresh() {
        loading = true
        ctx.emit('dsc/changed')
        try {
          // 归档区的会话也进这份缓存：侧栏的「筛选会话」要能原地在活动区与归档区之间切，
          // 由面板按 archivedAt 决定显示哪些。归档相关的写操作仍只认活动区路径。
          const listed = [
            ...listSessions().map((item) => toSummary(item)),
            ...listArchivedSessions().map((item) => toSummary(item, item.archivedAt ?? item.updatedAt)),
          ]
          // 扫盘成功才合并：读失败时目录原样不动——一次读盘出错不等于所有会话都没了。
          // 第二个参数是「这条路径还在不在」：单个文件打不开时扫盘只是跳过它（不抛错），
          // 不确认一下就删，等于把「暂时读不到」当成「用户删了文件」。
          catalog.applyScan(listed, (id) => existsSync(id))
        } catch (error) {
          ctx.emit('dsc/notice', `会话列表读取失败：${errText(error)}`)
        }
        // 当前会话恒有一行，与它有没有落盘、这次扫盘成没成功都无关。
        //
        // 2026-12-07 报障就出在这：`Session.write()` 先把 metaWritten 置真、写入流才
        // 异步打开文件（`src/core/session.ts:1431`、`:1451`），这条窗口里 persisted 已经
        // 是 true 但磁盘上读不到它。旧代码的补行判据是 `!persisted`，于是既不补行、
        // 扫盘又扫不到，那一行被整份覆盖抹掉——发着消息的会话在侧栏里消失一轮。
        holdCurrent()
        loading = false
        ctx.emit('dsc/changed')
      },

      // ── 会话库操作（归档 / 恢复 / 删除 / 改名 / 置顶 / 分叉） ──────────────
      async archive(paths) {
        // 当前打开的会话**也**能归档：循环里遇到它就先切走（新建一条空会话）再挪文件。
        // 以前这两行是整批拒绝（paths 里一含当前会话就直接 ok:false），而「删除工作区」
        // 拿的正是整组会话——组里常常含着用户正在看的那条，于是整批一个都没归档，
        // 界面却只管 invoke 不抛异常就弹「工作区已删除」（2026-12-02 报障）。
        // （没有任何前置拦截：逐条归档，切不走的当前会话在循环里如实记一条失败。）
        const agent = ctx.get('agent')
        const done: string[] = []
        const failed: string[] = []
        for (const path of paths) {
          // 重试收敛：上次批量归档半途而废时，已归档的（在归档区里，或已从原位置挪走）
          // 跳过不算失败也不重复报错
          if (isArchivedPath(path)) continue
          if (!existsSync(path)) continue
          try {
            // 常驻 agent 先收摊再挪文件（对齐 dsh 的 stopActivity）：后台在跑的会话
            // 握着打开的写流，直接 rename 是原生 EPERM，整批跟着炸。
            await agent?.stop(path)
            // 正在看的那条：先切走（open 不传 filePath = 新建一条空会话），把写租约
            // 还回来，再挪文件。切不走就不动文件，如实记一条失败。
            if (path === session.filePath) {
              // 旧实例的写流还开在这个文件上：Windows 上 rename 一个开着句柄的文件是原生
              // EPERM，所以先关掉它（顺带还租约），再切到新会话。
              session.close()
              await service.open(undefined, startupCwd)
              if (path === session.filePath) {
                failed.push(`${basename(path)}（当前会话没能切走，先点开别的会话再归档）`)
                continue
              }
            }
            archiveSession(path)
            done.push(path)
          } catch (error) {
            failed.push(`${basename(path)}（${errText(error)}）`)
          }
        }
        // 挪走文件之后必须自己重扫一次列表缓存（refresh 会发 dsc/changed，宿主据此推
        // 快照，侧栏与选择器读的就是这份缓存）：漏了这一步，归档成功的会话仍按活动区
        // 留在侧栏，组菜单的「删除工作区」看着像没生效（0.6.49 报障）。失败一半也要扫，
        // 已经挪走的那部分同样不该再出现在活动区列表里。
        if (done.length > 0) {
          // 显式移除：归档后的行要么以「归档区行」重新扫回来（archivedFilter 要显示它），
          // 要么不再出现。先删掉，免得扫盘失败时它还按活动区赖在侧栏。
          for (const path of done) catalog.drop(path)
          await service.refresh()
        }

        if (failed.length > 0) {
          return { ok: false, error: `已归档 ${done.length} 个，${failed.length} 个失败：${failed.join('；')}` }
        }
        if (done.length === 0) return { ok: true, notice: '没有要归档的会话（可能已经都在归档区）' }
        return { ok: true, notice: `已归档 ${done.length} 个会话（设置 → 归档 里可以恢复）` }
      },

      archived(): ArchivedPage {
        try {
          return {
            items: listArchivedSessions().map((item) => ({
              path: item.path,
              cwd: item.cwd,
              ...(item.title !== undefined ? { title: item.title } : {}),
              createdAt: item.createdAt,
              updatedAt: item.updatedAt,
              archivedAt: item.archivedAt ?? item.updatedAt,
            })),
            trashDir: trashRoot(),
            trashCount: countTrashFiles(),
          }
        } catch (error) {
          ctx.emit('dsc/notice', `归档列表读取失败：${errText(error)}`)
          return { items: [], trashDir: trashRoot(), trashCount: 0 }
        }
      },

      restore(paths) {
        try {
          const restoredPaths = paths.map((path) => restoreSession(path))
          return { ok: true, notice: `已恢复 ${paths.length} 个会话`, restoredPaths }
        } catch (error) {
          return { ok: false, error: errText(error) }
        }
      },

      async purge(paths) {
        if (paths.some((path) => path === session.filePath)) {
          return { ok: false, error: '当前打开的会话不能删除，先切到别的会话' }
        }
        // 常驻 agent 先收摊再挪文件（与归档同一套，0.6.48 的口径）：切走没多久的会话还在
        // 「空闲保留」的名册里（见 agent.ts 的 rememberIdle），它攥着这个 jsonl 的写入流，
        // 直接 rename 在 Windows 上是原生 EPERM。
        const agent = ctx.get('agent')
        for (const path of paths) await agent?.stop(path)
        try {
          for (const path of paths) purgeSession(path)
          // 文件已经进了回收站：显式删行，别等下一次扫盘（扫不到才删是兜底，不是主路）。
          for (const path of paths) catalog.drop(path)
          return { ok: true, notice: `已删除 ${paths.length} 个会话（进了回收站，30 天后自动清空）` }
        } catch (error) {
          return { ok: false, error: errText(error) }
        }
      },

      rename(path, title) {
        const name = title.replace(/\s+/g, ' ').trim().slice(0, 60)
        if (name === '') return { ok: false, error: '会话名字不能是空的' }
        try {
          patchSessionMeta(uuidOf(path), { title: name })
          // 改完就局部打补丁，不整表重扫：改名是低频动作，但一次扫描要读几十个文件。
          catalog.patch(path, { title: name })
          return { ok: true, notice: `已改名为「${name}」` }
        } catch (error) {
          return { ok: false, error: errText(error) }
        }
      },

      setPinned(path, pinned) {
        const at = pinned ? Date.now() : null
        try {
          patchSessionMeta(uuidOf(path), { pinnedAt: at })
          catalog.patch(path, { pinnedAt: at ?? undefined })
          return { ok: true, notice: pinned ? '已置顶这个会话' : '已取消置顶' }
        } catch (error) {
          return { ok: false, error: errText(error) }
        }
      },

      userMessages(path) {
        try {
          return readUserMessages(path)
        } catch (error) {
          ctx.emit('dsc/notice', `读取会话消息失败：${errText(error)}`)
          return []
        }
      },

      async peek(filePath) {
        const root = sessionsRoot()
        const resolved = resolve(filePath)
        if (!resolved.startsWith(root + '\\') && !resolved.startsWith(root + '/')) {
          throw new Error(`会话路径不在 ${root} 下：${filePath}`)
        }
        if (!resolved.endsWith('.jsonl') || !existsSync(resolved)) {
          throw new Error(`会话文件不存在：${filePath}`)
        }
        // 只读：载入内存重放，不往那个文件写任何东西（也不拿写租约——它可能正被另一个窗口/running agent 写着）
        const session = Session.load(resolved, true, { lease: false })
        const replay = new Transcript()
        replay.replayHistory(session.messages, session.toolErrors, session.fileChanges, session.presentations)
        return [...replay.entries, ...replay.liveEntries()]
      },

      fork(path, index, options): SessionForkResult {
        try {
          return { ok: true, path: forkSession(path, index, options) }
        } catch (error) {
          return { ok: false, error: errText(error) }
        }
      },

      rewind(path, keep, text): SettingsMutation {
        // 只认当前会话：截断后的历史要由**常驻的那个 agent** 接着用，别的会话没有承接者
        // （硬截了文件却没人重放，等于把界面和模型看到的东西拆成两半）。
        if (path !== session.filePath) {
          return { ok: false, error: '只能改当前会话里的消息：先切到那条会话再编辑' }
        }
        // 队友的运行记录是只读史料（2026-11-18 起它能被当会话打开）：在这里截断等于
        // 改写它当年到底说了什么，没有谁会按截断后的历史继续跑。
        if (session.meta.origin === 'subagent') {
          return { ok: false, error: '这是队友的运行记录：可以看，不能编辑重发' }
        }
        // 回合还在跑：这一轮的工具调用与结果正按老历史往下写，此时截断会让它在半截
        // 历史上继续跑（工具结果对不上前面的调用）。界面那颗钮本来就是灰的，这里再挡一道。
        if (ctx.get('agent')?.isRunning(path) === true) {
          return { ok: false, error: '这一轮还在跑：等它结束或打断之后再改' }
        }
        const resident = ctx.get('agent')?.sessionFor(path)
        try {
          if (resident !== undefined) {
            if (!resident.rewindToUser(keep)) return { ok: false, error: '这条消息已经不在会话里了（可能刚改过），刷新后再试' }
          } else {
            // 当前会话却没有常驻 agent（极端情形：agent 刚在别处收摊了）。拿一份临时副本
            // 改完就关，日志照样落盘，界面这边由下面的 session-open 重新读回。
            const temp: Session = Session.load(path)
            try {
              if (!temp.rewindToUser(keep)) return { ok: false, error: '这条消息已经不在会话里了（可能刚改过），刷新后再试' }
            } finally {
              temp.close()
            }
          }
        } catch (error) {
          return { ok: false, error: errText(error) }
        }
        // 改的是第一条消息（keep = 0）时，侧栏标题得跟着换：标题的展示链是
        // 用户改名 → 自动生成 → 首条用户消息，而自动生成那份还记着被作废的那句话。
        // 只清自动生成的（用户手动改过的名字不动），下一条重扫就会按新的首条消息重算。
        if (keep === 0) {
          // 改过的那句话就是新的「第一句」：直接拿它当自动标题（与列表从首条用户消息
          // 派生同一条口径：压成一行的前 60 字）。界面没给文字时退回「清掉自动标题」，
          // 下一次成功起标题会覆盖它。
          const derived = text === undefined ? '' : text.replace(/\s+/g, ' ').trim().slice(0, 60)
          try {
            patchSessionMeta(uuidOf(path), { autoTitle: derived === '' ? null : derived })
          } catch {
            // 写不进只是标题暂时旧着，不值得让整次编辑失败
          }
        }
        // 转录层按截断后的历史重建：与「打开会话」走同一条事件，`open()` 的那条
        // 「已经在看这条就 no-op」短路在这里不适用（我们就是要它重放一遍）。
        ctx.emit('dsc/session-open', { session, filePath: path } satisfies SessionOpenPayload)
        ctx.emit('dsc/changed')
        return { ok: true }
      },
    }

    /**
     * 第一条消息落地后把新会话补进列表缓存。
     *
     * 为什么需要：新会话在说话之前不落盘，列表里那一行是目录补的本地行（`unsaved`），
     * 它没有 title / updatedAt / lastTurnAt 这些只有磁盘才知道的值——那要等扫盘。
     * 标题生成那条路（session-title 插件）也会 refresh，但要等一次模型请求，失败就永远补不上。
     *
     * 只认「当前会话第一次真正落盘」这一种情形：目录里已经是扫盘真行就直接返回，
     * 其它会话的写盘由归档 / 分叉那些显式动作自己刷新。
     */
    let refreshedFor: string | null = null
    ctx.on('dsc/changed', () => {
      // 队友的运行记录不进目录，`isConfirmed` 永远为假——不挡这一下，它每写一行都在
      // 触发整库扫盘（纯文本回合的一次 dsc/changed 都够扫一遍几十个文件）。
      if (session.meta.origin === 'subagent') return
      // 目录里已经有扫盘真行了：这一轮不用再扫。
      if (catalog.isConfirmed(session.filePath)) return
      // 文件还没出现：等下一次 dsc/changed（第一条记录写下去之后就会来）。
      let size: number
      try {
        size = statSync(session.filePath).size
      } catch {
        return
      }
      // 同一份文件只补刷一次。按**大小**认而不是按路径认：文件在长说明这一轮还在写，
      // 而 refresh 本身不会改文件，所以刷过一次之后就停在同一个大小上，不会来回打转
      // （旧写法是「一条路径一辈子只刷一次」，切回来第二次落盘就再也补不上）。
      const key = `${session.filePath}\u0000${String(size)}`
      if (refreshedFor === key) return
      refreshedFor = key
      void service.refresh()
    })
    /**
     * 第一条消息被接受的那一刻，把 `unsaved` 翻掉。
     *
     * 与 dsh 的 `blankBit = false`（`packages/api/session-controller/src/sessions/session.ts:327`）
     * 同一拍：用户都开口了，这一行就不该再画成「还没落盘的只读回执」。等扫盘也行，
     * 但那要等写入流真把内容刷下去，中间那几十毫秒里界面还是会闪一下。
     */
    ctx.on('dsc/turn-start', (payload) => {
      // 后台会话的回合不该动当前这一行的显示（侧栏只认当前会话的行）。
      if (payload.sessionPath !== session.filePath) return
      holdCurrent()
      ctx.emit('dsc/changed')
    })
    ctx.on('dsc/exit', () => session.close())
    ctx.provide('session', service)
  },
}

/** 这个 jsonl 是不是躺在归档区里（`<DSC_HOME>/sessions/.archived/<目录>/<文件>`）。 */
function isArchivedPath(path: string): boolean {
  const root = archivedRoot()
  return path.startsWith(root + '\\') || path.startsWith(root + '/')
}

/**
 * 界面指名的目录必须真的能用：绝对路径 + 存在 + 是目录。
 *
 * 为什么要当场抛而不是回落启动目录：这颗钮的语义是「在**这个**目录里开会话」
 * （界面上的悬浮说明就这么写的）。悄悄落到别处，用户只会以为界面坏了。
 * 一句话能直接看的原因，界面转成一条 toast 就够了。
 *
 * @returns 规范化后的绝对路径（尾部斜杠、分隔符统一），交给 `Session.create`。
 */
function usableDir(dir: string): string {
  let isDir = false
  if (isAbsolute(dir)) {
    try {
      isDir = statSync(dir).isDirectory()
    } catch {
      isDir = false
    }
  }
  if (!isDir) throw new Error(`工作目录不可用：${dir}（要一个存在的绝对路径）`)
  return resolve(dir)
}

/** 会话库扫描结果 → 侧栏与选择器用的一行；传 archivedAt 表示它来自归档区。 */
function toSummary(item: SessionListItem, archivedAt?: number): SessionSummary {
  return {
    id: item.path,
    cwd: item.cwd,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.lastTurnAt === undefined ? {} : { lastTurnAt: item.lastTurnAt }),
    ...(item.title !== undefined ? { title: item.title } : {}),
    ...(item.pinnedAt !== undefined ? { pinnedAt: item.pinnedAt } : {}),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    ...(item.worktree === undefined ? {} : { worktree: item.worktree }),
  }
}

/**
 * 当前会话的本地行：磁盘上还没有它（或扫盘还没读到）时用它占住列表里的一行。
 *
 * 三件事都有讲究：
 *
 * - `unsaved` 只在「一个字都还没发」时给：它与 dsh 的 blank 同义，是界面画只读回执的
 *   依据（不给改名 / 归档 / 分叉）。`Session.write()` 一写第一条记录就把 `persisted`
 *   翻真（`src/core/session.ts:1431`），所以这一格只会从有到无。
 * - `title` / `lastTurnAt` 从**内存里的历史**取，口径与扫盘一致（首条用户消息压成一行
 *   截 60 字、最后一条 user 的 ts）。不这么做的后果是 2026-12-07 报障的另一半：窗口期
 *   这一行只有「在不在」没有标题，顶栏照样退回「新会话」，用户看着就是没修好。
 *   标题先认 sidecar：用户改过名的那一份比首条消息权威（`Session.meta` 里没有 title，
 *   见 `core/session.ts` 的 `SessionMeta`——它只有首行 meta 那几格）。
 */
function localRow(session: Session): SessionSummary {
  const sidecar = readSessionMeta()[session.meta.id]
  // 不读 `session.meta.title`：内存里那个字段从来没被赋过值（构造时是空串），拿它当
  // 兜底只会把空串短路进来，侧栏就画出一个空标题。
  const title = sidecar?.title ?? sidecar?.autoTitle ?? firstUserTitle(session)
  const lastTurnAt = lastUserAt(session)
  return {
    id: session.filePath,
    cwd: session.meta.cwd,
    createdAt: session.meta.createdAt,
    // 时间与排序都跟扫盘同一口径：有用户消息就按那一拍算，别让这一行排到创建时刻上去。
    updatedAt: lastTurnAt ?? session.meta.createdAt,
    ...(lastTurnAt === undefined ? {} : { lastTurnAt }),
    ...(title === undefined ? {} : { title }),
    ...(session.meta.worktree === undefined ? {} : { worktree: session.meta.worktree }),
    ...(session.persisted ? {} : { unsaved: true }),
  }
}

/** 内存里第一条用户消息的文字（压成一行、截 60，与 `readSessionFileUncached` 同口径）。 */
function firstUserTitle(session: Session): string | undefined {
  for (const message of session.messages) {
    if (message.role !== 'user' || isContextMessage(message)) continue
    const text = textOfContent(message.content)
    // 首条是纯图片/文件、没有一个字：就按「没标题」处理，别拿空串占位。
    return text === undefined || text === '' ? undefined : text.replace(/\s+/g, ' ').trim().slice(0, 60)
  }
  return undefined
}

/** 最后一条用户消息的 `ts`（老日志没有 ts 时跳过，返回 undefined）。 */
function lastUserAt(session: Session): number | undefined {
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index]
    if (message?.role === 'user' && !isContextMessage(message) && typeof message.ts === 'number') {
      return message.ts
    }
  }
  return undefined
}

/** 一条消息的正文文字：带图/带文件时 content 是分段数组，取第一段 text。 */
function textOfContent(content: string | null | readonly { type: string; text?: string }[]): string | undefined {
  if (typeof content === 'string') return content
  if (content === null) return undefined
  for (const part of content) {
    if (part.type === 'text' && typeof part.text === 'string') return part.text
  }
  return undefined
}

