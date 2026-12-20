/**
 * worktree 插件：受管工作树的唯一执行者（建 / 删 / 列 + 创建进度）。
 *
 * ## 模型
 *
 * **工作树不是新的工作区，它只是会话的 cwd**（docs/voice-input-and-worktree-design.md §5.1）。
 * 所以这里只做三件事：在数据根下检出目录、把会话的 cwd 指过去、需要时把目录删掉。
 * 不建 workspace、不切进程、不动「最近目录」；桌面侧的 git / 文件树 / 终端 / 沙箱本来
 * 就从「当前会话的 cwd」取基准（`desktop-dock` 的 `baseCwd()`），会话一开自动跟过来。
 *
 * ## 为什么三件事合成一个方法
 *
 * 建树 → 开会话 → 发首条消息，界面分三步调会闪一个空会话（`newSessionIn` 一回来界面
 * 就切过去，首条消息还没发）。合成一步之后：界面在 `surfaces.worktree` 出现记录时就地
 * 画进度卡，直到消息落地才切到会话，中间不出现空白帧。
 *
 * ## 失败不留垃圾
 *
 * 任何一步失败都先回滚（删目录 + `git worktree prune`）再把错误抛出去，**不保留失败记录**：
 * 一条悬空的「等你点重试」记录比一句失败原因更烦人。重试就是再点一次发送。
 *
 * @module dsc/plugins/worktree
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, rmdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import {
  parseWorktreePath,
  isSamePath,
  resolveManagedRoot,
  tailOutput,
  worktreeDirectoryName,
  type PorcelainWorktree,
} from '@pneuma/runtime/core/worktree.js'
import { DSC_HOME } from '@pneuma/runtime/core/path-policy.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import type {
  CreateWorktreeSessionInput,
  ForkWorktreeSessionInput,
  ManagedWorktreeView,
  RemoveWorktreeInput,
  WorktreeCreationView,
  WorktreeSurface,
  WorktreeUsageView,
} from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec, WorktreeService } from '@pneuma/runtime/services/types.js'
import {
  WorktreeGitError,
  addWorktree,
  applyWorktreeChanges,
  cleanupWorktreeDirectory,
  hasSubdirectory,
  isDirty,
  listWorktrees,
  pruneWorktrees,
  readCommitSubject,
  readWorktreeChanges,
  removeWorktree,
  resolveCommit,
  resolveSourceRepo,
  resolveWorktreeSource,
  rollbackWorktree,
} from './git.js'
import { copyIncludedFiles, copyUntrackedFiles } from './copy.js'
import {
  measureWorktreeDirectory,
  scanManagedRoot,
  worktreeCreatedAt,
} from './inventory.js'
import { removalRefusal, sessionsUnder, type SessionRow } from './sessions.js'

/** 设置面文案的取词器：字典在 `locale/ui.zh.json` / `ui.en.json`。 */
const t = hostT(import.meta.dirname)

/** bucket 尝试次数：4 位 hex 有 65536 个，撞 32 次说明目录里已经乱到不该继续了。 */
const BUCKET_ATTEMPTS = 32

/** 建一个独占的 bucket 目录（非递归 `mkdir` 是原子占用，两个创建撞不上）。 */
async function allocateBucket(managedRoot: string): Promise<string> {
  await mkdir(managedRoot, { recursive: true })
  for (let attempt = 0; attempt < BUCKET_ATTEMPTS; attempt += 1) {
    const directory = join(managedRoot, randomBytes(2).toString('hex'))
    try {
      // 非递归：目录已存在就 EEXIST，换一个随机值再来，绝不复用别人占的格子。
      await mkdir(directory)
      return directory
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new WorktreeGitError(
    'bucket-exhausted',
    `工作树目录里连续 ${String(BUCKET_ATTEMPTS)} 个 bucket 都被占了`,
  )
}

export const worktreePlugin: Plugin.Object = {
  name: 'worktree',
  inject: ['session', 'agent', 'surfaces', 'settings'],
  provide: 'worktree',
  apply(ctx) {
    const managedRoot = resolveManagedRoot(DSC_HOME)
    /** 正在创建的记录：只活在内存里，是创建阶段界面唯一的数据源。 */
    const creations = new Map<string, WorktreeCreationView>()

    // 设置页分区：全局工作树管理由 ui-settings 手画（custom）。
    const settingsSection: SettingsSectionSpec = {
      id: 'worktrees',
      title: t('section.worktrees.title'),
      subtitle: t('section.worktrees.subtitle'),
      order: 45,
      custom: true,
      fields: () => [],
      values: () => ({}),
    }
    ctx.effect(
      () => ctx.settings.registerSection(settingsSection, { inSettings: true }),
      'worktree: settings.registerSection',
    )

    // 快照是整份重推的，所以「记录变了」只需喊一声（与 approval / ask 同一做法）。
    const publish = (): void => {
      ctx.emit('dsc/changed')
    }

    const appendOutput = (record: WorktreeCreationView, text: string): void => {
      record.output = tailOutput(record.output + text)
      publish()
    }

    /**
     * 判断「谁在用这棵树」要的那几个字段。
     *
     * **当前会话必须补进来**：刚建好的工作树会话还没有用户消息，`listSessions()` 会把它
     * 当成「没说过话的空会话」跳过（`hasConversation` 的规矩）。只读列表的话，一条刚建好、
     * 正准备发首条消息的会话就「谁也没在用」——删除检查会当场放行，而它正跑在这棵树里。
     */
    const sessionRows = (): SessionRow[] => {
      const rows: SessionRow[] = ctx.session.sessions.map((session) => ({
        id: session.id,
        cwd: session.cwd,
        ...(session.worktree === undefined ? {} : { worktree: session.worktree }),
      }))
      const current = ctx.session.current()
      const currentId = current.filePath
      if (!rows.some((row) => row.id === currentId)) {
        rows.push({
          id: currentId,
          cwd: current.meta.cwd,
          ...(current.meta.worktree === undefined ? {} : { worktree: current.meta.worktree }),
        })
      }
      return rows
    }

    // 界面读的那一片：正在创建的记录。快照是整份重推的，记录一变就喊一声（与 approval 同做法）。
    ctx.effect(
      () =>
        ctx.surfaces.register('worktree', (): WorktreeSurface => ({
          creations: [...creations.values()].map((record) => ({ ...record })),
        })),
      'worktree: surfaces.register',
    )

    /**
     * 把一个路径解析成「受管工作树的根」。
     *
     * 正常情况三条全中才算：布局对（两级、bucket 是 4 位 hex）、能问出源仓库、且在 git 的
     * 工作树清单里。源仓库目录已经没了的时候 git 跑不起来，改成只认布局 + `.git` 文件反推
     * 的仓库（`sourceMissing`）——这时目录里的内容仍可删，只是没法再检查改动。
     *
     * @param repoHint - 界面行上带着的源仓库（目录缺失时用来找 git 登记；老调用方可以不传）
     */
    const resolveManaged = async (
      path: string,
      repoHint?: string,
    ): Promise<{ worktreeRoot: string; repoRoot: string; sourceMissing: boolean }> => {
      const parts = parseWorktreePath(managedRoot, path)
      if (parts === null) {
        throw new WorktreeGitError('not-managed', `${path} 不在 numa 管理的工作树目录里`)
      }
      let repoRoot = await resolveWorktreeSource(parts.worktreeRoot)
      let sourceMissing = repoRoot !== null && !existsSync(repoRoot)
      if (repoRoot === null && repoHint !== undefined && repoHint !== '') {
        const hinted = await resolveWorktreeSource(repoHint)
        if (hinted !== null) {
          repoRoot = hinted
          sourceMissing = !existsSync(repoRoot)
        }
      }
      if (repoRoot === null) {
        const withRepo = sessionRows().find(
          (row) => row.worktree?.root === parts.worktreeRoot && row.worktree.repo !== undefined && row.worktree.repo !== '',
        )
        if (withRepo?.worktree?.repo !== undefined) {
          repoRoot = withRepo.worktree.repo
          sourceMissing = !existsSync(repoRoot)
        }
      }
      if (repoRoot === null) {
        throw new WorktreeGitError('not-managed', `${parts.worktreeRoot} 不是一个 git 工作树`)
      }
      if (!sourceMissing) {
        let listed: PorcelainWorktree[]
        try {
          listed = await listWorktrees(repoRoot)
        } catch (error) {
          if (!existsSync(repoRoot)) {
            sourceMissing = true
            listed = []
          } else {
            throw error instanceof WorktreeGitError
              ? error
              : new WorktreeGitError('git-failed', error instanceof Error ? error.message : String(error))
          }
        }
        // 按路径段比，不按字符串比：git 的清单里是正斜杠，我们手上的可能是反斜杠。
        if (!sourceMissing && !listed.some((entry) => isSamePath(entry.path, parts.worktreeRoot))) {
          throw new WorktreeGitError('not-managed', `git 里没有 ${parts.worktreeRoot} 这条工作树登记`)
        }
      }
      return { worktreeRoot: parts.worktreeRoot, repoRoot, sourceMissing }
    }

    /** 把一条 git 清单记录拼成界面行（列表与全局盘点共用）。 */
    const buildView = async (
      parts: { worktreeRoot: string; bucket: string; name: string },
      repoRoot: string,
      entry: Pick<PorcelainWorktree, 'head' | 'branch' | 'prunable'> | null,
      rows: readonly SessionRow[],
      options: { sourceMissing?: boolean } = {},
    ): Promise<ManagedWorktreeView> => {
      const sourceMissing = options.sourceMissing === true
      const exists = existsSync(parts.worktreeRoot)
      const dirty = entry === null || !exists ? false : ((await isDirty(parts.worktreeRoot)) ?? false)
      return {
        path: parts.worktreeRoot,
        bucket: parts.bucket,
        name: parts.name,
        repo: repoRoot,
        head: entry?.head.slice(0, 7) ?? '',
        commitSubject: await readCommitSubject(repoRoot, entry?.head ?? ''),
        branch: entry?.branch ?? null,
        dirty,
        missing: entry?.prunable === true || !exists,
        sourceMissing,
        createdAt: await worktreeCreatedAt(parts.worktreeRoot),
        sessions: sessionsUnder(rows, parts.worktreeRoot),
      }
    }

    /** 回滚一次没建完的树（fork 与创建共用同一套收尾）。 */
    const rollback = async (repoRoot: string, worktreeRoot: string | null): Promise<void> => {
      if (worktreeRoot === null) return
      await rollbackWorktree(repoRoot, worktreeRoot).catch(() => undefined)
      await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined)
      await rmdir(dirname(worktreeRoot)).catch(() => undefined)
    }

    const service: WorktreeService = {
      async createSession(input: CreateWorktreeSessionInput) {
        const source = await resolveSourceRepo(input.repo)
        if (source === null) throw new WorktreeGitError('not-repository', `${input.repo} 不是 git 仓库`)
        const sha = await resolveCommit(source.repoRoot, input.ref)
        if (!(await hasSubdirectory(source.repoRoot, sha, source.prefix))) {
          throw new WorktreeGitError(
            'invalid-start-ref',
            `起点里没有 ${source.prefix} 这个目录，建出来的工作树里没有这条会话的位置`,
          )
        }

        const record: WorktreeCreationView = {
          id: randomUUID(),
          repo: source.repoRoot,
          phase: 'creating',
          worktreePath: null,
          output: '',
        }
        creations.set(record.id, record)
        publish()

        let worktreeRoot: string | null = null
        try {
          const bucket = await allocateBucket(managedRoot)
          worktreeRoot = join(bucket, worktreeDirectoryName(source.repoRoot))
          record.worktreePath = worktreeRoot
          publish()

          appendOutput(record, `Creating worktree at ${worktreeRoot}\n`)
          await addWorktree(source.repoRoot, worktreeRoot, sha, (text) => appendOutput(record, text))
          await copyIncludedFiles(source.repoRoot, worktreeRoot, (text) => appendOutput(record, text))

          const cwd = source.prefix === '' ? worktreeRoot : join(worktreeRoot, source.prefix)
          record.phase = 'starting-session'
          publish()

          await ctx.session.open(undefined, cwd, {
            worktree: { repo: source.repoRoot, root: worktreeRoot, ref: input.ref ?? null, sha },
          })
          // 会话的第一条记录就是这件事：卡片撤掉之后，历史和重启都还看得见它。
          // 用 `appendNote` 而不是 `transcript.system`：前者写进 jsonl（重启后仍在），
          // 后者只是界面上的一条系统条目，重开这一轮就没了。
          ctx.session.current().appendNote('worktree-created', `在新工作树中启动：${worktreeRoot}（从 ${input.ref ?? '当前 HEAD'} 检出）`)
          publish()
          const sessionPath = ctx.session.current().filePath
          if (input.text !== '' || (input.images?.length ?? 0) > 0 || (input.files?.length ?? 0) > 0) {
            ctx.agent.followup(input.text, input.images, undefined, 'user', input.files)
          }
          return { sessionPath }
        } catch (error) {
          // 回滚：先撤 git 登记与目录，再删 bucket（空了才删得掉，非空就留着现场）。
          await rollback(source.repoRoot, worktreeRoot)
          throw error
        } finally {
          creations.delete(record.id)
          publish()
        }
      },

      async list(input?: { repo?: string }) {
        const rows = sessionRows()
        const views: ManagedWorktreeView[] = []
        // 单仓库：只列这个仓库的（侧栏管理弹窗）。
        if (input?.repo !== undefined && input.repo !== '') {
          const source = await resolveSourceRepo(input.repo)
          if (source === null) return []
          const listed = await listWorktrees(source.repoRoot).catch(() => [])
          for (const entry of listed) {
            // 只列 numa 自己建的：布局对就算（主检出的路径不符合两级布局，自然被跳过）。
            const parts = parseWorktreePath(managedRoot, entry.path)
            if (parts === null) continue
            views.push(await buildView(parts, source.repoRoot, entry, rows))
          }
          return views
        }
        // 全局（设置页）：扫受管根 + 会话里记得的源仓库，两边合并去重。
        // 只靠扫目录会漏掉「目录已经被删、但 git 登记还在」的失效条目（prunable）——
        // 那些只能从源仓库的 git worktree list 里问出来。
        interface Candidate {
          parts: NonNullable<ReturnType<typeof parseWorktreePath>>
          repoRoot: string
          sourceMissing: boolean
        }
        const candidates = new Map<string, Candidate>()
        const repos = new Set<string>()
        for (const row of rows) {
          if (row.worktree?.repo !== undefined && row.worktree.repo !== '') repos.add(row.worktree.repo)
        }
        for (const item of await scanManagedRoot(managedRoot)) {
          const parts = parseWorktreePath(managedRoot, item.path)
          if (parts === null) continue
          const repoRoot = await resolveWorktreeSource(parts.worktreeRoot)
          if (repoRoot === null) continue
          const sourceMissing = !existsSync(repoRoot)
          if (!sourceMissing) repos.add(repoRoot)
          candidates.set(parts.worktreeRoot, { parts, repoRoot, sourceMissing })
        }
        const porcelainByRepo = new Map<string, PorcelainWorktree[] | null>()
        for (const repoRoot of repos) {
          if (!existsSync(repoRoot)) {
            porcelainByRepo.set(repoRoot, null)
            continue
          }
          const listed = await listWorktrees(repoRoot).catch(() => null)
          porcelainByRepo.set(repoRoot, listed)
          if (listed === null) continue
          for (const entry of listed) {
            const parts = parseWorktreePath(managedRoot, entry.path)
            if (parts === null) continue
            const existing = candidates.get(parts.worktreeRoot)
            if (existing !== undefined) {
              existing.sourceMissing = false
            } else {
              candidates.set(parts.worktreeRoot, { parts, repoRoot, sourceMissing: false })
            }
          }
        }
        for (const candidate of candidates.values()) {
          const listed = porcelainByRepo.get(candidate.repoRoot)
          let entry: PorcelainWorktree | null = null
          if (listed === null || listed === undefined) {
            // 源仓库读不到（git 失败 / 目录没了）：只有源仓库确实没了才照列，其余不认。
            if (!candidate.sourceMissing) continue
          } else {
            entry = listed.find((item) => isSamePath(item.path, candidate.parts.worktreeRoot)) ?? null
            // 目录在、源仓库也在，但 git 里没有这条登记：不归 numa 管。
            if (entry === null && !candidate.sourceMissing) continue
          }
          views.push(await buildView(candidate.parts, candidate.repoRoot, entry, rows, { sourceMissing: candidate.sourceMissing }))
        }
        return views.sort(
          (left, right) => left.repo.localeCompare(right.repo) || left.path.localeCompare(right.path),
        )
      },

      async measure(input: { path: string }): Promise<WorktreeUsageView | null> {
        const parts = parseWorktreePath(managedRoot, input.path)
        if (parts === null) {
          throw new WorktreeGitError('not-managed', `${input.path} 不在 numa 管理的工作树目录里`)
        }
        return measureWorktreeDirectory(parts.worktreeRoot)
      },

      async remove(input: RemoveWorktreeInput) {
        const managed = await resolveManaged(input.path, input.repo)
        const users = sessionsUnder(sessionRows(), managed.worktreeRoot)
        const exists = existsSync(managed.worktreeRoot)
        const dirty = managed.sourceMissing || !exists ? null : await isDirty(managed.worktreeRoot)
        const dock = ctx.get('dock') as { terminalsUnder?: (root: string) => number } | undefined
        const terminals = dock?.terminalsUnder?.(managed.worktreeRoot) ?? 0
        // 规则住在 sessions.ts（纯函数，单测钉住）：在跑的不删、终端开着不删、有改动要确认、
        // 目录已没了就只清登记。这里只负责把事实喂进去、把「拒」翻成错误抛出去。
        const refusal = removalRefusal({
          dirty,
          force: input.force === true,
          running: users.filter((path) => ctx.agent.isRunning(path)).length,
          users: users.length,
          terminals,
          sourceMissing: managed.sourceMissing,
        })
        if (refusal !== null) throw new WorktreeGitError(refusal.code, refusal.message)
        // 源仓库已经没了：git 命令没法跑，只能删掉受管目录本身（已校验过布局）。
        if (managed.sourceMissing) {
          await rm(managed.worktreeRoot, { recursive: true, force: true }).catch(() => undefined)
          await rmdir(dirname(managed.worktreeRoot)).catch(() => undefined)
          return
        }
        // 目录已经被用户在 numa 之外删掉了：没有东西可删，只需清掉 git 里的失效登记。
        if (dirty === null || !exists) {
          await pruneWorktrees(managed.repoRoot)
          await cleanupWorktreeDirectory(managed.worktreeRoot)
          await rmdir(dirname(managed.worktreeRoot)).catch(() => undefined)
          return
        }
        await removeWorktree(managed.repoRoot, managed.worktreeRoot, dirty || input.force === true)
        // git 有时只删登记、留半截目录：补一刀再删 bucket，否则管理弹窗里留一条空壳。
        await cleanupWorktreeDirectory(managed.worktreeRoot)
        // bucket 空了才删；非空说明还有东西没删掉，留着现场（比假装干净好）。
        await rmdir(dirname(managed.worktreeRoot)).catch(() => undefined)
      },

      async forkSession(input: ForkWorktreeSessionInput) {
        const sourceRow = sessionRows().find((row) => row.id === input.sessionPath)
        const sourceCwd = sourceRow?.cwd ?? ''
        if (sourceCwd === '') {
          throw new WorktreeGitError('not-repository', '源会话不存在或已归档，无法分叉到工作树')
        }
        const source = await resolveSourceRepo(sourceCwd)
        if (source === null) throw new WorktreeGitError('not-repository', `${sourceCwd} 不是 git 仓库`)
        const sha = await resolveCommit(sourceCwd, input.ref)
        if (!(await hasSubdirectory(source.repoRoot, sha, source.prefix))) {
          throw new WorktreeGitError(
            'invalid-start-ref',
            `起点里没有 ${source.prefix} 这个目录，建出来的工作树里没有这条会话的位置`,
          )
        }
        let worktreeRoot: string | null = null
        try {
          const bucket = await allocateBucket(managedRoot)
          worktreeRoot = join(bucket, worktreeDirectoryName(source.repoRoot))
          await addWorktree(source.repoRoot, worktreeRoot, sha)
          await copyIncludedFiles(source.repoRoot, worktreeRoot)
          if (input.carryChanges === true) {
            const changes = await readWorktreeChanges(sourceCwd)
            await applyWorktreeChanges(worktreeRoot, changes, copyUntrackedFiles)
          }
          const cwd = source.prefix === '' ? worktreeRoot : join(worktreeRoot, source.prefix)
          const result = ctx.session.fork(input.sessionPath, input.beforeUserMessage, {
            cwd,
            worktree: { repo: source.repoRoot, root: worktreeRoot, ref: input.ref ?? null, sha },
          })
          if (!result.ok) throw new WorktreeGitError('git-failed', result.error)
          return { sessionPath: result.path }
        } catch (error) {
          await rollback(source.repoRoot, worktreeRoot)
          throw error
        }
      },
    }

    ctx.provide('worktree', service)
  },
}
