/**
 * 受管工作树的纯逻辑：目录布局、受管判定、git 输出解析、失败归因。
 *
 * 这一份**不碰文件系统、不 spawn 进程**（只用 `node:path` 算路径），所以探针能直接读它验行为；
 * 真正建树 / 删树 / 拷文件的动作在 `src/packages/worktree/`。分家的理由与 `core/dock-ops.ts` 同：
 * 「哪些路径算受管」「git 这句报错该怎么归因」是有对错的判断，值得一条断言钉住；
 * 而「怎么调 git」是执行细节，改起来不该动断言。
 *
 * 目录布局（与 ZCode 的受管工作树同一形状，docs/voice-input-and-worktree-design.md §5.4）：
 *
 * ```text
 * <数据根>/worktrees/          ← 缺省 ~/.dsc/worktrees
 *   <bucket>/                  4 位小写 hex，非递归 mkdir 原子占用
 *     <仓库名>/                linked worktree，`.git` 是文件
 * ```
 *
 * 为什么放在数据根而不是项目里：放项目里要么污染用户的 `.gitignore`，要么每次 `git status`
 * 都看见一堆未跟踪目录；放数据根下，用户的仓库永远干净，而且清全部工作树只要删一个目录。
 *
 * @module dsc/core/worktree
 */
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

/** 受管根相对数据根的路径段：`<数据根>/worktrees`。 */
export const WORKTREE_HOME_DIR = 'worktrees'

/** bucket 是 4 位小写 hex。位数同时用来控制 Windows 上的路径长度。 */
export const WORKTREE_BUCKET_LENGTH = 4

const BUCKET_PATTERN = /^[0-9a-f]{4}$/

/** 源仓库根目录里声明「新工作树要拷哪些被忽略文件」的清单（gitignore 语法）。 */
export const WORKTREE_INCLUDE_FILE = '.worktreeinclude'

/**
 * 创建记录里 git 输出的保留上限（只留末尾）。
 *
 * 为什么要有上限：创建记录进界面快照，而快照是每次整份推给界面的。一个几万文件的大仓库
 * `git worktree add` 能吐上百 KB 进度，不收口会把每一帧都撑大。
 */
export const WORKTREE_OUTPUT_LIMIT = 32 * 1024

/** `git worktree add` 是一次完整 checkout，大仓库几十秒很正常；默认 15 秒超时会误判失败。 */
export const WORKTREE_ADD_TIMEOUT_MS = 10 * 60 * 1000

/** `git worktree remove` 要删整棵目录树（含被忽略的依赖目录）。 */
export const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60 * 1000

/** 拷贝被忽略文件时的并发数：太多会把磁盘打满，太少在大目录上慢得看不见进度。 */
export const WORKTREE_COPY_CONCURRENCY = 16

/** 工作树列表里互不依赖的 git 命令（逐棵查改动 / 提交说明 / 列仓库登记）的并发上限。 */
export const WORKTREE_GIT_CONCURRENCY = 6

/** 占用测量遍历目录时并发 `lstat` 的上限（限流：避免把网络盘 / 磁盘打满）。 */
export const WORKTREE_MEASURE_CONCURRENCY = 16

/**
 * 工作树操作的失败原因。
 *
 * 界面只按这里的分类给文案，不解析 git 的原文——git 换个版本，措辞就可能变。
 */
export type WorktreeErrorCode =
  /** 源目录不是 git 仓库 */
  | 'not-repository'
  /** 起点 ref 解析不到 commit */
  | 'invalid-start-ref'
  /** 4 位 hex 的 bucket 全被占了（几乎不可能，但要有明确出口） */
  | 'bucket-exhausted'
  /** 有未提交的改动，删除被拒 */
  | 'worktree-dirty'
  /** 有会话或终端正在用它，删除被拒 */
  | 'worktree-in-use'
  /** 路径不在受管布局里，或者不在 git 的工作树清单里 */
  | 'not-managed'
  /** git 命令失败（其他原因，原文写进 detail） */
  | 'git-failed'
  /** 拷 `.worktreeinclude` 里的文件失败 */
  | 'copy-failed'
  /** fork 时把父目录的未提交改动带进来失败 */
  | 'carry-failed'

/**
 * 一个路径在受管布局里的拆解结果。
 *
 * `relativePath` 是输入路径相对工作树根的部分（输入就是根时为空串）：项目主目录是仓库子目录时，
 * 会话 cwd 会落在工作树里的对应子目录，这一格就是「在根下面几层」。
 */
export interface WorktreePathParts {
  managedRoot: string
  bucket: string
  /** 工作树目录名 = 源仓库根目录的 basename。 */
  name: string
  /** `<managedRoot>/<bucket>/<name>` */
  worktreeRoot: string
  /** 输入路径相对 worktreeRoot 的部分；输入就是根目录时为空串。 */
  relativePath: string
}

/** 受管根目录：`<数据根>/worktrees`。 */
export function resolveManagedRoot(dataBaseDir: string): string {
  return join(dataBaseDir, WORKTREE_HOME_DIR)
}

/** 是不是合法的 bucket 名（4 位小写 hex）。 */
export function isManagedBucket(value: string): boolean {
  return BUCKET_PATTERN.test(value)
}

/** 工作树目录名取源仓库根目录的 basename（`D:\code\numa` → `numa`）。 */
export function worktreeDirectoryName(repoRoot: string): string {
  return basename(repoRoot)
}

/**
 * 两个已规范化的绝对路径是不是同一位置。
 *
 * 用 `path.relative` 而不是比较字符串：Windows 上盘符大小写不同（`D:\` 与 `d:\`）、
 * 分隔符混用（`/` 与 `\`）都指向同一处，`relative` 自己会归一。
 */
export function isSamePath(left: string, right: string): boolean {
  return relative(left, right) === ''
}

/**
 * candidate 是不是位于 parent 之内（含相等）。
 *
 * 只看字面路径，**不跟软链**：调用方若要防「软链指到别处」，得先对两边 realpath。
 * 这条分工是有意的——纯函数才能进探针。
 */
export function isPathInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  // 只有 `..` 本身或以 `..` + 分隔符开头才是父目录；`..foo` 是根内的普通名字。
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * 解析 `<managedRoot>/<bucket>/<name>[/<relativePath>]`。
 * 不符合两级布局（根自己、只有一级、bucket 不是 4 位 hex）时返回 null。
 */
export function parseWorktreePath(
  managedRoot: string,
  candidatePath: string,
): WorktreePathParts | null {
  if (!isPathInside(managedRoot, candidatePath)) return null
  const rel = relative(managedRoot, candidatePath)
  if (rel === '') return null
  const segments = rel.split(sep).filter((segment) => segment.length > 0)
  const [bucket, name, ...rest] = segments
  if (bucket === undefined || name === undefined || !isManagedBucket(bucket)) return null
  return {
    managedRoot,
    bucket,
    name,
    worktreeRoot: join(managedRoot, bucket, name),
    relativePath: rest.join(sep),
  }
}

/** 界面上的短标识：`numa · 3f2a`（仓库名 + bucket）。 */
export function worktreeLabel(name: string, bucket: string): string {
  return `${name} · ${bucket}`
}

/**
 * 把 `git rev-parse --git-common-dir` 的结果翻成主仓库根。
 *
 * 在普通仓库里 common dir 是 `<仓库>/.git`，在 linked worktree 里是
 * `<主仓库>/.git`（所有工作树共用同一个 git 目录）。两种情况都取 `.git` 的父目录；
 * 不是 `.git` 结尾的名字（bare 仓库 / 异常布局）返回 null，交给调用方决定怎么退。
 */
export function repoRootFromCommonGitDir(commonDir: string): string | null {
  if (basename(commonDir) !== '.git') return null
  return dirname(commonDir)
}

/**
 * 从 linked worktree 的 `.git` 文件内容推源仓库根。
 *
 * linked worktree 的 `.git` 是一个普通文件，写着 `gitdir: <主仓库>/.git/worktrees/<名字>`。
 * 把这一行解析出来、按 `worktrees` 上一层拿到 `.git`、再取父目录，就是主仓库根。
 * 用途是**源仓库目录已经不存在**时仍能回答「这棵树原来属于哪个仓库」——这时 git 命令
 * 已经跑不起来了，只有这个文件还留在磁盘上（ZCode 的「源仓库不存在」那一档）。
 *
 * @param worktreeRoot - 工作树根（相对 gitdir 路径按它解析）
 * @param content - `.git` 文件原文
 * @returns 主仓库根（绝对路径）；不是 linked worktree 的 `.git` 文件时 null
 */
export function sourceRepoFromGitFile(worktreeRoot: string, content: string): string | null {
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content)
  if (match === null) return null
  const gitDir = isAbsolute(match[1]!) ? match[1]! : join(worktreeRoot, match[1]!)
  if (basename(dirname(gitDir)) !== 'worktrees') return null
  const commonGitDir = dirname(dirname(gitDir))
  return repoRootFromCommonGitDir(commonGitDir)
}

/**
 * `git worktree list --porcelain -z` 的一条记录。
 *
 * 只解析 numa 用得到的字段：路径、HEAD、分支（或 detached）、bare、prunable。
 */
export interface PorcelainWorktree {
  path: string
  /** 完整 SHA；bare 仓库或缺字段时为空串。 */
  head: string
  /** 分支短名（`refs/heads/x` → `x`）；detached 或 bare 时为 null。 */
  branch: string | null
  bare: boolean
  /**
   * git 认为这条登记已经失效（目录被删掉了）。
   *
   * 有它说明用户在 numa 之外动过手脚，界面据此显示「目录缺失」并给「移除记录」。
   */
  prunable: boolean
}

/**
 * 解析 `git worktree list --porcelain -z`。
 *
 * -z 的格式：字段之间是 NUL，记录之间多一个空字段。所以「读到 `worktree` 这个键」就是一条
 * 新记录的开始；其余键按 `键 值` 切开。不认识的键（`locked`、`prunable <原因>`）忽略，
 * 免得 git 加字段时解析器崩掉。
 */
export function parseWorktreeListPorcelain(output: string): PorcelainWorktree[] {
  const records: PorcelainWorktree[] = []
  let current: PorcelainWorktree | null = null
  for (const field of output.split('\0')) {
    if (field === '') continue
    const space = field.indexOf(' ')
    const key = space === -1 ? field : field.slice(0, space)
    const value = space === -1 ? '' : field.slice(space + 1)
    if (key === 'worktree') {
      if (current !== null) records.push(current)
      current = { path: value, head: '', branch: null, bare: false, prunable: false }
      continue
    }
    if (current === null) continue
    switch (key) {
      case 'HEAD':
        current.head = value
        break
      case 'branch':
        current.branch = value.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value
        break
      case 'detached':
        current.branch = null
        break
      case 'bare':
        current.bare = true
        break
      case 'prunable':
        current.prunable = true
        break
    }
  }
  if (current !== null) records.push(current)
  return records
}

/**
 * `.worktreeinclude` 的候选清单：被 git 忽略、且匹配清单模式的未跟踪文件。
 *
 * 注意这一条**不保证文件真被仓库规则忽略**：`--exclude-from` 只表示「按这份清单筛」。
 * 所以还要跑 {@link ignoredCandidatesArgs} 拿「仓库规则下真的被忽略」的全集，两者取交集
 * （{@link pickIncludedFiles}）。为什么不用 `git check-ignore`：它对 `-z` 要求配 `--stdin`，
 * 而我们这条执行层不接 stdin，硬塞路径会直接报 `-z only makes sense with --stdin`。
 */
export function includeCandidatesArgs(): string[] {
  return ['ls-files', '--others', '--ignored', `--exclude-from=${WORKTREE_INCLUDE_FILE}`, '-z']
}

/** 仓库标准规则下真正被忽略的未跟踪文件全集（用来跟候选求交）。 */
export function ignoredCandidatesArgs(): string[] {
  return ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']
}

/**
 * 两份清单取交集：只留「匹配 `.worktreeinclude` 且真被仓库规则忽略」的路径。
 *
 * 顺序按 `candidates`（清单顺序），便于日志与进度可读；`ignored` 是全集，用 Set 查。
 */
export function pickIncludedFiles(candidates: readonly string[], ignored: readonly string[]): string[] {
  const truncated = new Set(ignored)
  return candidates.filter((path) => truncated.has(path))
}

/** 只留末尾 `limit` 个字符（创建记录的 git 输出）。 */
export function tailOutput(text: string, limit: number = WORKTREE_OUTPUT_LIMIT): string {
  return text.length > limit ? text.slice(text.length - limit) : text
}

/**
 * 把 git 的 stderr 归到一个分类上。
 *
 * 只认几句稳定的措辞（这几句 git 很多年没变过），认不出来的一律 `git-failed`，
 * 原文由调用方放进 `detail`——不猜，猜错的分类会把人引去修错的东西。
 */
export function classifyGitFailure(stderr: string): WorktreeErrorCode {
  const text = stderr.toLowerCase()
  if (text.includes('not a git repository')) return 'not-repository'
  if (text.includes('is not a valid object name') || text.includes('unknown revision')) {
    return 'invalid-start-ref'
  }
  if (text.includes('invalid reference')) return 'invalid-start-ref'
  return 'git-failed'
}

/**
 * 「起点解析不到」时给用户看的那句话。
 *
 * 为什么不能只把 git 的 stderr 甩出去：探测那次带 `--quiet`，git 自己的原因被吞掉了；
 * 不带 `--quiet` 再问一次，仓库里一个提交都没有时也只得到 `fatal: Needed a single
 * revision` 这种行话——用户看了不知道该动哪儿。真正的区别只有两种：
 *
 *   - 起点是 HEAD、仓库里一个提交都没有：要么刚 `git init`（HEAD 指向 `master` 还在等
 *     第一次提交），要么 clone / fetch 半途失败（HEAD 停在 `refs/heads/.invalid`）——
 *     两种都得换仓库目录或先提交一次；
 *   - 起点是某个分支 / tag 名，这个名字在仓库里不存在。
 *
 * @param input.target - 用户给的起点（空 = HEAD）
 * @param input.headRef - `git symbolic-ref --short HEAD` 的输出；HEAD 不指向任何分支时给 null
 * @param input.reason - git 的 stderr（可能多行，只取第一行）
 */
export function startPointErrorText(input: {
  target: string
  headRef: string | null
  reason: string
}): string {
  const first = input.reason.split('\n')[0]?.trim() ?? ''
  // `rev-parse --verify <名字>^{commit}` 认不出这个名字时只吐这一行，它不解释任何东西
  // （git 对「名字不存在」没有更具体的话）。当它不存在，改用我们自己的说法。
  const reason = /^fatal: needed a single revision$/i.test(first) ? '' : first
  if (input.target !== 'HEAD') {
    return reason === ''
      ? `解析不到起点：${input.target}。这个仓库里没有这个名字的分支或提交。`
      : `解析不到起点：${input.target}。git 说：${reason}`
  }
  const head =
    input.headRef === null
      ? 'HEAD 不指向任何分支，多半是 clone / fetch 没跑完'
      : `HEAD 指向 ${input.headRef}，那里还没有第一次提交`
  return `解析不到起点：HEAD。这个仓库里一个提交都没有（${head}），工作树无从检出——先在仓库里提交一次，或者把会话工作目录换到真正的仓库目录。`
}
