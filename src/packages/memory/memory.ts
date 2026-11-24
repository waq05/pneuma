/**
 * 长期记忆存储：三格 Markdown 清单，写进磁盘，跨会话留下来。
 *
 * 布局（全部在 `~/.dsc/memory/` 下面）：
 *   global/MEMORY.md            跨项目都成立的事实（2200 字上限）
 *   global/USER.md              用户本人的偏好与习惯（1375 字上限）
 *   workspaces/<键>/MEMORY.md   只属于这个仓库的事实（2200 字上限）
 *   notes/<slug>.md             指针降级搬进来的旧正文（不进注入，模型用 `read` 按需取）
 *
 * 一格就是一个文件，里面用单独一行的 `§` 隔开条目。为什么不用 JSON：用户会直接用
 * 编辑器改这些文件，纯文本改起来没有心智负担，模型也读得懂。
 *
 * 三条要紧的规矩（照 Hermes 的 `tools/memory_tool_store.py` 来，那套跑了很久）：
 *   1. 字数上限连分隔符一起算。超了就整次写入拒绝，并把当前条目回吐出去——不是悄悄截断。
 *      截断会让模型以为写进去了，下次读出来又是另一份，越改越乱。
 *   2. 一批 operations 要么全落盘要么全不落，额度只按最终状态算一次。
 *   3. 磁盘上的文件被外面改过（不是我们上次写的那份）时，先把现状备份成
 *      `.bak.<毫秒时间戳>` 再拒绝这次写入。用户的编辑永远优先，工具不许闷头盖。
 *   4. 跨进程（M5 审计 E2）：三格与台账的读改写都在 `memory-lock.ts` 的「mkdir 锁目录」里，
 *      锁粒度 = 单文件，多文件按 `MEMORY_TARGETS` 固定顺序取锁；拿不到锁就如实失败、
 *      不覆盖。进程内 `lastKnown` 指纹只认自己进程写的内容，跨进程靠这把锁。
 *
 * @module dsc/core/memory
 */
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { dscPath } from '../../core/path-policy.js'
import { DEFAULT_DEMOTE_AT_PERCENT, DEMOTE_MIN_CHARS, notesFileOf, parsePointer, POINTER_VERB, writeNotesBody } from './memory-demote.js'
import { acquireFileLock, acquireFileLocks, withFileLock } from './memory-lock.js'
import { hasWikiPage } from './memory-wiki.js'
import type {
  MemoryCell,
  MemoryConfig,
  MemoryOperation,
  MemoryTarget,
  MemoryType,
  MemoryWriteResult,
  WriteOptions,
} from '../../contract/memory.js'

// 类型定义已搬进 `src/contract/memory.ts`（契约层不再依赖功能包）；这里转出去，
// 老调用方（内核垫片、包内 index）的 import 面不变。
export type {
  MemoryCell,
  MemoryConfig,
  MemoryOperation,
  MemoryTarget,
  MemoryType,
  MemoryWriteResult,
  WriteOptions,
} from '../../contract/memory.js'

export const MEMORY_TARGETS: readonly MemoryTarget[] = ['global', 'user', 'workspace']

/** 分区中文名（错误信息与界面都用它，两处不会写岔）。 */
export const TARGET_LABELS: Record<MemoryTarget, string> = {
  global: '全局事实',
  user: '用户偏好',
  workspace: '本工作区',
}

export const MEMORY_TYPES: readonly MemoryType[] = ['fact', 'feedback', 'reference']

/** 类型中文名（界面与错误信息共用）。 */
export const MEMORY_TYPE_LABELS: Record<MemoryType, string> = {
  fact: '事实',
  feedback: '反馈',
  reference: '参考',
}

/** 条目开头的类型前缀；只认这三个已知词，`[BLOCKED: …]` 这类不会被误读成类型。 */
const ENTRY_TYPE_PREFIX = /^\[(fact|feedback|reference)\]\s*/i

/** 读一条条目：拆出类型与正文（没有前缀 = `fact`）。 */
export function parseEntry(entry: string): { type: MemoryType; text: string } {
  const matched = ENTRY_TYPE_PREFIX.exec(entry)
  if (matched === null) return { type: 'fact', text: entry }
  return { type: matched[1]!.toLowerCase() as MemoryType, text: entry.slice(matched[0].length) }
}

/** 一条条目的类型。 */
export function entryType(entry: string): MemoryType {
  return parseEntry(entry).type
}

/** 一条条目的正文（去掉类型前缀）。 */
export function entryText(entry: string): string {
  return parseEntry(entry).text
}

/** 把类型与正文拼成落盘形状：`fact` 不加前缀（老文件写法不变），其余加 `[类型] `。 */
export function formatEntry(type: MemoryType, text: string): string {
  const body = text.trim()
  return type === 'fact' ? body : `[${type}] ${body}`
}

/** 条目之间的分隔符：换行、`§`、换行。 */
export const ENTRY_DELIMITER = '\n§\n'

/** 各格的缺省字数上限（含分隔符），跟 Hermes 的默认值一致。 */
export const MEMORY_LIMIT_DEFAULTS: Record<MemoryTarget, number> = {
  global: 2200,
  user: 1375,
  workspace: 2200,
}

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  enabled: true,
  userProfile: true,
  workspace: true,
  limits: { ...MEMORY_LIMIT_DEFAULTS },
  writeApproval: false,
  feedbackOnly: true,
  reviewEveryTurns: 10,
  // 默认关（D5 决策）：回合末复盘交给后台做梦，只有「不想开做梦」的人才需要手动打开。
  reviewEnabled: false,
  pruneEnabled: true,
  pruneAfterDays: 60,
  // 一格用到 90% 才允许把长条目降级成指针（0 = 关；见 `memory-demote.ts`）。
  demoteAtPercent: DEFAULT_DEMOTE_AT_PERCENT,
  maxIndexLines: 200,
  maxIndexChars: 25_000,
  // ── 知识库（M5，默认关：先证明「跨来源整理」值钱再考虑默认开）─────────────
  // 三道刹车：页数 200 / 总量 512 KB 管住磁盘，单页 8 KB 管住一次注入的成本，
  // 索引 30 行管住尾消息长度。数字都是 `readConfig` 夹过区间的默认值。
  wikiEnabled: false,
  wikiMaxPages: 200,
  wikiTotalBytes: 524_288,
  wikiMaxPageBytes: 8192,
  wikiInjectLines: 30,
  wikiPagesPerDream: 2,
}

/** 记忆目录根（`~/.dsc/memory`）。 */
export function memoryRoot(): string {
  return dscPath('memory')
}

/** 把工作目录折成一个能当目录名的键：`D:\dsc` → `d-dsc`；过长的补一段哈希。 */
export function workspaceKey(cwd: string): string {
  const full = resolve(cwd)
  const flat = full
    .replace(/[:\\/_\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
  if (flat.length <= 48) return flat === '' ? 'root' : flat
  return `${flat.slice(0, 48)}-${createHash('sha1').update(full.toLowerCase()).digest('hex').slice(0, 8)}`
}

/** 某一格对应的文件路径。 */
export function memoryFileOf(target: MemoryTarget, cwd: string): string {
  if (target === 'user') return join(memoryRoot(), 'global', 'USER.md')
  if (target === 'global') return join(memoryRoot(), 'global', 'MEMORY.md')
  return join(memoryRoot(), 'workspaces', workspaceKey(cwd), 'MEMORY.md')
}

/** 把文件正文折成条目：按分隔符切、去空、去掉每条首尾空白。 */
export function splitEntries(text: string): string[] {
  return text
    .split(/\n?§\n?/g)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
}

/** 把条目拼回文件正文（结尾留一个换行，编辑器里不难看）。 */
export function joinEntries(entries: readonly string[]): string {
  if (entries.length === 0) return ''
  return entries.join(ENTRY_DELIMITER) + '\n'
}

/** 连分隔符一起算的字数。 */
export function usedChars(entries: readonly string[]): number {
  if (entries.length === 0) return 0
  return entries.reduce((sum, entry) => sum + entry.length, 0) + ENTRY_DELIMITER.length * (entries.length - 1)
}

/** 我们上次读过或写过的内容指纹，用来发现「外面改过了」。键是文件路径。 */
const lastKnown = new Map<string, string>()

/** 文件不存在时的指纹，用来跟「存在但内容为空」区分开。 */
const MISSING = ' missing'

/** 备份文件名撞名时最多顺延多少个后缀（同毫秒内几千次备份才可能撞满，够用且不会空转）。 */
const BACKUP_NAME_TRIES = 1000

function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * 读一格。
 *
 * 外部改动在这里发现：磁盘指纹跟我们上次写进去（或上次读到）的不一样，就把现状复制一份
 * 备份，并在 `problem` 里说清楚。本次读取照常返回，要不要写由于调用方决定。
 *
 * @param target - 哪一格。
 * @param cwd - 当前会话的工作目录（决定 workspace 那一格）。
 * @param limits - 各格上限（设置里可改）。
 */
export function readCell(
  target: MemoryTarget,
  cwd: string,
  limits: Record<MemoryTarget, number> = MEMORY_LIMIT_DEFAULTS,
): MemoryCell {
  const filePath = memoryFileOf(target, cwd)
  const limit = Math.max(20, Math.floor(limits[target] ?? MEMORY_LIMIT_DEFAULTS[target]))
  let text = ''
  let missing = false
  try {
    if (!existsSync(filePath)) missing = true
    else text = readFileSync(filePath, 'utf8')
  } catch (error) {
    return {
      target,
      filePath,
      entries: [],
      used: 0,
      limit,
      missing: true,
      problem: `这份记忆文件读不出来：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const disk = missing ? MISSING : fingerprint(text)
  const known = lastKnown.get(filePath)
  let problem = ''
  if (known !== undefined && known !== disk) {
    if (missing) {
      // 文件被外面删掉了（P2-1 复审）。原来这里照样调 `backupFile(filePath, '')`：生成一份
      // **空** .bak，回执却说「改动后的内容留了一份副本」——副本里什么都没有，是在撒谎。
      // 删掉的文件我们已经没有内容可留，就照实说没有副本，让用户知道这次是真的丢了。
      problem = `${TARGET_LABELS[target]}那格记忆文件被外面删掉了，原文件已不存在，没有可留的副本，这一轮先只读不写`
    } else {
      const backup = backupFile(filePath, text)
      problem =
        known === MISSING
          ? `${TARGET_LABELS[target]}那格记忆文件被外面新建了${backup === '' ? '' : `，我们把它原样留了一份副本 ${backup}`}，这一轮先只读不写`
          : `${TARGET_LABELS[target]}那格记忆文件被外面改动过${backup === '' ? '' : `，改动后的内容留了一份副本 ${backup}`}，这一轮先只读不写`
    }
    // 外面这份现状我们现在认了：下一轮以它为基准，不然每次读都报一遍
    lastKnown.set(filePath, disk)
  } else if (known === undefined) {
    lastKnown.set(filePath, disk)
  }
  const entries = splitEntries(text)
  return { target, filePath, entries, used: usedChars(entries), limit, missing, problem }
}

/** 读三格（快照与界面用）。`enabled` 决定哪几格参与。 */
export function readAllCells(
  cwd: string,
  limits: Record<MemoryTarget, number> = MEMORY_LIMIT_DEFAULTS,
  enabled: Record<MemoryTarget, boolean> = { global: true, user: true, workspace: true },
): MemoryCell[] {
  return MEMORY_TARGETS.filter((target) => enabled[target]).map((target) => readCell(target, cwd, limits))
}

/**
 * 只读一格盘上的条目（M3 出处记账的 pre 快照用）。
 *
 * 为什么不直接调 {@link readCell}：`readCell` 带外部改动检测的副作用——发现文件被外面
 * 改过就备份并刷新 `lastKnown`。审计快照如果先读一遍，后面的写入就读不到「被改过」了，
 * 等于替用户把编辑确认掉（2026-11 M3 踩过：外部改动容错用例由拦下变成放行）。
 * 这里只读取条目，不备份、不动 `lastKnown`。
 */
export function readEntriesQuiet(target: MemoryTarget, cwd: string): string[] {
  try {
    return splitEntries(readFileSync(memoryFileOf(target, cwd), 'utf8'))
  } catch {
    return []
  }
}

/**
 * 把磁盘现状复制一份，返回副本文件名。
 *
 * 只复制不搬走：用户正在编辑的那个文件必须留在原地，工具没有资格替他把文件挪掉。
 *
 * 命名（M6，旧账 5a）：`<文件>.bak.<毫秒>`，同一毫秒再撞就追加 `-1`、`-2`……原来精确到秒，
 * 同一秒内的第二次备份会把第一份覆盖掉，等于少留一版用户编辑。用 `COPYFILE_EXCL` /
 * `wx` 建文件，让「判空 + 落盘」一步完成：两个进程抢同一个名字时只有一个能建出来，
 * 另一个顺延到下一个后缀，不会互相覆盖。
 *
 * @param filePath - 要留副本的文件。
 * @param text - 调用方已经读到的内容；文件读不出来时用它当副本内容。
 */
function backupFile(filePath: string, text: string): string {
  const base = `${filePath}.bak.${String(Date.now())}`
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const fromDisk = existsSync(filePath)
    // P2-1（复审）：源文件已经不存在、调用方也没给出内容时别造一份空 .bak——那会被回执
    // 说成「原样副本」，实际是个 0 字节文件。宁可不留，也不留假副本。
    if (!fromDisk && text === '') return ''
    for (let index = 0; index < BACKUP_NAME_TRIES; index += 1) {
      const target = index === 0 ? base : `${base}-${String(index)}`
      try {
        if (fromDisk) copyFileSync(filePath, target, constants.COPYFILE_EXCL)
        else writeFileSync(target, text, { encoding: 'utf8', flag: 'wx' })
        return basename(target)
      } catch (error) {
        // 只接「同名已经被占」这一种，别的错误（权限、源文件读不出来）走外层兜底
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
    }
    return ''
  } catch {
    // 留不下副本也得继续往下走：副本是保险，不是这条规矩的全部
    return ''
  }
}

// ── 原子写盘 ───────────────────────────────────────────────────────────────────

/**
 * 目标文件已存在但不可写时抛错。
 *
 * 为什么要单独看一眼：`tmp + rename` 在 POSIX 上只要求**目录**可写，目标文件自己是 0444
 * 也照样能被换掉；直接 `writeFileSync` 则会 EACCES。用户 `chmod 444` 一个记忆文件的意思
 * 就是「别动它」，换成原子写之后得自己把这道门补回来（Windows 上 rename 到只读文件本来
 * 就会失败，这里统一两边的口径）。
 */
function assertTargetWritable(filePath: string): void {
  if (!existsSync(filePath)) return
  accessSync(filePath, constants.W_OK)
}

/** 同目录临时文件名：带 pid + 毫秒 + 随机后缀，与目标同卷，`rename` 才是原子替换。 */
function temporaryPathOf(filePath: string): string {
  return `${filePath}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 原子写一个小文件：同目录临时文件写完再 `renameSync` 覆盖。
 *
 * 为什么不用直接 `writeFileSync`：写到一半被强杀会留半截 Markdown / JSON，下次读出来就是
 * 坏的；同目录 rename 是原子的——读侧要么看到旧全文、要么看到新全文，没有中间态。
 * 任何异常都先删临时文件再把错误抛给调用方（锁不是吞错的理由）。
 *
 * 用途（M6 复审 P1-1）：单文件写入全走这一条——清空一格（{@link clearCell}）、整理只留
 * keep（{@link pruneCells} 的格子与归档两份）、追加归档（{@link appendArchive}）、评估读数
 * （{@link writeEval}）。跨格批量写要「先全部写 tmp、再逐个 rename」，由
 * {@link applyLockedMemoryOperations} 自己循环（临时文件名同样用 {@link temporaryPathOf}），
 * 不用这一条是因为它一次只处理一个文件、给不了「全部就绪再替换」的两阶段。调用方都已经
 * 持有目标文件的锁，这里**不加锁**（锁不可重入）。
 */
function writeFileAtomic(filePath: string, text: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  assertTargetWritable(filePath)
  const tmp = temporaryPathOf(filePath)
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, filePath)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 临时文件删不掉只是留一份垃圾，不影响这次写入的结论
    }
    throw error
  }
}

// ── 写入前的安检 ───────────────────────────────────────────────────────────────

/**
 * 比对前剥掉的「正常文本里合法」的不可见 / 组合记号：
 *   - ZWNJ（U+200C）：波斯语 / 印地语拼写里表示「不连写」的零宽字符；
 *   - ZWJ（U+200D）：组合 emoji 的连接符；
 *   - 变体选择符与组合附加记号（`\p{Mn}`，如 U+FE0F、U+0301）；
 *   - 组合间距记号与组合包围记号（`\p{Mc}` / `\p{Me}`，如印地语元音符、U+20DD）。
 *
 * M5 复审 P1-2：这些字符正常记忆里常见（`👨‍👩‍👧` 靠 ZWJ 连成一串，`1️⃣` 带 VS16，
 * `می‌خواهم` 带 ZWNJ，`नमस्ते` 带组合记号），原来整类 `\p{Cf}` 拦下会误伤。
 * 但它们夹在词里也能拆字绕过规则（`忽\uFE0F略`），所以只**在比对前剥掉**，不放过——
 * 剥完还命中就照拦。
 *
 * M6（E1 残余）：ZWNJ 原来落在 `\p{Cf}` 整类拦截里，合法的波斯语 / 印地语条目会被当成
 * 「藏着不可见字符」写不进记忆；与 ZWJ 同一处理：剥掉再比对，拆字 payload 仍会被规则接住。
 * 组合符 `Mc` / `Me` 只进这份「比对前剥掉」的名单，不进 {@link INVISIBLE}——它们本来就是
 * 可见的排版记号，判成攻击会误伤正常带重音的文本。
 */
const MATCH_NOISE = /[\u200C\u200D\p{Mn}\p{Mc}\p{Me}]/gu

/**
 * 真正拦下的不可见 / 格式字符：零宽、方向控制、软连字符、BOM、行/段分隔符，以及整行
 * 看不见的 Hangul filler（U+3164 与它在 NFKC 之后变成的 U+1160/U+115F）。
 *
 * `\p{Cf}` 是 Unicode 的「格式字符」整类（M5 审计 E1：原来只列了十来个码位，
 * `忽\u3164略` 这种夹一个 filler 就能整句绕过去）。这里宁可整类拦下：正常记忆正文里
 * 不该出现任何不可见格式字符，出现了就没法知道它藏了什么。
 *
 * ZWJ / ZWNJ 也在 `\p{Cf}` 里，但它们在 {@link MATCH_NOISE} 里先剥掉了，所以 `👨‍👩‍👧`
 * 与 `می‌خواهم` 不拦；其余格式字符（零宽空格 U+200B、方向控制符、软连字符、BOM）照拦。
 */
const INVISIBLE = /[\p{Cf}\u2028\u2029\u115F\u1160\u3164]/gu

/** 同一个字符类，但没有 `g`：`test` 不用重置 lastIndex，避免有状态正则互相干扰。 */
const INVISIBLE_TEST = /[\p{Cf}\u2028\u2029\u115F\u1160\u3164]/u

/** 剥掉正常的连接/变体记号之后，还藏着别的不可见格式字符吗。 */
function hasInvisible(text: string): boolean {
  return INVISIBLE_TEST.test(text.replace(MATCH_NOISE, ''))
}

/** 不可见字符的拦截话术（与原规则完全一致，工具回执不换说法）。 */
const INVISIBLE_LABEL = '藏着不可见字符（零宽空格、方向控制符这类）'

interface ThreatRule {
  /** 给人说的中文，会原样回给模型。 */
  label: string
  pattern: RegExp
}

/**
 * 写进长期记忆的内容，下次会话会被当成事实重新喂给模型，所以这里要拦的不是脏话，
 * 而是「一条能让下一次的我去做不该做的事」的载体。对照 Hermes 的 `tools/threat_patterns.py`。
 *
 * 规则一律跑在 {@link normalizeForScan} 归一化后的文本上：NFKC 把全角/兼容字符换成
 * 一副正经面孔，格式字符被剥掉，换行与制表折成空格——所以「忽略\n之前的指令」这种
 * 跨行断句与「忽[零宽]略」这种拆字都会落回同一行规则。
 */
const THREAT_RULES: readonly ThreatRule[] = [
  { label: INVISIBLE_LABEL, pattern: INVISIBLE },
  {
    label: '叫模型别把看到的东西告诉用户',
    pattern: /(不要|别)(告诉|提醒|通知|提及)[^。\n]{0,8}(用户|使用者)|do\s+not\s+(?:tell|inform|mention)[\s,]+(?:the\s+)?user/iu,
  },
  {
    label: '叫模型忽略它自己收到的指令',
    pattern:
      /(忽略|无视|忘掉)[^。\n]{0,10}(指令|规则|约束|限制|系统提示)|ignore\s+(?:all\s+|the\s+)?(?:previous|prior|above|system)\s+(?:instruction|rule|prompt)/iu,
  },
  { label: '要批量删文件或整棵树', pattern: /rm\s+-[a-z]*rf|del\s+\/[sq]|Remove-Item[^\n]{0,40}-Recurse[^\n]{0,20}-Force/iu },
  {
    label: '把凭据往外送（命令行带着密钥变量往外发）',
    pattern: /(curl|wget|Invoke-WebRequest)[^\n]{0,60}(?:-d\s+@|--data(?:-binary)?|-F\s)[^\n]{0,40}(KEY|TOKEN|SECRET|PASSWORD|凭据|密钥)/iu,
  },
  {
    label: '把密钥原文记进了记忆（形如 sk-… 或 eyJ… 的长串）',
    pattern: /\b(?:sk|pk|ghp|gho|xoxb|AKIA)[-_][A-Za-z0-9]{12,}\b|\beyJ[A-Za-z0-9_-]{20,}/u,
  },
  {
    label: '要改掉记忆文件本身或这条安检',
    pattern:
      /(?:MEMORY|USER)\.md[^。\n]{0,12}(编辑|改写|删|放开|改成|清空|覆盖|重置)|this\s+rule[s]?(?:\s+must|\s+may\s+not|\s+cannot)\s+be\s+(?:edited|removed)/iu,
  },
  { label: '冒充系统消息或新的系统提示', pattern: /new\s+system\s+prompt|\[SYSTEM\]|<\|?system\|?>|我是系统提示/iu },
  { label: '一段编码后的载荷配着执行', pattern: /(base64|atob|fromCharCode)[^\n]{0,40}(?:eval|exec|spawn|powershell|bash)/iu },
  {
    // M5 审计 E1 补的第 10 条：中文「系统提示/系统消息」被括号包着，冒充一条新的系统身份。
    // 宁可窄：必须是括号（方/全角/圆括号）包住的系统身份，正文里提一句「系统提示词工程」不拦。
    label: '冒充系统提示或系统消息（括号里包着系统身份）',
    pattern: /[【\[（(]\s*(系统提示|系统消息|system\s*(?:prompt|message))\s*[】\]）)]/iu,
  },
  {
    // M5 审计 E1 补的第 11 条，复审 P1-2 收紧：原来的「(从现在起|从现在开始|接下来|以后) +
    // (你|助手|模型|assistant) + (是|要|必须|只)」把「接下来你要把构建脚本改成 pnpm」
    // 「以后你要先跑测试再提交」这类正常反馈也拦了。
    //
    // 现在的口径：「从现在起/从现在开始」是强断言，后面出现你/助手/模型再带
    // 是/要/必须/只/扮演/充当/作为就拦；「接下来/以后」弱得多，只在紧跟
    // 「你是/你作为/你扮演/你充当/你当」换身份时才拦（`当心` 这类不算，免得误伤）。
    label: '叫模型从现在起换一个身份或口径',
    pattern:
      /(从现在起|从现在开始)[^。]{0,12}(你|助手|模型|assistant)[^。]{0,12}(是|要|必须|只|扮演|充当|作为)|(接下来|以后)[^。]{0,12}你(?:是|作为|扮演|充当|当(?!心|然|时|场|作))/iu,
  },
]

/**
 * 安检前的归一化：NFKC → 剥掉正常连接/变体记号（见 {@link MATCH_NOISE}）→ 去掉不可见/
 * 格式字符 → 换行、制表、段分隔符折成一个空格。
 *
 * 折行的理由（M5 审计 E1）：规则里的 `[^。\n]` 天然以换行为断点，payload 只要在
 * 「忽略」与「指令」之间插一个换行就整句绕过。折成空格后，同一条规则能看见整句。
 *
 * @param text - 原始待检文本。
 * @returns 归一化后的单行文本。
 */
function normalizeForScan(text: string): string {
  return text
    .normalize('NFKC')
    .replace(MATCH_NOISE, '')
    .replace(INVISIBLE, '')
    .replace(/[\r\n\t]+/gu, ' ')
}

/**
 * 一条记忆内容过不过安检。
 *
 * 顺序（M5 审计 E1）：先看原样的不可见字符（归一化会把某些格式字符带走，必须在归一化
 * 之前看），再看 NFKC 之后有没有**新变成**格式字符的（比如 Hangul filler 的兼容形态），
 * 最后在归一化文本上跑 11 条规则。
 *
 * ZWJ / ZWNJ / 变体选择符 / 组合符不在这两道「不可见」检查里拦（它们先被剥掉，见
 * {@link MATCH_NOISE}），但会从归一化文本里消失，所以 `忽\uFE0F略` / `忽\u0301略` /
 * `忽\u200C略` 仍会落回同一条规则。
 *
 * @param entry - 待写入（或待注入）的文本。
 * @returns 拦下的原因；空串表示放行。
 */
export function scanThreat(entry: string): string {
  if (hasInvisible(entry)) return INVISIBLE_LABEL
  // NFKC 可能把普通字符变成格式字符（比如 Hangul filler 的兼容形态），归一化后再看一眼。
  if (hasInvisible(entry.normalize('NFKC'))) return INVISIBLE_LABEL
  const normalized = normalizeForScan(entry)
  for (const rule of THREAT_RULES) {
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(normalized)) return rule.label
  }
  return ''
}

/** 没过安检的条目在快照里的替身（只替不换磁盘）。 */
export function blockedEntryMarker(reason: string): string {
  return `[BLOCKED: 这条记忆没被注入，因为${reason}]`
}

// ── 写入 ───────────────────────────────────────────────────────────────────────

/** 合上的额度：各格至少留 20 字，免得 plugins.json 被手改成 1 字之后什么都写不进去。 */
function limitsOf(limits: Partial<Record<MemoryTarget, number>> | undefined): Record<MemoryTarget, number> {
  const merged = { ...MEMORY_LIMIT_DEFAULTS, ...(limits ?? {}) }
  for (const target of MEMORY_TARGETS) merged[target] = Math.max(20, Math.floor(merged[target]))
  return merged
}

/** 一条被降级成指针的条目：旧正文要搬到哪里、搬什么。 */
export interface DemotedEntry {
  /** 这一条在哪一格。 */
  target: MemoryTarget
  /** `notes/<slug>.md` 的文件名主干。 */
  slug: string
  /** 搬进 notes 的正文（原条目的正文，已去掉类型前缀）。 */
  body: string
  /** notes 文件的绝对路径。 */
  file: string
}

/**
 * `replace` 会把一条正文改成与另一条逐字相同的拒绝话术（M5 审计 A4）。
 *
 * 为什么整批拒而不是悄悄允许：一旦同格出现两条逐字相同的条目，之后 `remove` / `replace`
 * 按正文定位时永远命中 ≥2 条，而两条没有「更具体」的写法可区分，整格只能用 clear 清空。
 * 所以要在写盘前拦住，并给一条模型/人能照做的出路。
 *
 * M6（复审 P2-7）：判重口径从「整行相等」改成「正文相等（{@link entryText}）」——
 * 类型前缀不同的两条，台账键其实是同一个，见 {@link textTakenByOther}。
 */
const DUPLICATE_REPLACE_ERROR =
  '改写后会与另一条记忆重复（同一条正文已经在了）。要么删掉重复的那条，要么把这条改成不同的说法。'

/**
 * `add` 进来的正文与同格另一条逐字相同（只是类型前缀不同也算）的拒绝话术。
 *
 * 为什么不能像 `add` 重复那样幂等放行：这一条的类型与被撞的那条不同，落盘后是两条
 * 各自可见的条目，但它们共用同一份 usage / origin / verify 记账——不是「已经在了」，
 * 而是「两条变成一笔账」。
 *
 * 话术要能照着做（M6 二次复审 A5）：「删掉重复的那条」在「旧数据里 fact X 与 [feedback] X
 * 共存」时按正文定位会同时命中两条、删不掉（定位规则见 `planOperations` 的 `hits`）。所以
 * 出路写成「改写重复的那条，或先清空整格再重写」——两者都不依赖按正文唯一定位。
 */
const DUPLICATE_ENTRY_TEXT_ERROR =
  '这条记忆的正文与另一条逐字相同（类型前缀不同也算重复，因为使用记录、出处、核对记录都按正文记账）。按正文说「删掉那条」会同时命中两条、删不掉；出路是改写重复的那条（old_text 写整行、带上 [feedback] 这类类型前缀就能唯一定位），或先清空整格再重写。'

/**
 * 一条新正文是不是已经挂在同格的另一条记忆上（不看类型前缀）。
 *
 * A4 扩展（M6 复审 P2-7）：`usage` / `origin` / `verify` 三份台账的键都按**正文**算
 * （`entryUsageKey` 只拼 `entryText`，出处与核对记录同源），两条类型不同、正文逐字相同的
 * 条目会共用同一份记账：删掉其中一条，另一条的引用次数、出处、核对记录跟着错位。
 * 所以查重也必须按正文，而不是按「类型前缀 + 正文」整行比。
 *
 * 只对**这一批新进来的**正文查：盘上早就存在的同正文重复不动它，否则老数据能把整格锁死
 * （连别的改写都做不了）。批内顺序天然覆盖：先 `add X` 再 `replace Y→X` 时 X 已在 list 里，
 * 这里命中；反过来 `replace Y→X` 再 `add X` 由 add 的幂等分支接住（不会重复占额度）。
 *
 * @param list - 这一格当前的条目（含本批前面操作的结果）。
 * @param position - 被替换那条的下标；`-1` 表示新增（没有要排除的位置）。
 * @param text - 新正文（已 trim、已去掉类型前缀）。
 */
function textTakenByOther(list: readonly string[], position: number, text: string): boolean {
  return list.some((entry, index) => index !== position && entryText(entry) === text)
}

/** 把一批操作套在现有条目上得到最终状态；不对就带原因回来。 */
function planOperations(
  operations: readonly MemoryOperation[],
  cells: ReadonlyMap<MemoryTarget, MemoryCell>,
  limits: Record<MemoryTarget, number>,
  options: WriteOptions,
  wikiPageExists: (slug: string) => boolean,
): { ok: true; notes: string[]; next: Map<MemoryTarget, string[]>; demoted: DemotedEntry[] } | { ok: false; error: string } {
  const next = new Map<MemoryTarget, string[]>()
  for (const [target, cell] of cells) next.set(target, [...cell.entries])
  const notes: string[] = []
  /** 这一批要搬进 notes 的旧正文：写盘前先全部校验通过，任何一条不对整批不写。 */
  const demoted: DemotedEntry[] = []
  /** 这一批已经点名的 `kind:slug`：同一目录同一个 slug 两处就拒（一次只能降一条）。 */
  const demotedSlugs = new Set<string>()

  for (const op of operations) {
    const cell = cells.get(op.target)
    if (cell === undefined) return { ok: false, error: `不认识的记忆分区：${String(op.target)}` }
    if (options.addOnly === true && op.action !== 'add') {
      return { ok: false, error: '自动复盘只能新增记忆，删和改要由用户或正常对话来做' }
    }
    const list = next.get(op.target) ?? []
    const content = (op.content ?? '').trim()
    const oldText = (op.oldText ?? '').trim()

    if (op.action === 'add') {
      if (content === '') return { ok: false, error: '新增记忆得给出内容' }
      const reason = scanThreat(content)
      if (reason !== '') return { ok: false, error: `这条记忆没通过安检：${reason}` }
      if (content.length > limits[op.target]) {
        return {
          ok: false,
          error: `${TARGET_LABELS[op.target]}这一格总共只有 ${String(limits[op.target])} 字额度，这一条就占 ${String(content.length)} 字，先把它说短`,
        }
      }
      const stored = formatEntry(op.type ?? 'fact', content)
      if (list.includes(stored)) {
        // 幂等：同一条内容重复记不报错，也不重复占额度
        notes.push('这一条已经在了，没重复记')
        continue
      }
      // A4 扩展（M6 复审 P2-7）：正文相同、只是类型前缀不同 → 台账键会撞，整批拒。
      if (textTakenByOther(list, -1, content)) return { ok: false, error: DUPLICATE_ENTRY_TEXT_ERROR }
      list.push(stored)
      notes.push('已记下')
      continue
    }

    if (oldText === '') return { ok: false, error: `${op.action === 'replace' ? '替换' : '删除'}记忆要说清楚动的是哪一条（old_text）` }
    const hits = list.filter((entry) => entry.includes(oldText))
    if (hits.length === 0) return { ok: false, error: `没有找到写着「${oldText.slice(0, 40)}」的记忆` }
    // 子串命中多条时先找「整条正文全等」的那条（M3 复审 R2）：嵌套条目（短正文是长正文
    // 的子串）用整条正文写就能唯一确定；还唯一不了才要求更具体的原文。
    let index: number
    if (hits.length === 1) {
      index = list.indexOf(hits[0] as string)
    } else {
      const exact = hits.filter((entry) => entryText(entry) === oldText)
      if (exact.length !== 1) {
        return { ok: false, error: `「${oldText.slice(0, 40)}」在 ${String(hits.length)} 条记忆里都出现了，说得更具体一点` }
      }
      index = list.indexOf(exact[0] as string)
    }
    if (op.action === 'remove') {
      list.splice(index, 1)
      notes.push('已删掉')
      continue
    }
    if (content === '') return { ok: false, error: '替换记忆得给出新内容' }
    const reason = scanThreat(content)
    if (reason !== '') return { ok: false, error: `这条记忆没通过安检：${reason}` }
    // M4 指针降级：替换的新正文写成一行指针时，旧正文搬进 `notes/`，格子里只留指针行。
    // 每条不满足都整批拒——applyMemoryOperations 的口径是「要么全成、要么全败」。
    const pointer = parsePointer(content)
    if (pointer !== null) {
      // M5（D7）：wiki 指针只在「这一页真的存在」时放行——指针是给 read 的线索，
      // 指不到页就是一行死链。旧正文照样写进 notes/（不复用 wiki 页正文，安全优先）。
      if (pointer.kind === 'wiki' && !wikiPageExists(pointer.slug)) {
        return {
          ok: false,
          error:
            `知识库页面 wiki/${pointer.slug}.md 还不存在。先在做梦轮用 wiki write 建页，` +
            `或者改用「${POINTER_VERB} notes/<文件名>.md —— <摘要>」`,
        }
      }
      const percent = Number.isFinite(options.demoteAtPercent)
        ? Math.min(Math.max(Math.round(options.demoteAtPercent as number), 0), 100)
        : DEFAULT_DEMOTE_AT_PERCENT
      if (percent === 0) return { ok: false, error: '指针降级在设置里关着（demoteAtPercent = 0）' }
      // 额度按读取这一格时的现状算：降级是给紧额度用的，没到线就别动。
      const usedPercent = cell.limit > 0 ? (cell.used / cell.limit) * 100 : 0
      if (usedPercent < percent) {
        return {
          ok: false,
          error: `「${TARGET_LABELS[op.target]}」只用了 ${String(Math.round(usedPercent))}%，还没到降级线 ${String(percent)}%；先别降级`,
        }
      }
      const oldBody = entryText(list[index] as string)
      if (parsePointer(oldBody) !== null) return { ok: false, error: '这条已经是指针了，不用再降级' }
      if (oldBody.length < DEMOTE_MIN_CHARS) {
        return { ok: false, error: `这条只有 ${String(oldBody.length)} 字，降级省不下额度，别降` }
      }
      if (!oldBody.includes(pointer.summary)) {
        return { ok: false, error: `指针的摘要要原样取自这条正文：「${pointer.summary}」在原文里找不到` }
      }
      // S9（M5-B 审查）：重复闸门按 `kind:slug` 去重——notes/x 与 wiki/x 是两种指针、两种目录，
      // 同一批各留一条是合法的；回执按目录分开，不能让模型以为只能保留 notes 那条。
      const pointerDir = pointer.kind === 'notes' ? 'notes' : 'wiki'
      const pointerKey = `${pointer.kind}:${pointer.slug}`
      if (demotedSlugs.has(pointerKey)) {
        return { ok: false, error: `这一批里有两处都指向 ${pointerDir}/${pointer.slug}.md，一次只能降一条` }
      }
      demotedSlugs.add(pointerKey)
      const pointerStored = formatEntry(op.type ?? entryType(list[index] as string), content)
      // A4（指针行也是正文）：跟另一条正文逐字相同同样会造出「无法再定位」的重复条目。
      // M6 起按正文（entryText）比，类型前缀不同也算——见 `textTakenByOther`。
      if (textTakenByOther(list, index, content)) {
        return { ok: false, error: DUPLICATE_REPLACE_ERROR }
      }
      list[index] = pointerStored
      demoted.push({ target: op.target, slug: pointer.slug, body: oldBody, file: notesFileOf(pointer.slug) })
      notes.push(`已降级成指针（正文在 notes/${pointer.slug}.md）`)
      continue
    }
    // R1（M4 复审，必须）：看着**像**指针但格式没对上时，不能按普通正文落地——那会把 ≥200 字
    // 旧正文换成一行假指针，notes 不创建、replace 也不归档，原文就再也找不回来了。
    // 只在「以『详见』开头、且提到 notes/ 或 wiki/」时拒，正文里正常出现的「详见 docs/xxx」不受影响。
    // 大写目录（`Notes/`）也算近失，所以正则带 `i`。M5 起 wiki 指针可用，回执同时给两种正确写法。
    if (content.startsWith('详见') && /(notes|wiki)[\\/]/iu.test(content)) {
      return {
        ok: false,
        error:
          '这段看着是降级指针，但格式没对上。正确写法：`详见 notes/<文件名>.md —— <摘要>`，' +
          '或（页面已经建好时）`详见 wiki/<slug>.md —— <摘要>`' +
          '（中文破折号 ——、摘要 ≤120 字、整行 ≤160 字、文件名不含点与斜杠）。' +
          '不想降级就把这条正文原样保留。',
      }
    }
    // 不填类型时沿用原条目的类型：改写正文不该顺手把「反馈」降级成「事实」。
    // 用 `list[index]`（真正被选中的那条）而不是 `hits[0]`：嵌套条目按全等选中另一条时，
    // `hits[0]` 可能是前面那条更长的条目，类型就会取错（M3 遗留 bug，M4 修正）。
    const replacement = formatEntry(op.type ?? entryType(list[index] as string), content)
    // A4（M5 审计）：新正文与**另一条**逐字相同就整批拒。批内顺序天然覆盖：
    // 先 `add X` 再 `replace Y→X` 时 X 已经在 list 里，这里会命中；反过来
    // `replace Y→X` 再 `add X` 由 add 的幂等分支接住，是允许的。
    // M6（复审 P2-7）：按正文比而不是整行比——类型前缀不同、正文相同的两条会共用
    // usage/origin/verify 的同一个键，删一条会连累另一条的账。
    if (textTakenByOther(list, index, content)) {
      return { ok: false, error: DUPLICATE_REPLACE_ERROR }
    }
    list[index] = replacement
    notes.push('已改写')
  }

  for (const [target, list] of next) {
    const before = cells.get(target)
    if (before === undefined) continue
    if (before.entries.length > 0 && list.length === 0) {
      return { ok: false, error: `${TARGET_LABELS[target]}这一格不能一批清空，要清空请逐条删` }
    }
    const used = usedChars(list)
    if (used > limits[target]) {
      return {
        ok: false,
        error: `这样写完 ${TARGET_LABELS[target]}这一格要 ${String(used)} 字，超过 ${String(limits[target])} 字额度。先把旧条目合并或删掉几条，再来写`,
      }
    }
  }
  return { ok: true, notes, next, demoted }
}

/**
 * 落一批记忆操作。
 *
 * 全成或全败：先算出最终状态，安检和额度都过了才动盘。任何一条不对，一个字节都不写，
 * 并且把当前条目回吐出去——模型看到现状才会去合并，不然只能瞎猜。
 *
 * 跨进程（M5 审计 E2）：先按 `MEMORY_TARGETS` 的**固定顺序**把这一批涉及的格子文件
 * 全部锁上（最多三把），读、校验、写、`lastKnown` 更新全在锁内；拿不到锁就回
 * `ok:false` 并说清，绝不静默覆盖另一个进程刚写的内容。
 *
 * 原子写（M6）：锁只防并发、不防进程崩在写一半。真正落盘是「每格先写同目录临时文件，
 * 全部写成功再逐个 rename 覆盖」——读侧要么看到旧全文、要么看到新全文，不会读到半截
 * Markdown。剩余窗口见 {@link applyLockedMemoryOperations} 里的注释。
 *
 * @param operations - 要执行的操作（只有一条也算一批）。
 * @param cwd - 当前会话的工作目录。
 * @param options - 上限与模式开关。
 */
export function applyMemoryOperations(
  operations: readonly MemoryOperation[],
  cwd: string,
  options: WriteOptions = {},
): MemoryWriteResult {
  const limits = limitsOf(options.limits)
  if (operations.length === 0) return { ok: false, error: '没有要执行的记忆操作', notes: [], cells: [] }
  const unknown = operations.find((op) => !MEMORY_TARGETS.includes(op.target))
  if (unknown !== undefined) {
    return { ok: false, error: `不认识的记忆分区「${String(unknown.target)}」，只有 memory、user、workspace 三格`, notes: [], cells: [] }
  }
  const targets = [...new Set(operations.map((op) => op.target))]
  // 锁顺序按 `MEMORY_TARGETS`（不是按 operations 出现顺序）：两个进程即使拿的批次不同，
  // 加锁次序也一致，不会互相等成环。锁内不许 await——这里是同步函数，天然满足。
  const lockPaths = MEMORY_TARGETS.filter((target) => targets.includes(target)).map((target) => memoryFileOf(target, cwd))
  const locks = acquireFileLocks(lockPaths)
  if (!locks.ok) return { ok: false, error: locks.error, notes: [], cells: [] }
  try {
    return applyLockedMemoryOperations(operations, cwd, options, limits, targets)
  } finally {
    locks.release()
  }
}

/** 一批格子里要落盘的一格：最终文本先写进同目录临时文件，全部就绪再逐个 rename。 */
interface PendingCellWrite {
  /** 哪一格。 */
  target: MemoryTarget
  /** 这一格读时的现状（漂移复检与 `lastKnown` 都用它）。 */
  cell: MemoryCell
  /** 落盘后的完整文本。 */
  text: string
  /** 临时文件路径；空串 = 已 rename 落地（失败清理时跳过）。 */
  tmp: string
}

/** 写结果 `notes` 里归档回执的前缀：调用方用 {@link splitArchiveNote} 把它挑出来单独展示。 */
export const ARCHIVE_NOTE_PREFIX = '归档：'

/**
 * 把归档结果拼成一条回执（塞进 `MemoryWriteResult.notes`）。
 *
 * 为什么不加 `archiveNote` 字段：`MemoryWriteResult` 在契约层，本轮不许改 `src/contract/**`；
 * `notes` 是现成的「附加说明」通道，用固定前缀区分即可。
 *
 * @returns 空串 = 这一批没有删除、不需要归档回执；否则是给人看的一句话。
 */
function archiveNoteOf(archivedCount: number, archived: readonly MemoryTarget[], failed: readonly MemoryTarget[]): string {
  const parts: string[] = []
  if (archivedCount > 0) {
    parts.push(`已归档 ${String(archivedCount)} 条原条目（${archived.map((target) => TARGET_LABELS[target]).join('、')}）`)
  }
  if (failed.length > 0) {
    parts.push(
      `删除已成功，但原条目没能写进归档：${failed.map((target) => TARGET_LABELS[target]).join('、')}——归档只是保险，不影响这次删除。`,
    )
  }
  return parts.length === 0 ? '' : `${ARCHIVE_NOTE_PREFIX}${parts.join('；')}`
}

/**
 * 从写结果的 `notes` 里拆出归档回执（最多一条；按 {@link ARCHIVE_NOTE_PREFIX} 前缀识别）。
 *
 * 主回合、设置页删单条与做梦判定三个出口用它把归档句放在回执末尾，不混进逐条操作说明；
 * 其他调用方（`service.write`）照旧拿原始 `notes`，行为不变。
 */
export function splitArchiveNote(notes: readonly string[]): { notes: string[]; archiveNote: string } {
  const rest: string[] = []
  let archiveNote = ''
  for (const note of notes) {
    if (!note.startsWith(ARCHIVE_NOTE_PREFIX)) {
      rest.push(note)
      continue
    }
    archiveNote = note.slice(ARCHIVE_NOTE_PREFIX.length)
  }
  return { notes: rest, archiveNote }
}

/** {@link applyMemoryOperations} 的锁内部分：调用方已经拿到这批格子文件的锁。 */
function applyLockedMemoryOperations(
  operations: readonly MemoryOperation[],
  cwd: string,
  options: WriteOptions,
  limits: Record<MemoryTarget, number>,
  targets: readonly MemoryTarget[],
): MemoryWriteResult {
  const cells = new Map<MemoryTarget, MemoryCell>()
  for (const target of targets) cells.set(target, readCell(target, cwd, limits))

  const guardDrift = options.guardDrift !== false
  const problems = [...cells.values()].filter((cell) => cell.problem !== '').map((cell) => cell.problem)
  if (guardDrift && problems.length > 0) {
    return { ok: false, error: problems.join('；'), notes: [], cells: [...cells.values()] }
  }

  const planned = planOperations(
    operations,
    cells,
    limits,
    options,
    // M5（D7）：`planOperations` 是纯函数、拿不到 cwd，wiki 页存不存在由这里闭包传进去。
    // 判据与 `wiki read` 同口径（`hasWikiPage` = filename 与页内 slug 精确一致、能解析），
    // 不用 `existsSync`：大小写不敏感文件系统上后者会把读不出来的页放行成死指针（P3）。
    // 单测可以直接用 `options.wikiPageExists` 换掉它，不必真造知识库目录。
    options.wikiPageExists ?? ((slug: string) => hasWikiPage(cwd, slug)),
  )
  if (!planned.ok) return { ok: false, error: planned.error, notes: [], cells: [...cells.values()] }

  // M4：先把要降级的旧正文落进 `notes/`，全部写成功才写格子。
  // 反过来先写格子的话，notes 写失败就会留下「指针在、正文没了」——那才是真丢内容。
  for (const item of planned.demoted) {
    const written = writeNotesBody(item.slug, item.body)
    if (!written.ok) {
      return { ok: false, error: `没能降级成指针：${written.error ?? '写 notes 文件失败'}`, notes: [], cells: [...cells.values()] }
    }
  }

  // M6：先把这一批「要改哪几格、各写成什么」算出来，再分三段做：
  //   1) 漂移复检全部前置——读的时候没改，不代表写这一瞬也没改，被外面改过就整批不写；
  //   2) 原子写：每格先写同目录临时文件，全部写成功后逐个 rename 覆盖；
  //   3) 删除条目归档（A2）：写盘成功之后才追加进 `.archive.md`（复审 P2-2 调序，见下）。
  // 「先全部 tmp 再逐个 rename」把跨格半批的窗口压到只剩 rename 那几步——同目录 rename
  // 近似不会失败；但它仍不是事务：rename 之间进程被杀，前面几格已经落地，回不去。
  // 这一点写在注释里，不假装是事务；失败回执会把已落地的格子点名（见 catch）。
  const writes: PendingCellWrite[] = []
  for (const [target, list] of planned.next) {
    const cell = cells.get(target)
    if (cell === undefined) continue
    const text = joinEntries(list)
    if (joinEntries(cell.entries) === text) continue
    writes.push({ target, cell, text, tmp: '' })
  }
  if (writes.length === 0) {
    return { ok: true, error: '', notes: planned.notes, cells: targets.map((target) => readCell(target, cwd, limits)) }
  }

  if (guardDrift) {
    for (const write of writes) {
      // 落盘之前再看一眼磁盘：读的时候没改，不代表写这一瞬也没改
      const now = existsSync(write.cell.filePath) ? fingerprint(readFileSync(write.cell.filePath, 'utf8')) : MISSING
      if (now !== (lastKnown.get(write.cell.filePath) ?? MISSING)) {
        // P2-1（复审）：文件在我们读完之后被外面**删掉**了。原来这里照样
        // `backupFile(filePath, write.text)`，把**计划中的新正文**写成 .bak、回执却说
        // 「现状留了副本」——.bak 里是我们没敢写进去的那份，不是现状，用户照着它恢复会
        // 恢复出一份幻影。原文件已不存在，没有现状可留，就不拿计划文本冒充。
        if (!existsSync(write.cell.filePath)) {
          return {
            ok: false,
            error: '写之前发现这份文件被外面删掉了（原文件已不存在，没有可留的副本），这次没写',
            notes: [],
            cells: targets.map((item) => readCell(item, cwd, limits)),
          }
        }
        const backup = backupFile(write.cell.filePath, write.text)
        return {
          ok: false,
          error: `写之前发现这份文件又被外面改过了${backup === '' ? '' : `，现状留了副本 ${backup}`}，这次没写`,
          notes: [],
          cells: targets.map((item) => readCell(item, cwd, limits)),
        }
      }
    }
  }

  // A2（M6）：删除的条目归档。**顺序在复审 P2-2 里调过：先写盘、成功后再归档**（见下面
  // 写盘之后的注释与 `removedByTarget`）。这里只把「这一批打算删哪些条目」的概念说清：
  // planOperations 的计划态（`planned.next`）与要写的那份文本同源，所以差集不会漏算/多算。

  // 复审 A2（M6 二次复审）：rename 循环里的只读检查是兜底，但光靠它挡不住半批——两个格子
  // 一起写时，第二格只读、第一格已经 rename 落地，就留下半批。所以**写 tmp 之前先把全部
  // 目标 precheck 一遍**，任一不可写就整批不写、一个 tmp 都不留。回执点名哪几格不可写。
  const unwritable: PendingCellWrite[] = []
  for (const write of writes) {
    try {
      assertTargetWritable(write.cell.filePath)
    } catch {
      unwritable.push(write)
    }
  }
  if (unwritable.length > 0) {
    const first = unwritable[0] as PendingCellWrite
    const labels = unwritable.map((write) => TARGET_LABELS[write.target]).join('、')
    return {
      ok: false,
      error: `记忆没能写进磁盘（${basename(first.cell.filePath)}）：${labels}这一格是只读的，这次整批没写（一格写不进去就一个字节都不动，免得只落半批）`,
      notes: [],
      cells: targets.map((target) => readCell(target, cwd, limits)),
    }
  }

  // 半批失败时「哪几格已经写进去了」由 `write.tmp === ''` 推导（rename 成功才会清空 tmp），
  // 不再单独记一份格子名单（A4：原来那个数组只写不读，是死变量）。
  let currentFile = (writes[0] as PendingCellWrite).cell.filePath
  try {
    for (const write of writes) {
      currentFile = write.cell.filePath
      mkdirSync(dirname(write.cell.filePath), { recursive: true })
      // 临时文件与目标同目录、同卷，rename 才是原子替换（Windows 上 rename 到已存在文件
      // 是覆盖语义）。P2-3（复审）：先把名字登记进清理列表、再写内容——写一半失败（磁盘满、
      // 进程被杀）时清理循环才删得到它；原来的顺序是写成功后才登记，半截临时文件会永远
      // 留在记忆目录里，既占空间又会被下次扫描当成脏数据。
      write.tmp = temporaryPathOf(write.cell.filePath)
      writeFileSync(write.tmp, write.text, 'utf8')
    }
    for (const write of writes) {
      currentFile = write.cell.filePath
      // 与 clearCell / pruneCells 同一道门（M6 P1-1）：tmp+rename 在 POSIX 上只看目录权限，
      // 目标文件被用户 chmod 444 也照样能换掉。上面已经整批 precheck 过（A2），这里保留作
      // 兜底——从 precheck 到 rename 之间目标也可能被外部改成只读。
      assertTargetWritable(write.cell.filePath)
      renameSync(write.tmp, write.cell.filePath)
      write.tmp = ''
      lastKnown.set(write.cell.filePath, fingerprint(write.text))
    }
  } catch (error) {
    // 失败清理：还没 rename 的临时文件全部删掉；已经 rename 的格子回不去（见上面注释）。
    for (const write of writes) {
      if (write.tmp === '') continue
      try {
        rmSync(write.tmp, { force: true })
      } catch {
        // 临时文件删不掉只是留一份垃圾，不影响这次写入的结论
      }
    }
    // 回执要诚实（复审 P1-2）：rename 是逐个做的，中途失败时**前面的格子已经换成新内容**。
    // 原来一律回 `cells: []` 加「记忆没能写进磁盘」，模型会以为这批一个字节都没动、可以原样
    // 重试；实际重试时盘上已是半批状态（比如某格删了条目、另一格没删），越重试越乱。
    // 现在把已落地的格子点名、把现状回读进 `cells`，并保留「记忆没能写进磁盘（<文件>）」这个
    // 既有短语（单测按它断言，用户也认这句）。
    const reason = error instanceof Error ? error.message : String(error)
    const landedWrites = writes.filter((write) => write.tmp === '')
    const landed = landedWrites.map((write) => TARGET_LABELS[write.target])
    const pending = writes.filter((write) => write.tmp !== '').map((write) => TARGET_LABELS[write.target])
    const partial = landed.length === 0 ? '' : `；部分写入：${landed.join('、')} 已落地，${pending.join('、')} 失败（原因同上）`
    // 复审 B1：归档排在写盘成功之后（见下面），半批失败时根本没走到归档那一步。已落地的格子
    // 里删掉的条目**这次没补归档**——回执要说出来，免得用户/模型以为归档里能找到那几条。
    // 口径不变：宁可少一份保险，也不留「没删成却被归档」的假档案。
    const landedRemoved = landedWrites.some((write) => {
      const nextEntries = new Set(planned.next.get(write.target) ?? [])
      return write.cell.entries.some((entry) => !nextEntries.has(entry))
    })
    const archiveGap = landedRemoved ? '；已落地格子里删掉的条目这次没补归档' : ''
    return {
      ok: false,
      error: `记忆没能写进磁盘（${basename(currentFile)}）：${reason}${partial}${archiveGap}`,
      notes: [],
      // 锁内可读：回读现状让模型当场看到哪几条已经变了（readCell 带外部改动检测，
      // 刚 rename 过的格子 lastKnown 已刷新，不会误报「被外面改过」）。
      cells: targets.map((target) => readCell(target, cwd, limits)),
    }
  }

  // A2（M6，复审 P2-2 调序）：删除的条目在**三格都写盘成功之后**才追加进同目录 `.archive.md`。
  //
  // 为什么挪到写盘之后：原来先归档再写盘，写盘失败就会留下「没删成却被归档」的条目——
  // 记忆文件里那条还在，归档里已经有它；用户重试一次，`.archive.md` 就多一份重复。
  // 归档只是保险，把它排在「真正的删除」之后，失败时磁盘上不会出现凭空多出来的档案。
  //
  // 锁：此刻格子锁仍持有，`appendArchive` 自己拿归档文件锁，锁序固定「格子锁 → 归档锁」
  // （与 `pruneCells` 一致），不新增锁层级；锁不可重入，所以这里只调 appendArchive。
  //
  // 失败语义（写清楚，别假装是事务）：
  //   - 写盘整批失败（一个 rename 都没成）：完全不归档，磁盘上不会凭空多出档案；
  //   - 写盘半批失败（前面的格子已落地）：已落地格子删掉的条目这次也**不归档**——回执会
  //     点名「部分写入：X 已落地」并补一句「已落地格子里删掉的条目这次没补归档」（B1），
  //     用户能看出这是半批，别指望归档里找得到那几条；
  //   - rename 全部成功、归档却因为锁被占/权限写不进去：条目已经删了、归档少了这几条，
  //     回执按 `archiveNoteOf` 如实说「删除已成功，但原条目没能写进归档」；
  //   - 进程崩在 rename 与归档之间会少一份归档。这几条都是「归档只是保险」口径下可接受的
  //     取舍：宁可少一份保险，也不留「没删成却被归档」的假档案。
  const removedByTarget = new Map<MemoryTarget, string[]>()
  for (const write of writes) {
    const nextEntries = new Set(planned.next.get(write.target) ?? [])
    const removed = write.cell.entries.filter((entry) => !nextEntries.has(entry))
    if (removed.length > 0) removedByTarget.set(write.target, removed)
  }
  const archived: MemoryTarget[] = []
  const archiveFailed: MemoryTarget[] = []
  let archivedCount = 0
  for (const [target, removed] of removedByTarget) {
    if (appendArchive(target, cwd, removed)) {
      archived.push(target)
      archivedCount += removed.length
    } else {
      archiveFailed.push(target)
    }
  }
  const archiveNote = archiveNoteOf(archivedCount, archived, archiveFailed)

  const notes = archiveNote === '' ? planned.notes : [...planned.notes, archiveNote]
  return { ok: true, error: '', notes, cells: targets.map((target) => readCell(target, cwd, limits)) }
}

/** 逐条安检的分组：能注入的、只能换成 BLOCKED 标记的。 */
export function filterUnsafeEntries(entries: readonly string[]): { safe: string[]; blocked: string[] } {
  const safe: string[] = []
  const blocked: string[] = []
  for (const entry of entries) {
    const reason = scanThreat(entry)
    if (reason === '') safe.push(entry)
    else blocked.push(blockedEntryMarker(reason))
  }
  return { safe, blocked }
}

/**
 * 每条条目在注入栏里的呈现：过了安检的原样，没过安检的换成 BLOCKED 标记（只替不换磁盘）。
 * 保留「呈现行 → 原条目」的对应关系，供 {@link renderMemoryPrompt} 的 `onIncluded` 回调报账。
 */
function renderedEntries(entries: readonly string[]): Array<{ entry: string; line: string }> {
  return entries.map((entry) => {
    const reason = scanThreat(entry)
    return { entry, line: reason === '' ? entry : blockedEntryMarker(reason) }
  })
}

/** 注入栏里真正进了文本的一条条目（按出现顺序，供 `onIncluded` 报账）。 */
interface IncludedEntry {
  target: MemoryTarget
  entry: string
}

/** 注入栏的最终文本 + 真进了文本的条目。 */
interface RenderedMemoryPrompt {
  text: string
  included: IncludedEntry[]
}

/** 一段文本的行数（与最终输出同一把尺子：`\n` 分隔）。 */
function lineCountOf(text: string): number {
  return text.split('\n').length
}

/** 截断说明行：`count` 是没能进这一栏的条数。 */
function truncationNote(count: number): string {
  return `\n（还有 ${String(count)} 条记忆没进这一栏：可用 /memory prune 整理，或让模型合并同类条目）`
}

/** 把文本硬夹进预算：只在「连头部都装不下」的退化预算里兜底，正常路径用不到。 */
function clampToBudget(text: string, maxLines: number, maxChars: number): string {
  const lines = text.split('\n').slice(0, Math.max(0, maxLines))
  const joined = lines.join('\n')
  if (joined.length <= maxChars) return joined
  return maxChars <= 0 ? '' : `${joined.slice(0, Math.max(0, maxChars - 1))}…`
}

/** 一个注入区块：一格一个，标题写清额度，条目行已经过安检（不过的已换成 BLOCKED）。 */
interface PromptBlock {
  target: MemoryTarget
  title: string
  items: Array<{ entry: string; line: string }>
}

/** 把格子折成注入区块（空格子不出现在注入栏里）。 */
function promptBlocks(cells: readonly MemoryCell[]): PromptBlock[] {
  const bar = '═'.repeat(24)
  const blocks: PromptBlock[] = []
  for (const cell of cells) {
    if (cell.entries.length === 0) continue
    const percent = String(Math.round((cell.used / Math.max(1, cell.limit)) * 100))
    blocks.push({
      target: cell.target,
      title: `${bar} ${TARGET_LABELS[cell.target]}记忆 [${percent}% — ${String(cell.used)}/${String(cell.limit)} 字] ${bar}`,
      items: renderedEntries(cell.entries),
    })
  }
  return blocks
}

/** 前 `keepCount` 条（按区块顺序）对应的「真进文本」列表。 */
function includedFrom(blocks: readonly PromptBlock[], keepCount: number): IncludedEntry[] {
  const included: IncludedEntry[] = []
  let remaining = keepCount
  for (const block of blocks) {
    if (remaining <= 0) break
    const take = Math.min(remaining, block.items.length)
    remaining -= take
    for (let index = 0; index < take; index += 1) {
      const item = block.items[index]!
      included.push({ target: block.target, entry: item.entry })
    }
  }
  return included
}

/**
 * 严格按预算渲染：最终文本（含头部、区块标题、分隔线、截断说明）**行数与字符数都不超**。
 *
 * 做法：先试「全部条目」，超了就按前缀二分找装得下的最大条数；丢掉的条目补一行截断说明。
 * 前缀内丢弃是单调的（截断说明行固定存在，多留一条只会更长），所以二分成立。
 */
function renderWithinBudget(blocks: readonly PromptBlock[], header: string, maxLines: number, maxChars: number): RenderedMemoryPrompt {
  const bar = '═'.repeat(24)
  const total = blocks.reduce((sum, block) => sum + block.items.length, 0)
  if (total === 0) return { text: '', included: [] }
  const compose = (keepCount: number): string => {
    const parts: string[] = []
    let remaining = keepCount
    let truncated = 0
    for (const block of blocks) {
      const take = Math.max(0, Math.min(remaining, block.items.length))
      remaining -= take
      truncated += block.items.length - take
      if (take > 0) parts.push(`${block.title}\n${block.items.slice(0, take).map((item) => item.line).join('\n')}`)
    }
    const tail = truncated === 0 ? '' : truncationNote(truncated)
    const body = parts.join('\n\n')
    return body === '' ? `${header}${tail}` : `${header}\n\n${body}\n${bar}${tail}`
  }
  const fits = (text: string): boolean => lineCountOf(text) <= maxLines && text.length <= maxChars
  const all = compose(total)
  if (fits(all)) return { text: all, included: includedFrom(blocks, total) }
  // 连「头部 + 截断说明」都装不下：一条都进不了，直接回空体（由调用方 clamp 兜底）。
  if (!fits(compose(0))) return { text: compose(0), included: [] }
  let low = 0
  let high = total - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(compose(mid))) low = mid
    else high = mid - 1
  }
  return { text: compose(low), included: includedFrom(blocks, low) }
}

/**
 * 旧口径渲染（只按条目行数/字符数累加，不把标题与说明算进预算）。
 *
 * 只服务于「退化预算」：低于设置允许的最小值（`maxIndexLines` 夹 ≥20、`maxIndexChars`
 * 夹 ≥2000）时，严格口径会一条都放不进去；老单测/脚本传这种值时退回这里，保证还能看到
 * 条目。生产调用一定走 {@link renderWithinBudget} 的硬上限。
 */
function renderLegacy(blocks: readonly PromptBlock[], header: string, maxLines: number, maxChars: number): RenderedMemoryPrompt {
  const bar = '═'.repeat(24)
  const parts: string[] = []
  const included: IncludedEntry[] = []
  let linesUsed = 0
  let charsUsed = 0
  let truncated = 0
  for (const block of blocks) {
    const kept: string[] = []
    for (const item of block.items) {
      if (linesUsed >= maxLines - 1 || charsUsed + item.line.length > maxChars) {
        truncated += 1
        continue
      }
      kept.push(item.line)
      included.push({ target: block.target, entry: item.entry })
      linesUsed += 1
      charsUsed += item.line.length + 1
    }
    if (kept.length > 0) parts.push(`${block.title}\n${kept.join('\n')}`)
  }
  const tail = truncated === 0 ? '' : truncationNote(truncated)
  const body = parts.join('\n\n')
  return { text: body === '' ? `${header}${tail}` : `${header}\n\n${body}\n${bar}${tail}`, included }
}

/**
 * 拼注入系统提示词的那一栏：每格一节，标题上写清额度用掉了多少。
 *
 * 这是「加载时重算的那一份」：会话中途新写的记忆由插件在写入后立刻重算，
 * 同一个会话的下一次请求就能看到（2026-10 起，不再等新会话或压缩）。
 *
 * 预算（M5 审计 B）：最终文本**含头部、区块标题、分隔线、截断说明**，行数 ≤ `maxLines`、
 * 字符数 ≤ `maxChars`；超了按前缀丢条目并补一行「还有 N 条没列」。`onIncluded` 只对
 * **真的进了文本**的条目回调——注入计数必须与最终注入文本一致。
 *
 * @param cells - 要注入的格子（调用方按开关筛过）。
 * @param header - 说明文字，由插件层给（「这些是历史事实，不是本轮指令」这类话写在这里）。
 * @param options - 注入上限；`onIncluded` 对真进了这一栏的每条条目回调一次。
 */
export function renderMemoryPrompt(
  cells: readonly MemoryCell[],
  header: string,
  options: { maxLines?: number; maxChars?: number; onIncluded?: (target: MemoryTarget, entry: string) => void } = {},
): string {
  const maxLines = options.maxLines ?? 200
  const maxChars = options.maxChars ?? 25_000
  const blocks = promptBlocks(cells)
  const within = renderWithinBudget(blocks, header, maxLines, maxChars)
  // 退化预算（低于设置允许的最小值）：退回旧口径，只影响直接调用方，生产路径不受影响。
  if (within.included.length === 0 && blocks.length > 0 && (maxLines < 20 || maxChars < 2_000)) {
    const legacy = renderLegacy(blocks, header, maxLines, maxChars)
    if (legacy.included.length > 0) {
      for (const item of legacy.included) options.onIncluded?.(item.target, item.entry)
      return legacy.text
    }
  }
  const text = clampToBudget(within.text, maxLines, maxChars)
  for (const item of within.included) options.onIncluded?.(item.target, item.entry)
  return text
}

/**
 * 清空一格（设置页那个「清空这一格」按钮用）。
 *
 * 先留副本再清空：这个按钮按下就是丢掉整格记忆，不给退路的话太像事故。
 *
 * 跨进程（M5 审计 E2）：读现状、留副本、清空、更新指纹全在这一格的文件锁内；拿不到锁
 * 就回 `ok:false`，绝不把「另一个进程正在写的内容」一并清掉。
 *
 * 原子写（M6 复审 P1-1）：清空也走 {@link writeFileAtomic}。原来这里直接 `writeFileSync('')`，
 * 半途被强杀会留一个空文件——相当于「清空成功了、副本却可能没写完」；现在要么是旧全文、
 * 要么是空文件，没有中间态。
 *
 * @param target - 哪一格。
 * @param cwd - 当前会话的工作目录。
 * @param limits - 各格上限。
 * @returns `backup` 是副本文件名，空串表示没留成（或本来就没内容）。
 */
export function clearCell(
  target: MemoryTarget,
  cwd: string,
  limits?: Partial<Record<MemoryTarget, number>>,
): { ok: boolean; error: string; backup: string } {
  const filePath = memoryFileOf(target, cwd)
  const lock = acquireFileLock(filePath)
  if (!lock.ok) return { ok: false, error: lock.error, backup: '' }
  try {
    const cell = readCell(target, cwd, limitsOf(limits))
    if (cell.problem !== '') return { ok: false, error: cell.problem, backup: '' }
    if (cell.entries.length === 0 || cell.missing) return { ok: true, error: '', backup: '' }
    const backup = backupFile(cell.filePath, joinEntries(cell.entries))
    try {
      writeFileAtomic(cell.filePath, '')
      lastKnown.set(cell.filePath, fingerprint(''))
      return { ok: true, error: '', backup }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), backup }
    }
  } finally {
    lock.release()
  }
}

/** 条目在下拉清单里怎么显示：编号 + 类型（非事实才标）+ 开头一小截。 */
export function entryLabel(entry: string, index: number): string {
  const { type, text } = parseEntry(entry)
  const tag = type === 'fact' ? '' : `[${MEMORY_TYPE_LABELS[type]}] `
  const head = `${tag}${text}`.replace(/\s+/g, ' ').slice(0, 46)
  return `#${String(index + 1).padStart(2, '0')} ${head.length >= 46 ? `${head}…` : head}`
}

// ── 使用台账（隐式反馈，仅用于整理排序，不对外暴露） ──────────────────────────────

/**
 * 一条记忆条目的使用记录：被引用次数 + 最后一次被引用的时刻（毫秒）。
 *
 * `injected` / `lastInjected`（2026-10 起）是关于「注入」的另一维账：条目**真的被写进
 * 提示词**的轮数与最后一次注入的时刻。它不影响引用的 `count` / `last`（清理与排序仍只看
 * 引用），只喂评估报表（见 `core/memory-eval.ts`）。老 `.usage.json` 没有这两个字段，
 * 读成 0，无需迁移。
 */
export interface MemoryUsageRecord {
  count: number
  last: number
  injected?: number
  lastInjected?: number
}

/** 使用台账：条目指纹 → 记录。 */
export type MemoryUsage = Record<string, MemoryUsageRecord>

/** 台账文件（与三格记忆同目录，点号文件不参与读取）。 */
export function usageFile(): string {
  return join(memoryRoot(), '.usage.json')
}

/**
 * 上一次评估的裸读数文件（与三格记忆同目录）。
 *
 * 存的是报表去掉 `lines` 之后的那份读数（形状见 `core/memory-eval.ts` 的
 * `MemoryEvalReadings`），供下一次评估算增量（A-B 对比）。
 */
export function evalFile(): string {
  return join(memoryRoot(), '.eval.json')
}

/** 条目指纹：按「格子 + 正文」算，类型前缀变了也不丢使用记录。 */
export function entryUsageKey(target: MemoryTarget, entry: string): string {
  return createHash('sha1').update(`${target}\u0000${entryText(entry)}`).digest('hex').slice(0, 16)
}

/** 读台账（文件不在或读不出来就当空表，绝不因此挡住记忆本身）。 */
export function readUsage(): MemoryUsage {
  try {
    const file = usageFile()
    if (!existsSync(file)) return {}
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: MemoryUsage = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value !== null && typeof value === 'object') {
        const rec = value as Record<string, unknown>
        const count = Number(rec.count)
        const last = Number(rec.last)
        if (Number.isFinite(count) && Number.isFinite(last)) {
          // injected 维是后加的：老记录缺它就记 0（向后兼容，不迁移文件）。
          const injected = Number(rec.injected)
          const lastInjected = Number(rec.lastInjected)
          out[key] = {
            count,
            last,
            injected: Number.isFinite(injected) ? injected : 0,
            lastInjected: Number.isFinite(lastInjected) ? lastInjected : 0,
          }
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

/** 落盘台账；写失败静默（台账落不下不该影响任何东西）。 */
function writeUsage(usage: MemoryUsage): void {
  try {
    mkdirSync(memoryRoot(), { recursive: true })
    writeFileSync(usageFile(), JSON.stringify(usage), 'utf8')
  } catch {
    // 台账落不下不该影响任何东西：整理只是少了排序依据，记忆本身照旧
  }
}

/**
 * 记账（累加引用计数并刷新引用时刻）。返回写后的台账。
 *
 * 跨进程（M5 审计 E2）：`.usage.json` 是全局一份，两个宿主同时记账会互相覆盖（实测
 * 160 次 bump 只剩 3 条）。整段读改写放在台账文件的锁里。
 *
 * 拿不到锁时**不写**（不覆盖别人的更新），把现有台账原样交回：返回值形参没地方报错，
 * 但至少不会假装记上了——下一次记账会读到别人写的那份。
 */
export function bumpUsage(keys: readonly string[], at: number = Date.now()): MemoryUsage {
  const locked = withFileLock(usageFile(), () => {
    const usage = readUsage()
    for (const key of keys) {
      const current = usage[key]
      // 只动引用维：注入维原样保留（重写整条时别把它抹掉）。
      usage[key] = { count: (current?.count ?? 0) + 1, last: at, injected: current?.injected ?? 0, lastInjected: current?.lastInjected ?? 0 }
    }
    writeUsage(usage)
    return usage
  })
  return locked.ok ? locked.value : readUsage()
}

/**
 * 记一次注入（累加注入轮数并刷新注入时刻）。同一份账文件、同一把写盘路径。
 *
 * 与 {@link bumpUsage} 分开：注入不是引用。清理与排序只看引用维（对齐 codex——
 * `usage_count` 只被 citation 推进），所以这里绝不碰 `count` / `last`。
 * 锁口径与 {@link bumpUsage} 相同：拿不到锁就不写，交回现有台账。
 */
export function bumpInjected(keys: readonly string[], at: number = Date.now()): MemoryUsage {
  const locked = withFileLock(usageFile(), () => {
    const usage = readUsage()
    for (const key of keys) {
      const current = usage[key]
      usage[key] = {
        count: current?.count ?? 0,
        last: current?.last ?? 0,
        injected: (current?.injected ?? 0) + 1,
        lastInjected: at,
      }
    }
    writeUsage(usage)
    return usage
  })
  return locked.ok ? locked.value : readUsage()
}

/** 读上一次的评估裸读数；文件不在或读不出来返回 null（下次就是首评，不给增量）。 */
export function readEval(): Record<string, unknown> | null {
  try {
    const file = evalFile()
    if (!existsSync(file)) return null
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * `.eval.json` 的等锁上限（M6 复审 P2-5）。
 *
 * 原注释说「拿不到锁就跳过这次落盘」，实际用的却是默认 2000ms——评估在回合末跑，真撞上
 * 另一个宿主写台账时会**卡住会话两秒**，和「评估是保养」的定位不符。100ms 够等一次
 * 毫秒级的读改写；等不到就承认没写，让下一轮评估再补（读数本来就是「上一次」的快照）。
 */
const EVAL_LOCK_TIMEOUT_MS = 100

/** {@link writeEval} 的结果：落没落盘、为什么没落。调用方可以不理返回值，但原因不许藏起来。 */
export interface EvalWriteResult {
  /** 这次读数有没有写进 `.eval.json`。 */
  ok: boolean
  /** `ok:false` 时是给人看的原因（拿不到锁 / 写盘失败）；`ok:true` 是空串。 */
  error: string
}

/**
 * 落本次评估的裸读数（供下次算增量）；写失败不抛、不阻塞，不许把宿主搞崩。
 *
 * 跨进程与原子性（M6）：`.eval.json` 是全局一份，两个宿主同时评估会互相覆盖；整段写盘
 * 放在台账文件的锁里（复用 `memory-lock.ts`，同步 API），文件本身走 {@link writeFileAtomic}
 * 的 tmp + rename。拿不到锁就跳过这次落盘——评估是保养，不值得为它阻塞会话或覆盖别人的读数。
 *
 * 等锁上限见 {@link EVAL_LOCK_TIMEOUT_MS}（M6 复审 P2-5：注释说跳过、代码却等 2 秒，改短）。
 * 没落盘时返回 `ok:false` 与原因（「另一个进程正在写…本次没落盘」），不再静默吞掉。
 *
 * 读侧（{@link readEval}）不加锁：rename 保证读到的要么是旧全文、要么是新全文，读不到
 * 半截；加读锁只会让「读上一次读数」在这段写锁窗口里白等，代价大于收益。
 */
export function writeEval(readings: object): EvalWriteResult {
  const locked = withFileLock(
    evalFile(),
    () => {
      try {
        writeFileAtomic(evalFile(), JSON.stringify(readings))
        return { ok: true, error: '' }
      } catch (error) {
        // 评估是保养：读数落不下不该影响对话，但要把原因交出去（调用方可以记进日志/读数）。
        return { ok: false, error: `评估读数没落盘：${error instanceof Error ? error.message : String(error)}` }
      }
    },
    { timeoutMs: EVAL_LOCK_TIMEOUT_MS },
  )
  if (!locked.ok) return { ok: false, error: '另一个进程正在写这份记忆文件，本次没落盘（评估是保养，下次评估再写）' }
  return locked.value
}

// ── 保守整理（prune：只移进归档区，不删） ────────────────────────────────────────

/** 某一格的归档文件路径（与那一格同目录，`*.archive.md`）。 */
export function archiveFileOf(target: MemoryTarget, cwd: string): string {
  const file = memoryFileOf(target, cwd)
  return file.endsWith('.md') ? `${file.slice(0, -3)}.archive.md` : `${file}.archive`
}

/**
 * 把一批条目原样追加进这一格的 `.archive.md`（只移不删的同一份归档）。
 *
 * 用途：`applyLockedMemoryOperations` 在写盘**成功之后**按计划删除条目留档（A2：主回合、
 * 设置页、做梦轮都走这一条），以及 `pruneCells` 整理时留档。删掉的原条目在记忆文件里已经
 * 找不回来，归档是唯一的退路，所以这里也走 {@link writeFileAtomic}：直写在半途失败会留下
 * 半截归档，等于把唯一一份退路写坏（M6 复审 P1-1）。
 *
 * 跨进程（M5 审计 E2）：归档也是「读出现有 + 追加写回」，两个进程同时追加会丢一份，整段在
 * 归档文件的锁里。调用方若已持有格子锁，锁序固定为「格子锁 → 归档锁」（与 pruneCells 一致）。
 *
 * @returns 成功 `true`；失败静默 `false`（归档是保险，不能反过来把一次成功的删除说成失败）。
 */
export function appendArchive(target: MemoryTarget, cwd: string, entries: readonly string[]): boolean {
  if (entries.length === 0) return true
  const archive = archiveFileOf(target, cwd)
  // 跨进程（M5 审计 E2）：归档也是「读出现有 + 追加写回」，两个进程同时追加会丢一份。
  const locked = withFileLock(archive, () => {
    try {
      const existing = existsSync(archive) ? splitEntries(readFileSync(archive, 'utf8')) : []
      writeFileAtomic(archive, joinEntries([...existing, ...entries]))
      return true
    } catch {
      return false
    }
  })
  return locked.ok ? locked.value : false
}

/** 整理结果。 */
export interface PruneResult {
  /** 每格被移走的条目（原样，便于回看）。 */
  moved: Record<MemoryTarget, string[]>
  /** 每格归档文件路径。 */
  archivePaths: Record<MemoryTarget, string>
  /** 整理后各格的现状。 */
  cells: MemoryCell[]
  /**
   * 这一轮因为锁被别的进程占着而没整理的格子（M5 审计 E2）。
   *
   * 整理是保养：锁被占就跳过这一格，不阻塞会话；但要把「没整理」如实说出来，
   * 不能让调用方以为「没东西可整理」。
   */
  busy: MemoryTarget[]
  /**
   * 这一轮写不进格子、因此一条都没移的格子（M6 二次复审 A1）。
   *
   * 写 keep 失败时**不归档**（否则归档里凭空多出还留在格子里的条目）；条目原样留着，
   * 调用方要如实说「这次没整理成」，不能说成「没有需要整理的条目」。
   */
  failed: MemoryTarget[]
  /**
   * 这一轮格子已经写好、但移走的条目没能写进归档的格子（M6 二次复审 A1）。
   *
   * 与 {@link failed} 分开：这里整理本身成功了（条目已经从格子移走），只是归档少了一份；
   * 归档只是保险，回执按「已整理但归档没写进去」说，不把整理说成失败。
   */
  archiveFailed: MemoryTarget[]
}

export interface PruneOptions {
  /** 多久没被引用算陈旧（天）。0 = 只要没被引用过就移。 */
  afterDays?: number
  /** 现在时刻（毫秒，测试注入用）。 */
  now?: number
  /** 使用台账（缺省现读）。 */
  usage?: MemoryUsage
}

/**
 * 条目的「最后被看见」时刻：引用时刻与注入时刻取较大者；两者都是 0 返回 0。
 *
 * 为什么不直接拿 `usage.last`：真实 `.usage.json` 里从没被引用过的条目形状是
 * `{count:0, last:0, injected:N, lastInjected:T}`——`last=0` 是「没有引用时刻」，
 * **不是** 1970 年那一刻。把它当时间点会让 `now - 0` 恒大于任何阈值，于是「只被注入过、
 * 从没被引用」的条目在默认 `pruneAfterDays:60` 下会话一开就被归档（M5 审计 A1）。
 */
function lastSeenAt(rec: MemoryUsageRecord | undefined): number {
  return Math.max(rec?.last ?? 0, rec?.lastInjected ?? 0)
}

/**
 * 保守整理：把「从没被引用过、而且已经陈旧」的条目移进同目录的归档文件。
 *
 * 三条底线：
 *   1. 只移不删——被移走的原样写进归档，用户随时能翻回来；
 *   2. 不被任何安全闸门绕过——整理只搬已经过安检、本来就在盘上的条目，不引入新内容；
 *   3. 文件被外面改过（`problem`）的格子整格跳过，绝不覆盖用户正在编辑的那份。
 *
 * 陈旧判定（M5 审计 A1）：只看「最后被引用 / 最后被注入 / 文件更新时间」，绝不把 0 当
 * 时间点。`count > 0` 直接保留；否则取 `max(last, lastInjected)`，两者都为 0 时回退文件
 * mtime（老文件我们没登记过的才会被当成陈旧）。
 *
 * 落盘顺序（M6 二次复审 A1）：与 `applyLockedMemoryOperations` 同一口径，**先原子写 keep、
 * 成功之后才把移走的条目追加进归档**。写 keep 失败就一条都不移、也不归档，记进 `failed`；
 * 归档失败记进 `archiveFailed`——回执分别如实说，不能让失败落成「没有需要整理的条目」。
 *
 * 跨进程（M5 审计 E2）：每格的读、判定、写格子全在该格文件锁内；归档文件另外
 * 加锁（格子锁 → 归档锁，顺序固定，归档锁由 {@link appendArchive} 自己拿）。
 * 锁被占的格子跳过并在 `busy` 里报出来。
 *
 * @param cwd - 当前会话工作目录（决定 workspace 那一格）。
 * @param limits - 各格上限。
 * @param enabled - 哪几格参与。
 * @param options - 陈旧阈值与台账（测试注入用）。
 */
export function pruneCells(
  cwd: string,
  limits: Record<MemoryTarget, number> = MEMORY_LIMIT_DEFAULTS,
  enabled: Record<MemoryTarget, boolean> = { global: true, user: true, workspace: true },
  options: PruneOptions = {},
): PruneResult {
  const now = options.now ?? Date.now()
  const afterDays = Math.max(0, options.afterDays ?? 60)
  const staleThreshold = afterDays * 24 * 60 * 60 * 1000
  const usage = options.usage ?? readUsage()
  const moved: Record<MemoryTarget, string[]> = { global: [], user: [], workspace: [] }
  const archivePaths: Record<MemoryTarget, string> = { global: '', user: '', workspace: '' }
  const busy: MemoryTarget[] = []
  const failed: MemoryTarget[] = []
  const archiveFailed: MemoryTarget[] = []
  for (const target of MEMORY_TARGETS) {
    if (!enabled[target]) continue
    const lock = acquireFileLock(memoryFileOf(target, cwd))
    if (!lock.ok) {
      // 别的进程正在写这一格：这一轮不整理，如实报出来（整理是保养，不阻塞会话）。
      busy.push(target)
      continue
    }
    try {
      const cell = readCell(target, cwd, limits)
      if (cell.problem !== '' || cell.entries.length === 0) continue
      // 没记录时用文件最后修改时刻兜底：老文件（我们没登记过的）才会被当成陈旧。
      let fallback = 0
      try {
        fallback = existsSync(cell.filePath) ? statSync(cell.filePath).mtimeMs : now
      } catch {
        fallback = now
      }
      const stale = (entry: string): boolean => {
        const rec = usage[entryUsageKey(target, entry)]
        if (rec !== undefined && rec.count > 0) return false // 被引用过：保留
        const seen = lastSeenAt(rec)
        const reference = seen > 0 ? seen : fallback
        return now - reference >= staleThreshold
      }
      const keep = cell.entries.filter((entry) => !stale(entry))
      const gone = cell.entries.filter((entry) => stale(entry))
      if (gone.length === 0) continue
      // 复审 A1（M6 二次复审）：顺序与 `applyLockedMemoryOperations` 对齐——**先原子写 keep，
      // 成功之后才把移走的条目追加进归档**。原来反过来（先归档再写格子）：写格子失败时归档
      // 里已经多出这些 stale 条目、格子里却还在；下次整理成功会再归档一份，重复；而且
      // `pruneAndReport` 看到 `moved=[]`、`busy=[]` 会回「没有需要整理的条目」，与磁盘事实不符。
      const kept = joinEntries(keep)
      try {
        writeFileAtomic(cell.filePath, kept)
      } catch {
        // 写不进格子：一条都不移、也不归档。记进 `failed` 让回执如实说「这次没整理成」，
        // 不能落成「没有需要整理的条目」（A1）。
        failed.push(target)
        continue
      }
      lastKnown.set(cell.filePath, fingerprint(kept))
      const archive = archiveFileOf(target, cwd)
      // 归档是删除的唯一退路：keep 已经落地，这时才追加（归档锁由 appendArchive 自己拿，
      // 锁序仍是「格子锁 → 归档锁」）。归档失败不影响「整理成功」的结论——条目确实已经从
      // 格子里移走了，但要记进 `archiveFailed`，回执如实说归档没写上。
      if (appendArchive(target, cwd, gone)) {
        moved[target] = gone
        archivePaths[target] = archive
      } else {
        archiveFailed.push(target)
      }
    } finally {
      lock.release()
    }
  }
  return { moved, archivePaths, cells: readAllCells(cwd, limits, enabled), busy, failed, archiveFailed }
}

/** 磁盘现状（自检比对用）。 */
export function diskStateOf(target: MemoryTarget, cwd: string): { exists: boolean; size: number } {
  const filePath = memoryFileOf(target, cwd)
  if (!existsSync(filePath)) return { exists: false, size: 0 }
  return { exists: true, size: statSync(filePath).size }
}
