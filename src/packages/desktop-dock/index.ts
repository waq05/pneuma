/**
 * desktop-dock 插件：为桌面端 dock 面板提供工作区文件系统与 git 能力
 * （renderer 经 DscRuntime.dock(op, payload) 透传调用）。
 *
 * 安全边界：路径限定在**当前会话的工作目录**内（fs-read 文本 ≤512KB、图片 ≤5MB、
 * PDF/XLSX/DOCX/PPTX 整读 ≤10MB、二进制扩展名不读内容、视频 ≤200MB 且落附件仓库只回同源地址）；
 * git 全部 execFile 固定子命令 +
 * safeArg 参数净化（拒绝选项注入），无 shell。
 *
 * 三档（2026-10-10，见 `core/dock-ops.ts` 的对照表）：读类直接放行；**写类先过审批**
 * （与工具调用同一套裁决，权限模式对它同样成立）；终端那档**不进界面 HTTP 面**，
 * 只从桌面窗口的原生桥进来。这里承担写类的闸门；终端那档由传输侧保证。
 *
 * @module dsc/plugins/desktop-dock
 */
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, statSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import type { ChildProcess } from 'node:child_process'
// 视频预览共用附件仓库：fs-read 只把字节存进去、回同源地址，不让几十 MB 的 base64
// 穿过 fs-read 的回包（与 media-gen 的生成物同一条路，见 core/attachments.ts）。
import { MAX_MEDIA_BYTES, attachmentStore, sniffMedia } from '@pneuma/runtime/core/attachments.js'
import { DOCK_WRITE_LABEL, isDockWriteOp, type DockWriteOp } from '@pneuma/runtime/core/dock-ops.js'
import {
  allowedWorkspaceRoots,
  matchWorkspaceRoot,
  readWorkspaceRootsConfig,
  writeWorkspaceRootsConfig,
} from '@pneuma/runtime/core/config.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
// 执行姿势与 porcelains 解析住在 core：git 插件（分支/改动读数那条快照面）读的是同一个
// 工作区，两处必须共用一份（尤其是 `-z` 的 rename 双记录），见 core/git-exec.ts。
import { git, parsePorcelainZ, repoPrefix, toWorkspacePath } from '@pneuma/runtime/core/git-exec.js'

/** 参数净化：拒绝空字节/换行与选项注入位。 */
function safeArg(value: unknown, allowNewline = false): string {
  const text = String(value ?? '')
  if (text.includes('\0')) throw new Error('非法参数')
  if (!allowNewline && text.includes('\n')) throw new Error('非法参数：含换行')
  if (text.startsWith('-')) throw new Error('非法参数：以 - 开头')
  return text
}

/**
 * 判媒体魔数要读的文件头字节数。
 *
 * 与 `core/attachments.ts` 的 `HEAD_BYTES` 同口径（那个没导出）。2026-11 从 64 放宽到 1024：
 * SVG 是文本，`<svg` 可能落在 XML 声明 / 注释之后，只读 64 字节会把合法的 SVG 认成二进制
 * 文件（文本嗅探窗口见 `sniffMedia`）。mp4 的 `ftyp` 在偏移 4、RIFF 的容器名在偏移 8，
 * 多读的字节不参与这两个判定。
 */
const MEDIA_HEAD_BYTES = 1024

/**
 * 只读文件头一段字节。
 *
 * 为什么不用 `readFileSync`：fs-read 必须**先 stat 判大小再决定读不读**，一个 500MB 的
 * 视频不能为了看 8 字节魔数就整份进内存。`openSync` + `readSync` 只取前 N 字节就关。
 */
function readHeadBytes(file: string, length: number): Buffer {
  const buffer = Buffer.alloc(length)
  const fd = openSync(file, 'r')
  try {
    const read = readSync(fd, buffer, 0, length, 0)
    return buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/**
 * HEAD 是否已经出生（仓库里至少有一次提交）。
 *
 * 空仓库（`git init` 之后一次没提交）与 HEAD 指向不存在引用的坏仓库，`git diff HEAD`
 * 都会直接报 `fatal: ambiguous argument 'HEAD'`——这个原始报错 2026-10-13 被用户当
 * 面板故障报了上来。凡是要「相对 HEAD」的读取都先问这一句，问不到就换无 HEAD 的走法。
 */
async function hasHead(cwd: string): Promise<boolean> {
  try {
    await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    return true
  } catch {
    return false
  }
}

/** `--numstat -z` 的输出解析：`add\trem\tpath\0`；rename 是 `add\trem\t\0old\0new\0`（取新路径）。 */
function parseNumstatZ(text: string): Map<string, { added: number; removed: number }> {
  const stats = new Map<string, { added: number; removed: number }>()
  const records = text.split('\0')
  for (let at = 0; at < records.length; at += 1) {
    const record = records[at] ?? ''
    if (record === '') continue
    const fields = record.split('\t')
    if (fields.length < 3) continue
    // 二进制文件 numstat 给 `-\t-\tpath`：parseInt 得 NaN，按 0 计（与参考实现同口径）。
    const addedRaw = Number.parseInt(fields[0] ?? '', 10)
    const removedRaw = Number.parseInt(fields[1] ?? '', 10)
    const added = Number.isFinite(addedRaw) ? addedRaw : 0
    const removed = Number.isFinite(removedRaw) ? removedRaw : 0
    const path = fields.slice(2).join('\t')
    if (path !== '') {
      stats.set(path, { added, removed })
      continue
    }
    // rename：紧跟两条路径记录（旧、新），取新路径
    const renamed = records[at + 2] ?? ''
    at += 2
    if (renamed !== '') stats.set(renamed, { added, removed })
  }
  return stats
}

/** 把一份 numstat -z 读数按工作目录范围过滤并剥前缀，得到「cwd 相对路径 → 增删行数」。 */
function workspaceNumstat(prefix: string, text: string): Record<string, { added: number; removed: number }> {
  const out: Record<string, { added: number; removed: number }> = {}
  for (const [repoPath, stat] of parseNumstatZ(text)) {
    const path = toWorkspacePath(repoPath, prefix)
    if (path === null) continue
    out[path] = stat
  }
  return out
}

/** 未跟踪条目的路径清单（含被折叠的目录条目，如 `deepseek-harness/`），已 rebase 到 cwd 相对。 */
async function untrackedPaths(cwd: string): Promise<string[]> {
  const prefix = await repoPrefix(cwd)
  const porcelain = await git(cwd, ['status', '--porcelain=v1', '-z'])
  return parsePorcelainZ(porcelain)
    .filter((entry) => entry.code === '??')
    .map((entry) => toWorkspacePath(entry.file, prefix))
    .filter((path): path is string => path !== null)
}

/** 合成预览的上限：单文件 512KB（与 fs-read 文本同口径）。 */
const UNTRACKED_PREVIEW_MAX_BYTES = 512 * 1024
/** 「全部改动」里合成未跟踪段的护栏：最多 40 个文件 / 合计 2MB（防一次点开撑爆 payload）。 */
const UNTRACKED_PREVIEW_MAX_FILES = 40
const UNTRACKED_PREVIEW_MAX_TOTAL_BYTES = 2 * 1024 * 1024
/** 未跟踪行数统计的单文件上限：超过就不数（口径与参考实现一致：1 MiB）。 */
const GIT_UNTRACKED_STAT_MAX_BYTES = 1024 * 1024
/** 未跟踪行数统计的并发宽度（一次别把一堆小文件全读进内存）。 */
const GIT_UNTRACKED_STAT_CONCURRENCY = 4

/**
 * 读一个未跟踪条目的内容：**预览与行数统计共用这一份判定**，别分裂成两套。
 *
 * 判定顺序：越界 → 读不到 → 不是文件（未跟踪目录整条）→ 超过上限 → 含 NUL（二进制）→
 * 文本（CRLF 归一到 LF）。两个调用方只差一个字节上限（预览 512KB、行数统计 1MiB），
 * 二进制 / 目录 / 过大 / 缺失这几条判定是同一份——避免「预览说能看、统计说没有」的分叉。
 */
type UntrackedRead =
  | { kind: 'outside' }
  | { kind: 'missing' }
  | { kind: 'dir' }
  | { kind: 'tooLarge'; bytes: number }
  | { kind: 'binary' }
  | { kind: 'text'; text: string }

function readUntracked(cwd: string, file: string, maxBytes: number): UntrackedRead {
  const abs = resolve(cwd, file)
  if (!workspacePathInside(abs, cwd)) return { kind: 'outside' }
  let stat: Stats
  try {
    stat = statSync(abs)
  } catch {
    return { kind: 'missing' }
  }
  if (!stat.isFile()) return { kind: 'dir' }
  if (stat.size > maxBytes) return { kind: 'tooLarge', bytes: stat.size }
  const bytes = readFileSync(abs)
  if (bytes.includes(0)) return { kind: 'binary' }
  // CRLF 归一：diff 行按 LF 切，行尾的 \r 留着会在行里显示成方块。
  return { kind: 'text', text: bytes.toString('utf8').replace(/\r\n/g, '\n') }
}

/**
 * 按内容给未跟踪文件合成一段 unified diff。
 *
 * 为什么不用 `git diff --no-index`：Windows 上它会带平台相关的头，壳的解析对它并不
 * 宽容（参考实现在这里同样退回最小形态）。自己拼的形态最稳，只需要
 * `diff --git` / `--- /dev/null` / `+++ b/<路径>` / 全 `+` 行这几样。
 * 读不成文本的（二进制、过大、目录条目、已消失）给一句说明，不假装「没有改动」。
 */
function untrackedPreview(cwd: string, file: string): { patch: string; note: string } {
  const read = readUntracked(cwd, file, UNTRACKED_PREVIEW_MAX_BYTES)
  if (read.kind === 'outside') return { patch: '', note: `${file}：路径超出工作目录。` }
  if (read.kind === 'missing') return { patch: '', note: `${file}：读不到这个条目（未跟踪目录里的整体条目或文件已不在了）。` }
  if (read.kind === 'dir') return { patch: '', note: `${file}：未跟踪目录整条收录，展开看里面请用文件页签。` }
  if (read.kind === 'tooLarge') {
    return { patch: '', note: `${file}：${Math.round(read.bytes / 1024)}KB，超过 ${String(UNTRACKED_PREVIEW_MAX_BYTES / 1024)}KB 不合成预览。` }
  }
  if (read.kind === 'binary') return { patch: '', note: `${file}：二进制文件，没有可预览的文本差异。` }
  const text = read.text
  if (text === '') return { patch: '', note: `${file}：空文件，没有内容可看。` }
  const hasTrailingNewline = text.endsWith('\n')
  const lines = text.split('\n')
  if (hasTrailingNewline) lines.pop()
  const head = [`diff --git a/${file} b/${file}`, 'new file mode 100644', '--- /dev/null', `+++ b/${file}`]
  const body =
    lines.length === 0
      ? []
      : [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`), ...(hasTrailingNewline ? [] : ['\\ No newline at end of file'])]
  return { patch: `${[...head, ...body].join('\n')}\n`, note: '' }
}

/**
 * 未跟踪文件的行数（口径照参考实现：≤{@link GIT_UNTRACKED_STAT_MAX_BYTES} 才数、
 * 含 NUL 即二进制记 0、读不到 / 目录 / 过大一律 0；未跟踪只有新增，`removed` 恒 0）。
 * 数换行符而不是走 `diff --numstat`——未跟踪文件根本不在 diff 里。
 */
function countUntrackedLines(cwd: string, file: string): number {
  const read = readUntracked(cwd, file, GIT_UNTRACKED_STAT_MAX_BYTES)
  if (read.kind !== 'text' || read.text === '') return 0
  const newlines = read.text.split('\n').length - 1
  return read.text.endsWith('\n') ? newlines : newlines + 1
}

/** 并发给多个未跟踪条目数行数（宽度 {@link GIT_UNTRACKED_STAT_CONCURRENCY}）。 */
async function untrackedLineStats(cwd: string, paths: readonly string[]): Promise<Map<string, number>> {
  const stats = new Map<string, number>()
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const path = paths[next]
      next += 1
      if (path === undefined) continue
      stats.set(path, countUntrackedLines(cwd, path))
    }
  }
  const width = Math.max(1, Math.min(GIT_UNTRACKED_STAT_CONCURRENCY, paths.length))
  await Promise.all(Array.from({ length: width }, () => worker()))
  return stats
}

/**
 * tracked 改动的 diff 文本：HEAD 在就一段 `diff HEAD`（已暂存 + 未暂存合并在一份里），
 * HEAD 没出生就改成未暂存 + 已暂存两段拼——这是唯一能在空仓库里出 diff 的走法。
 *
 * `staged` 为真时只取已暂存段（index vs HEAD）；`file` 为空时 pathspec 用 `.`，把范围
 * 限定在**工作目录子树**内——git 从子目录跑 `diff HEAD` 默认会带上仓库根那侧别的目录的
 * 改动，而「只列 cwd 之内的变更」这条在 diff 这一层同样要成立。
 */
async function trackedDiff(cwd: string, guard: readonly string[], file?: string, staged = false): Promise<string> {
  const tail = ['--', file ?? '.']
  if (staged) return git(cwd, ['diff', '--cached', ...guard, ...tail]).catch(() => '')
  if (await hasHead(cwd)) return git(cwd, ['diff', 'HEAD', ...guard, ...tail])
  const parts = await Promise.all([
    git(cwd, ['diff', ...guard, ...tail]).catch(() => ''),
    git(cwd, ['diff', '--cached', ...guard, ...tail]).catch(() => ''),
  ])
  return parts.filter((part) => part !== '').join('\n')
}

/** 文件面板可直接预览的图片扩展名 → MIME（fs-read 按 kind:'image' 回 base64）。 */
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  // AVIF 与 PNG 一样是 `<img>` 直接吃的格式（Chromium / Safari 都支持）：读图卡在桌面端
  // 按扩展名走 fs-read 现读，不补这一条 AVIF 就会被当成文本读成乱码。
  avif: 'image/avif',
}

/** 走 base64 整读再由 renderer 解析的格式（fs-read 按 kind:'bytes' 回）。 */
const BYTES_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12',
  // Word / PowerPoint（OOXML）：renderer 侧 docx-preview / pptx-renderer 直接吃整包字节。
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** 明确的二进制扩展名：不读内容，renderer 画「暂不支持预览」占位。 */
const BINARY_EXTS = new Set([
  'exe', 'dll', 'so', 'dylib', 'node', 'bin', 'msi', 'apk',
  'zip', '7z', 'rar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'tar',
  'jar', 'class', 'pyc', 'pyd', 'wasm',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp3', 'wav', 'flac', 'ogg', 'm4a',
  'mp4', 'mov', 'avi', 'mkv', 'webm', 'flv',
  'psd', 'ai', 'sketch', 'blend',
  'db', 'sqlite', 'sqlite3', 'mdb', 'accdb',
  // 老格式没有纯前端渲染器（OOXML 之外的二进制/容器），仍按不读内容处理；.docx/.pptx 走 BYTES_MIME。
  'doc', 'ppt', 'xls', 'odt', 'ods',
])

/** 文件名的自然序（数字按值、大小写不敏感），移植 dsh orderEntries 的排序器。 */
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * 设置面文案的取词器：语言来自 `config.yaml` 的 `language:`，字典是本包的
 * `locale/ui.zh.json` / `ui.en.json`（与界面半共用同一套判定，见 core/i18n.ts）。
 */
const t = hostT(import.meta.dirname)

/** 「额外工作区根」设置分区的 id（同时是界面导航键）。 */
const WORKSPACE_ROOTS_SECTION = 'desktop-dock-workspaces'

/**
 * 设置分区「额外工作区根」：把 `config.yaml` 的 `workspaceRoots` 交给用户编辑。
 *
 * 这里是**宿主侧**的授权入口：写进配置的根，`fs-list` 才能切过去；界面本身
 * 没有任何办法凭空加一个根。分区只渲染一个文本字段（每行一个绝对路径）。
 *
 * 它并进「通用」页末尾（`parent`），不单占左栏一格：会话目录永远是第一个根，
 * 这份清单只在「同时盯着好几个目录」时才要动。
 */
function workspaceRootsSection(): SettingsSectionSpec {
  const fields: SettingsField[] = [
    {
      type: 'text',
      key: 'workspaceRoots',
      label: t('field.workspaceRoots.label'),
      placeholder: t('field.workspaceRoots.placeholder'),
      help: t('field.workspaceRoots.help'),
      mono: true,
    },
  ]
  return {
    id: WORKSPACE_ROOTS_SECTION,
    title: t('section.workspaceRoots.title'),
    subtitle: t('section.workspaceRoots.subtitle'),
    order: 42,
    parent: 'general',
    fields: () => fields,
    values: (): SettingsValues => ({ workspaceRoots: readWorkspaceRootsConfig().raw.join('\n') }),
    save: (key, value): string | void => {
      if (key !== 'workspaceRoots') return t('save.unknownKey', { key })
      if (typeof value !== 'string') return t('save.notText')
      const saved = writeWorkspaceRootsConfig(value)
      if (saved.invalid.length === 0) return t('save.ok')
      return t('save.dropped', { entries: saved.invalid.join('；') })
    },
  }
}

/** 支持的终端 shell（payload.shell 白名单；spawn 首参必须是字面量——安全扫描静态规则）。 */
function spawnShell(shell: string, cwd: string): ChildProcess {
  switch (shell) {
    case 'pwsh':
      return spawn('pwsh.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', '-'], { cwd, windowsHide: true })
    case 'cmd':
      return spawn('cmd.exe', ['/Q', '/K'], { cwd, windowsHide: true })
    case 'bash':
      return spawn('bash.exe', ['--noprofile', '--norc'], { cwd, windowsHide: true })
    case 'node':
      return spawn('node.exe', ['-i'], { cwd, windowsHide: true })
    default:
      return spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', '-'], { cwd, windowsHide: true })
  }
}

/**
 * 终端输入里可能改目录的简单 `cd` 行（F-40）：返回更新后的当前 / 上一次目录。
 *
 * 只认单条 `cd [路径]`（空 = home、`-` = 上一次目录、`~` / `~/` 前缀、成对引号）；
 * 含 `&&` / `;` / `|` / 重定向 / 变量 / 反引号的复合命令不猜——误把一个不在树里的终端
 * 算成占用会挡住删除，漏判只是回到旧行为。路径不存在 / 不是目录也不更新（与 shell 一致）。
 */
export function cwdAfterTerminalInput(
  currentCwd: string,
  previousCwd: string,
  data: string,
  home: string,
): { cwd: string; prevCwd: string } {
  let cwd = currentCwd
  let prevCwd = previousCwd
  for (const raw of data.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    if (/[;&|<>$`]/.test(line)) continue
    const match = /^cd(?:\s+(.*))?$/i.exec(line)
    if (match === null) continue
    let target = (match[1] ?? '').trim()
    if (target === '') {
      target = home
    } else if (target === '-') {
      target = previousCwd !== '' ? previousCwd : currentCwd
    } else {
      if (
        target.length >= 2 &&
        ((target.startsWith('"') && target.endsWith('"')) ||
          (target.startsWith("'") && target.endsWith("'")))
      ) {
        target = target.slice(1, -1)
      }
      if (target === '~') target = home
      else if (target.startsWith('~/') || target.startsWith('~\\')) target = join(home, target.slice(2))
      else if (!isAbsolute(target)) target = resolve(cwd, target)
    }
    if (target === '') continue
    try {
      if (!statSync(target).isDirectory()) continue
    } catch {
      continue
    }
    const next = resolve(target)
    if (next !== resolve(cwd)) {
      prevCwd = cwd
      cwd = next
    }
  }
  return { cwd, prevCwd }
}

/**
 * 终端子进程的实际当前目录（F-40）。
 *
 * Linux 读 `/proc/<pid>/cwd`，macOS 调 `lsof -a -p <pid> -d cwd -Fn`；其它平台（Windows）
 * 或读不到时回落到按 `cd` 输入追踪的目录。状态面板里的持久终端 / 应用外终端不在这里。
 */
function childCwdOf(term: { child: ChildProcess; cwd: string }): string {
  const pid = term.child.pid
  if (pid === undefined) return term.cwd
  if (process.platform === 'linux') {
    try {
      const target = readlinkSync(`/proc/${String(pid)}/cwd`)
      return target.endsWith(' (deleted)') ? target.slice(0, -' (deleted)'.length) : target
    } catch {
      return term.cwd
    }
  }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const line = out.split(/\r?\n/).find((item) => item.startsWith('n') && item.length > 1)
      if (line !== undefined) return line.slice(1)
    } catch {
      // lsof 不在 / 读不到：回落追踪值。
    }
  }
  return term.cwd
}

export const desktopDockPlugin: Plugin.Object = {
  name: 'desktop-dock',
  provide: 'dock',
  apply(ctx, config) {
    /**
     * 兜底工作目录：插件挂载时进程的启动目录。只在拿不到当前会话时用它
     * （宿主刚起来还没有会话的极短窗口）。它不是主基准——见 {@link baseCwd}。
     */
    const fallbackCwd = (config as { cwd?: string } | undefined)?.cwd ?? process.cwd()

    /**
     * 本次请求的工作目录基准：**当前会话的 cwd**，取不到才落回启动目录。
     *
     * 为什么不用挂载时定死的 `process.cwd()`：常驻多会话模型下（0.6.48 起），
     * 同一宿主进程里不同会话的 cwd 不同，进程 cwd 只是「宿主从哪启动的」。
     * 拿启动目录当基准，用户切到别的工作区的会话后，文件树 / git / 终端会
     * 继续指着那个目录（0.6.67 报障：文件管理显示的不是对应工作区的文件）。
     * 沙箱的 `canWrite(path, cwd)` 早就用「会话工作目录随会话走」的口径，
     * 这一份与它对齐；安全边界（`inside` 检查）仍然在，只是基准从进程目录
     * 换成了会话目录——越界读写与从前一样被拒。
     */
    const baseCwd = (): string => {
      const session = ctx.get('session') as
        | { current(): { meta?: { cwd?: unknown } } }
        | undefined
      const cwd = session?.current().meta?.cwd
      return typeof cwd === 'string' && cwd !== '' ? cwd : fallbackCwd
    }

    // ---- 终端会话（管道模式：行缓冲输入由 renderer 负责，这里每行执行） ----
    // 记下每条终端的当前目录：删工作树前要问「有没有终端开在这棵树里」（ZCode §3.11）。
    // 起始是 spawn 目录；`term-input` 里的简单 `cd` 跟进更新（F-40），Unix 上还能读实际 cwd。
    const terms = new Map<string, { child: ChildProcess; cwd: string; prevCwd: string }>()
    let termSeq = 0

    /**
     * 写类 op 的审批闸：与工具调用同一套裁决（`approval.decide`），所以权限模式
     * （只读 / 自动编辑 / 完全访问 / AI 审查）对"文件面板里按一下暂存"同样成立，
     * 不需要给界面另立一套策略。
     *
     * 带 `sessionId` / `sessionPath`：卡归发起这次操作的会话（P0-6）。缺省时审批会退回
     * 「此刻查看的会话」，后台会话的卡就会记到别人名下——目标续跑被挡、审计也记错会话。
     *
     * 失败方向：**审批服务没起来就拒**——宁可这次点不动，也不要在没有闸门的情况下改仓库。
     */
    const requireWriteApproval = async (
      op: DockWriteOp,
      payload: Record<string, unknown>,
      cwd: string,
    ): Promise<void> => {
      const approval = ctx.get('approval')
      if (approval === undefined) throw new Error(`写操作 ${op} 需要审批服务，但它没有起来`)
      const label = DOCK_WRITE_LABEL[op]
      // 卡跟发起这次操作的会话走（P0-6）：与 `baseCwd()` 读的是同一条会话，
      // 别让审批按「此刻查看的会话」兜底（后台会话的卡会挡住前台目标，审计也记错会话）。
      const session = (ctx.get('session') as
        | { current(): { meta?: { id?: unknown }; filePath?: unknown } }
        | undefined)?.current()
      const sessionId = typeof session?.meta?.id === 'string' ? session.meta.id : undefined
      const sessionPath = typeof session?.filePath === 'string' ? session.filePath : undefined
      const decision = await approval.decide(
        {
          toolName: label.toolName,
          argsSummary: label.summary(payload),
          args: { ...payload },
          cwd,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(sessionPath === undefined ? {} : { sessionPath }),
        },
        new AbortController().signal,
      )
      if (decision === 'reject') throw new Error(`已拒绝：${label.toolName}`)
    }

    const runOp = async (op: string, payload: Record<string, unknown>, cwd: string): Promise<unknown> => {
      switch (op) {
        // ---- 终端（管道模式；无 tty，交互式全屏程序不可用） ----
        case 'term-spawn': {
          const id = `t${++termSeq}`
          const dir = resolve(cwd, safeArg(payload.cwd ?? '.', true))
          if (!workspacePathInside(dir, cwd)) throw new Error('路径超出工作目录')
          // shell 白名单：非白名单值回落 PowerShell
          const shell = ['powershell', 'pwsh', 'cmd', 'bash', 'node'].includes(String(payload.shell ?? ''))
            ? String(payload.shell)
            : 'powershell'
          const child = spawnShell(shell, dir)
          terms.set(id, { child, cwd: dir, prevCwd: dir })
          child.stdout?.on('data', (chunk: Buffer) => ctx.emit('dsc/dock-data', id, chunk.toString()))
          child.stderr?.on('data', (chunk: Buffer) => ctx.emit('dsc/dock-data', id, chunk.toString()))
          child.on('exit', (code) => {
            terms.delete(id)
            ctx.emit('dsc/dock-data', id, `\r\n[终端会话已退出（code ${code ?? 0}）]\r\n`)
          })
          return { id, shell }
        }
        case 'term-input': {
          const term = terms.get(String(payload.id ?? ''))
          if (term === undefined) throw new Error('终端会话不存在')
          const data = String(payload.data ?? '')
          term.child.stdin?.write(data)
          const next = cwdAfterTerminalInput(term.cwd, term.prevCwd, data, homedir())
          term.cwd = next.cwd
          term.prevCwd = next.prevCwd
          return { ok: true }
        }
        case 'term-kill': {
          const term = terms.get(String(payload.id ?? ''))
          if (term !== undefined) {
            terms.delete(String(payload.id ?? ''))
            term.child.kill()
          }
          return { ok: true }
        }

        // ---- 文件系统（限 cwd 或宿主已授权的工作区根之内） ----
        case 'fs-list': {
          // 根只能从宿主侧的授权清单里挑（cwd 恒在首位）；payload.root 只是「选哪一个」，
          // 不是「加一个」——渲染进程传什么路径都要先过这张清单。
          const requested = payload.root === undefined || payload.root === ''
            ? cwd
            : resolve(cwd, safeArg(payload.root))
          const root = matchWorkspaceRoot(requested, cwd)
          if (root === null) throw new Error('这个目录不在已授权的工作区里')
          const dir = resolve(root, safeArg(payload.dir ?? '.'))
          // 授权之后仍要判一次越界：`dir` 里的 `..` 不能把范围带出这个根。
          if (!workspacePathInside(dir, root)) throw new Error('路径超出工作目录')
          const maxEntries = typeof payload.maxEntries === 'number' && payload.maxEntries > 0 ? Math.floor(payload.maxEntries) : 2000
          const listed = readdirSync(dir, { withFileTypes: true })
          const entries = listed.slice(0, maxEntries).map((entry) => {
            let size = 0
            if (!entry.isDirectory()) {
              try {
                size = statSync(join(dir, entry.name)).size
              } catch {
                size = 0
              }
            }
            return { name: entry.name, dir: entry.isDirectory(), size }
          })
          entries.sort((a, b) => (a.dir === b.dir ? NAME_COLLATOR.compare(a.name, b.name) : a.dir ? -1 : 1))
          return { cwd: dir, root, entries, truncated: listed.length > maxEntries }
        }
        case 'fs-roots': {
          // 已授权根的清单（会话 cwd 恒在首位）：只读配置，不读盘、不遍历。
          // 界面拿它决定 @ 补全扫几个根、哪些候选给绝对路径；根仍然只有写进
          // `workspaceRoots` 配置的那些，界面无法借这个 op 扩权。
          const roots = allowedWorkspaceRoots(cwd)
          return {
            cwd: roots[0] ?? resolve(cwd),
            roots: roots.map((path, index) => ({ path, name: basename(path), main: index === 0 })),
          }
        }
        case 'fs-read': {
          const file = resolve(cwd, safeArg(payload.file ?? '.'))
          if (!workspacePathInside(file, cwd)) throw new Error('路径超出工作目录')
          const stat = statSync(file)
          const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase()
          const mime = IMAGE_MIME[ext]
          if (mime !== undefined) {
            // 图片按 base64 回给 renderer 画 <img>（SVG 也是图片路，免得当文本读成 XML）
            if (stat.size > 5 * 1024 * 1024) return { path: file, kind: 'image', tooLarge: true, mime, base64: '' }
            return { path: file, kind: 'image', tooLarge: false, mime, base64: readFileSync(file).toString('base64') }
          }
          const bytesMime = BYTES_MIME[ext]
          if (bytesMime !== undefined) {
            // PDF / XLSX / DOCX / PPTX 整读成 base64，renderer 侧再解析渲染（≤10MB，超限不读）
            if (stat.size > 10 * 1024 * 1024) return { path: file, kind: 'bytes', tooLarge: true, mime: bytesMime, base64: '', size: stat.size }
            return { path: file, kind: 'bytes', tooLarge: false, mime: bytesMime, base64: readFileSync(file).toString('base64'), size: stat.size }
          }
          // 视频：**不信扩展名**，读文件头按魔数认（mp4/mov/m4v、webm/mkv、avi）。
          // 判成视频就落进附件仓库，回同源地址给 renderer 的 <video>——视频动辄几十 MB，
          // 走 base64 塞进 fs-read 的回包既顶内存也顶界面通道的请求体上限。
          // 顺序：先 stat 判大小、再读头；超 200MiB 连头都不读，直接回「过大」占位。
          // 只对普通文件做：目录/不存在的路径维持原来的报错路径（stat/读盘自己抛）。
          if (stat.isFile()) {
            let sniffed: ReturnType<typeof sniffMedia> | null = null
            try {
              sniffed = sniffMedia(readHeadBytes(file, MEDIA_HEAD_BYTES))
            } catch {
              // 头都读不到（权限/被占用）就当认不出：交给下面原有分支，报错口径与以前一致。
              sniffed = null
            }
            if (sniffed?.kind === 'video') {
              if (stat.size > MAX_MEDIA_BYTES) return { path: file, kind: 'tooLarge', tooLarge: true, bytes: stat.size }
              // 流式入库：以前是 readFileSync 整段读进内存再 save，200MiB 视频会顶爆进程堆。
              const meta = await attachmentStore().saveFile(file, basename(file))
              return { path: file, kind: 'video', mime: meta.mime, bytes: meta.bytes, url: meta.url }
            }
          }
          if (BINARY_EXTS.has(ext)) {
            return { path: file, kind: 'binary', tooLarge: false, size: stat.size }
          }
          if (stat.size > 512 * 1024) return { path: file, kind: 'text', tooLarge: true, text: '' }
          return { path: file, kind: 'text', tooLarge: false, text: readFileSync(file, 'utf8') }
        }

        // ---- git（execFile 固定子命令） ----
        case 'git-status': {
          // 空仓库（尚无任何提交）时 HEAD 不存在：git 把分支名打到 stdout 但退出码 128，
          // 这里按读不到处理，显示占位分支名
          const branch = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
            .then((out) => out.trim())
            .catch(() => '(无提交)')
          // 工作目录在仓库里的前缀：porcelain / numstat 报的都是仓库根相对路径，展示要剥掉
          // 它、范围要收在它之内（见 toWorkspacePath）。
          const prefix = await repoPrefix(cwd)
          // `-z`：路径原样给（默认的 C 引号会把非 ASCII 路径写成 `"a\350b"`，界面点不动）
          const porcelain = await git(cwd, ['status', '--porcelain=v1', '-z'])
          const staged: string[] = []
          const unstaged: string[] = []
          const untrackedRepo: string[] = []
          let dirtyFileCount = 0
          for (const { code, file } of parsePorcelainZ(porcelain)) {
            const path = toWorkspacePath(file, prefix)
            // 工作目录之外的变更整条不列（对齐参考实现，也与 workspacePathInside() 的安全边界一致）。
            if (path === null) continue
            dirtyFileCount += 1
            if (code === '??') untrackedRepo.push(path)
            else {
              if (code[0] !== ' ' && code[0] !== '?') staged.push(`${code} ${path}`)
              if (code[1] !== ' ') unstaged.push(`${code} ${path}`)
            }
          }
          // `stats: true` = 状态面板「Git 工具」区与 Git 页签文件行要的每文件增删行数。
          // 已暂存 = index vs HEAD；未暂存 = worktree vs index——两段分开拿才给得出每文件
          // 数字（空仓库里 `--cached` 是「相对空树」，照样算得出）。
          if (payload.stats !== true) return { branch, staged, unstaged, untracked: untrackedRepo }
          const [stagedNumstat, unstagedNumstat] = await Promise.all([
            git(cwd, ['diff', '--cached', '--numstat', '-z']).catch(() => ''),
            git(cwd, ['diff', '--numstat', '-z']).catch(() => ''),
          ])
          const stagedStats = workspaceNumstat(prefix, stagedNumstat)
          const unstagedStats = workspaceNumstat(prefix, unstagedNumstat)
          // 未跟踪不在 diff 里：逐文件读内容数换行符（≤1MiB、含 NUL 记 0、removed 恒 0）。
          const untrackedLineMap = await untrackedLineStats(cwd, untrackedRepo)
          const untracked: string[] = []
          const untrackedStats: Record<string, { added: number; removed: number }> = {}
          for (const path of untrackedRepo) {
            const added = untrackedLineMap.get(path) ?? 0
            // 0 增 0 删的未跟踪项不进列表（目录折叠条目 `…/` 结尾的保留）——空文件、构建
            // 产物、读不动的二进制不该以 +0/−0 占着列表；目录条目仍留作暂存入口。
            if (added === 0 && !path.endsWith('/')) continue
            untracked.push(path)
            untrackedStats[path] = { added, removed: 0 }
          }
          let added = 0
          let removed = 0
          for (const stat of [...Object.values(stagedStats), ...Object.values(unstagedStats), ...Object.values(untrackedStats)]) {
            added += stat.added
            removed += stat.removed
          }
          return { branch, staged, unstaged, untracked, added, removed, dirtyFileCount, stagedStats, unstagedStats, untrackedStats }
        }
        case 'git-branches': {
          // 本地分支清单（输入框上那颗分支钮的菜单读它）。排序照参考实现：当前分支永远
          // 第一，其余按「最后一次提交时间」从新到旧——刚动过的分支最可能是要切的那个。
          // 空仓库（还没提交过）时 `refs/heads` 是空的，但 HEAD 那个分支名仍然有意义，
          // 所以把 `rev-parse --abbrev-ref HEAD` 的结果补进清单里（它不在 refs 里）。
          const head = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
            .then((out) => out.trim())
            .catch(() => '')
          const detached = head === 'HEAD'
          const current = detached ? '' : head
          const records = await git(cwd, [
            'for-each-ref',
            'refs/heads',
            // 名字 + 最后一次提交的 unix 秒（排序用）。%00 是 NUL：分支名里可能有空格，
            // 拿 \t 或空格切都会切坏。参考实现这一条还带 upstream 与 objectname，
            // dsc 的菜单不显示它们，就不多取。
            '--format=%(refname:short)%00%(committerdate:unix)',
          ])
            .then((out) => out.split('\n').map((line) => line.trimEnd()).filter((line) => line !== ''))
            .catch(() => [] as string[])
          interface BranchRow {
            name: string
            current: boolean
            at: number
          }
          const rows: BranchRow[] = []
          for (const line of records) {
            const [name = '', at = ''] = line.split('\0')
            if (name === '') continue
            const seconds = Number.parseInt(at, 10)
            rows.push({ name, current: name === current, at: Number.isFinite(seconds) ? seconds : 0 })
          }
          if (current !== '' && !rows.some((row) => row.name === current)) {
            rows.push({ name: current, current: true, at: Number.POSITIVE_INFINITY })
          }
          rows.sort((left, right) => (left.current !== right.current ? (left.current ? -1 : 1) : right.at - left.at))
          // 远端分支（refs/remotes）：工作树的「从哪个起点检出」也能选远端跟踪分支
          // （ZCode 同款，不执行 git fetch，只用本地已有的 remote-tracking ref）。
          const remotes = await git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
            .then((out) =>
              out
                .split('\n')
                .map((line) => line.trim())
                .filter((name) => name !== '' && !name.endsWith('/HEAD')),
            )
            .catch(() => [] as string[])
          return {
            current,
            detached,
            // 空仓库时 current 是 git 给的那个默认分支名（如 master），但它还不在清单里
            // 也算「当前」——前端拿 current 判重，所以这里不重复上报。
            branches: rows.map((row) => ({ name: row.name, current: row.current })),
            remotes,
          }
        }
        case 'git-stage': {
          const files = (Array.isArray(payload.files) ? payload.files : []).map((file) => safeArg(file))
          await git(cwd, ['add', '--', ...files])
          return { ok: true }
        }
        case 'git-unstage': {
          const files = (Array.isArray(payload.files) ? payload.files : []).map((file) => safeArg(file))
          await git(cwd, ['reset', 'HEAD', '--', ...files])
          return { ok: true }
        }
        case 'git-commit': {
          const text = safeArg(payload.message, true)
          if (text.trim() === '') throw new Error('提交信息为空')
          // 提交对话框勾了未暂存文件时一次带过来：先暂存这批路径再提交，两步同属这一条
          // 写类 op（同一张审批卡覆盖），免得「暂存」与「提交」各弹一次。
          const paths = (Array.isArray(payload.paths) ? payload.paths : []).map((file) => safeArg(file))
          if (paths.length > 0) await git(cwd, ['add', '--', ...paths])
          return { ok: true, output: (await git(cwd, ['commit', '-m', text])).slice(0, 1200) }
        }
        case 'git-checkout': {
          // `switch --no-guess`（git ≥ 2.23）：`checkout <名字>` 在同名文件存在时会有
          // 「是分支还是路径」的歧义，`--no-guess` 也不会顺手替用户从远端建分支。
          // 工作树有冲突性的改动时 git 自己会拒（stderr 里说得清清楚楚），原样抛给界面。
          const branch = safeArg(payload.branch)
          if (branch === '') throw new Error('没有指定要切到哪个分支')
          await git(cwd, ['switch', '--no-guess', branch])
          return { ok: true, branch }
        }
        case 'git-branch-create': {
          const name = safeArg(payload.branch)
          if (name.trim() === '') throw new Error('没有指定新分支名')
          await git(cwd, ['switch', '--no-guess', '-c', name])
          return { ok: true, branch: name }
        }
        case 'git-log': {
          // `graph: true` = 「Git 图谱」页签要的那一份：`--graph` 画的图线 + 每条提交的读数，
          // 一次取回，界面不自己推算泳道。
          //
          // `%x01` 是**哨兵**：`--graph` 会把纯图线（合并进来的那几行续线）也打成独立行，
          // 那些行没有提交信息。拿一个不可能出现在 git 默认输出里的控制字符打头，
          // 解析时「有没有 \x01」就等价于「这行是不是一条提交」，比按 `*` 猜稳。
          if (payload.graph === true) {
            const asked = Number(payload.limit)
            const limit = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), 200) : 60
            return {
              graph: await git(cwd, [
                'log',
                '--graph',
                '--pretty=format:%x01%h%x09%an%x09%ad%x09%s',
                '--date=short',
                '-n',
                String(limit),
              ]),
            }
          }
          return {
            log: await git(cwd, ['log', '--pretty=format:%h%x09%an%x09%ad%x09%s', '--date=short', '-n', '30']),
          }
        }
        case 'git-diff': {
          // file 为空 = 全部未提交改动（tracked 段含已暂存 + 未暂存，外加未跟踪的合成段）；
          // 指定文件 = 单文件。`staged: true` 时单文件只取已暂存段（index vs HEAD）。
          // --no-textconv --no-ext-diff 是 codex /diff 的 git 安全姿势：文本转换与
          // 外部 diff driver 都可能配置成执行任意程序，看个 diff 不该替用户跑它们。
          const guard = ['--no-textconv', '--no-ext-diff']
          const file = typeof payload.file === 'string' ? safeArg(payload.file) : ''
          const staged = payload.staged === true
          const untracked = await untrackedPaths(cwd)
          if (file !== '') {
            // 未跟踪的目录条目带尾斜杠（`dsh-TUI/`）：两边都剥掉再比，别让尾斜杠把它
            // 甩进 tracked 那一路（那样只会回一份空 diff，看着像「没改动」）。
            const wanted = file.replace(/\/+$/, '')
            if (!staged && untracked.some((path) => path.replace(/\/+$/, '') === wanted)) {
              const preview = untrackedPreview(cwd, file)
              return preview.patch === ''
                ? { diff: '', note: preview.note }
                : { diff: preview.patch.slice(0, 20000) }
            }
            return { diff: (await trackedDiff(cwd, guard, file, staged)).slice(0, 20000) }
          }
          // 全量：tracked 段打头，未跟踪的按内容合成段跟上（git 自己不为未跟踪文件出
          // patch，但「全部改动」的条数本来就含它们，看不到会像坏掉）。
          const chunks = await trackedDiff(cwd, guard).then((text) => (text === '' ? [] : [text]))
          let synthesized = 0
          let bytes = 0
          let skipped = 0
          for (const path of untracked) {
            if (synthesized >= UNTRACKED_PREVIEW_MAX_FILES || bytes >= UNTRACKED_PREVIEW_MAX_TOTAL_BYTES) {
              skipped += 1
              continue
            }
            const preview = untrackedPreview(cwd, path)
            if (preview.patch === '') {
              skipped += 1
              continue
            }
            synthesized += 1
            bytes += preview.patch.length
            chunks.push(preview.patch)
          }
          return {
            diff: chunks.join('\n').slice(0, 20000),
            note: skipped === 0 ? '' : `另有 ${skipped} 个未跟踪条目没有合成预览，点这些行看各自的原因。`,
          }
        }
        default:
          throw new Error(`dock 未知操作：${op}`)
      }
    }

    /**
     * 一次 dock 请求：取当前会话的工作目录 → 写类先过审批闸 → 执行 → 写类落盘后催一拍
     * git 读数。
     *
     * 催拍那一步是给界面那颗分支钮（宿主快照面 `surfaces.git`）的：提交 / 暂存 / 切分支 /
     * 建分支都改了「当前分支 + 改动计数」，界面正盯着这一步的结果，不该等下一个 12 秒。
     */
    const handle = async (op: string, payload: Record<string, unknown>): Promise<unknown> => {
      // 基准目录按「当前会话」现取：切会话后下一次读取就落到新工作区（终端/git 同理）。
      const cwd = baseCwd()
      // 写类先过闸，再进 switch（闸门只挡写类，读类与终端不受影响）。
      const write = isDockWriteOp(op)
      if (write) await requireWriteApproval(op, payload, cwd)
      const out = await runOp(op, payload, cwd)
      if (write) ctx.get('git')?.refresh()
      return out
    }

    ctx.provide('dock', {
      handle,
      /** 当前目录落在 `root` 之内的终端数量（工作树删除前检查用；Unix 读实际 cwd，别处按 cd 追踪）。 */
      terminalsUnder(root: string): number {
        let count = 0
        for (const term of terms.values()) {
          if (workspacePathInside(childCwdOf(term), root)) count += 1
        }
        return count
      },
    })

    // 设置分区：dock 不声明 inject（见 README），这里现取；settings 没起来就只是没有这块界面。
    const settings = ctx.get('settings') as
      | { registerSection(section: SettingsSectionSpec, options?: { inSettings?: boolean }): () => void }
      | undefined
    // 额外工作区根是内核级功能，进桌面端设置页而不只是插件中心那张卡。
    const offWorkspaceRoots = settings?.registerSection(workspaceRootsSection(), { inSettings: true })

    // 热卸载必须收干净（2026-09-29 审查）：终端子进程不杀会继续往 dsc/dock-data 吐输出。
    return () => {
      offWorkspaceRoots?.()
      for (const term of terms.values()) {
        try {
          term.child.kill()
        } catch {
          // 已退出的进程 kill 会报错：忽略，目的已达到
        }
      }
      terms.clear()
    }
  },
}

/**
 * 路径是否落在 `root` 之内（Windows 大小写归一）。
 *
 * 只判「相对路径首段有没有冒号」不够：`relative('C:\ws', '\\srv\share')` 与
 * `relative('C:\ws', '\\?\C:\Windows')` 返回的**是绝对路径**（另一个盘 / UNC / 设备
 * 路径压根拼不出相对段），首段为空、不含冒号，于是旧实现判了 true——`fs-list` /
 * `fs-read` 能因此列出、读到任意目录。所以先按 `isAbsolute(rel)` 直接拒。
 *
 * 导出是为了让 `tests/workspace-roots.test.mjs` 用纯函数钉住这三条绕过路径。
 */
export function workspacePathInside(path: string, root: string): boolean {
  if (!isAbsolute(path)) return false
  const rel = relative(resolve(root), resolve(path)).toLowerCase()
  // rel 仍是绝对路径（UNC `\\srv\share`、`\\?\C:\Windows`、另一个盘符）＝没落在 root 里。
  if (isAbsolute(rel)) return false
  return rel === '' || (!rel.startsWith('..') && !rel.split(/[\\/]/)[0]!.includes(':'))
}
