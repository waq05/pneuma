/**
 * 路径护栏：哪些路径不许读、哪些路径不许写、哪些路径的写永远要人点一次。
 *
 * 分三档（照 Hermes `agent/file_safety.py` 与 `tools/file_tools_write_guards.py`）：
 *   读禁   —— 读到就等于丢凭据（.env 家族、私钥、ssh 目录、dsc 自己的凭据文件）；
 *   写硬拒 —— 写下去就把系统或 dsc 自己搞坏（Windows 设备命名空间、系统配置 hive、docker.sock）；
 *   写必问 —— 「给 agent 用的说明书」：AGENTS.md / CLAUDE.md / .cursorrules / dsc 的 config.yaml，
 *             任何权限模式都要弹一次卡，没有人在就是拒（Silence is not consent）。
 *
 * 另外记一份「本次会话读过哪些文件、读的时候文件的修改时间」，
 * 用来拦住「没读过就整写覆盖」——写坏别人正在改的文件是这类工具最常见的事故。
 *
 * @module dsc/core/path-policy
 */
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** dsc 自己的配置目录（config.yaml / credentials.yaml 住这里）。 */
export const DSC_HOME = process.env.DSC_HOME ?? join(homedir(), '.dsc')

/** dsc 自有存储下的绝对路径（config、会话、用量、插件……隔离测试与迁移的单一坐标）。 */
export function dscPath(...parts: string[]): string {
  return join(DSC_HOME, ...parts)
}

/** 主目录下的路径（凭据文件、设置文件的绝对坐标）。 */
function joinHomeAbsolute(...parts: string[]): string {
  return join(homedir(), ...parts)
}

/** 命中即拒读的文件名（不看扩展名，`_` 前缀的本地覆盖也算）。 */
const READ_DENIED_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  'credentials.yaml',
  'credentials.yml',
  // 界面服务的 Cookie 签名密钥：读到它就能伪造界面凭据。读它的主体多半本来就有宿主权限，
  // 但让模型的文件工具顺手读走、进而抄进对话与日志，是另一回事。
  'ui-secret',
  'auth.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'authorized_keys',
  'known_hosts',
  'google_credentials.json',
])

/** 命中即拒读的扩展名（私钥/证书/密钥环/浏览器 profile 数据库）。 */
const READ_DENIED_EXTENSIONS = [
  '.pem', '.key', '.pfx', '.p12', '.ppk', '.kdbx', '.enc', '.p8', '.mobileprovision',
]

/** 命中即拒读的目录片段（路径里出现这一截就整条拒）。 */
const READ_DENIED_DIR_SEGMENTS = ['.ssh', '.aws', '.gnupg', '.docker', 'credentials', 'vault']

/**
 * dsc 自己的控制文件（只拦 `DSC_HOME` 下的那一份，别处的同名文件不归这层管）。
 *
 * 为什么读也要拦（2026-11-09 审查）：`plugins.json` 的条目树里存着 MCP 服务器的
 * command / args / env（`GITHUB_TOKEN` 这类就明文写在 env 里），`hooks.json` 与
 * `hooks-trusted.json` 是钩子配置与脚本批准名单。让模型的文件工具顺手读走、再抄进
 * 对话与日志，等于把可执行配置连同密钥一起交出去；改它们走设置页。
 */
const DSC_CONTROL_BASENAMES = new Set([
  'plugins.json',
  'hooks.json',
  'hooks-trusted.json',
  'lifecycle-hooks.json',
  'security.json',
  'managed-security.json',
])

/** `.env.xxx` 这一族（.env.production、.env.staging…）也拒读，只放行 .env.example。 */
export function isEnvFamily(name: string): boolean {
  const base = name.toLowerCase()
  return base.startsWith('.env') && !base.includes('example') && !base.includes('sample') && !base.includes('template')
}

/** Windows 设备命名空间前缀：`\?\`、`\.\`、`\\?\`、`\\.\`。它们绕过常规路径校验，还会引出 SMB 认证泄露。 */
const NT_NAMESPACE = /^(\\\\[?.]\\|\\[?.]\\)/

/** 写硬拒：这些路径写下去就是不可逆的系统级破坏。 */
const WRITE_DENIED_PATTERNS: ReadonlyArray<{ re: RegExp; why: string }> = [
  { re: NT_NAMESPACE, why: 'Windows 设备命名空间路径会绕过所有路径校验' },
  { re: /^[a-z]:\\windows\\system32\\(config|drivers|winevt|catroot)\\/i, why: 'Windows 系统配置目录' },
  { re: /^[a-z]:\\(boot|bootmgr|efi\\)|boot\.bcd$/i, why: '启动分区文件，写坏就开不了机' },
  { re: /(^|\/)etc\/(passwd|shadow|sudoers|hosts$)/i, why: '系统账号与解析配置' },
  { re: /docker\.sock$/, why: 'Docker 控制套接字（写它等于拿到宿主 root）' },
  { re: /(^|\/)boot\/grub\//i, why: '引导加载器配置' },
]

/** 「说明书」类文件：改动它们永远要人确认一次，因为模型改自己的规则是最省事的作弊路径。 */
const PROTECTED_INSTRUCTION_BASENAMES = new Set([
  'agents.md',
  'claude.md',
  'cursorrules',
  '.cursorrules',
  'soul.md',
  'geminiprocessor',
  'config.yaml',
  'config.yml',
  'settings.json',
  'policy.rules',
  // dsc 自己的控制文件：插件注册表（LSP/MCP/browser 的可执行配置都在里面）、
  // 钩子配置与钩子脚本的批准名单——改批准名单等于自己给自己盖章（2026-09-29 审查补）。
  'plugins.json',
  'hooks.json',
  'hooks-trusted.json',
  'lifecycle-hooks.json',
  'security.json',
  'managed-security.json',
])

/** 判定结果：null = 允许；字符串 = 拒绝原因（会原样进工具结果，模型看得见）。 */
export type PathVerdict = string | null

/** 把路径按大小写不敏感正规化（Windows 的路径比较都得走这个）。 */
function normalizeKey(path: string): string {
  return resolve(path).replace(/[\\/]+/g, '\\').toLowerCase()
}

/**
 * 跟踪「谁读过什么」：外层 key = 会话 id，内层 key = 正规化路径，value = 读到了哪个修改时间。
 * 0.6.48 起按会话记账（常驻多 agent：后台 agent 的读数不能误用于别的会话，切会话也不再清账）。
 */
const readLedger = new Map<string, Map<string, number>>()

/** 取某个会话的台账（没有就建一份）。 */
function ledgerOf(sessionId: string): Map<string, number> {
  let ledger = readLedger.get(sessionId)
  if (ledger === undefined) {
    ledger = new Map()
    readLedger.set(sessionId, ledger)
  }
  return ledger
}

/** 文件是否跟着真实路径走（symlink 会改变越界判定的结果，所以判之前先跟一遍）。 */
function realPath(path: string): string {
  try {
    return realpathSync.native ? realpathSync.native(path) : realpathSync(path)
  } catch {
    // 文件还不存在（新建文件）：拿父目录的真实路径再拼回来。
    try {
      const parent = resolve(path, '..')
      const real = realpathSync.native ? realpathSync.native(parent) : realpathSync(parent)
      const name = basename(path)
      return real + sep + name
    } catch {
      return resolve(path)
    }
  }
}

/** 目标是不是在工作目录内（跟着 symlink 判，堵住「建个软链指到工作区外」这条路）。 */
export function isInsideCwd(cwd: string, target: string): boolean {
  const base = realPath(cwd)
  const child = realPath(target)
  const rel = relative(base, child)
  // 只有 `..` 本身或以 `..` + 分隔符开头才是父目录；`..foo` 是根内的普通文件。
  const parent = rel === '..' || rel.startsWith(`..${sep}`)
  return rel === '' || (!parent && !isAbsolute(rel))
}

/**
 * 判路径策略时要看的所有写法：字面路径 + 跟到底的真实路径。
 *
 * 为什么必须跟一遍（2026-10-30 审查）：以前只看字面路径，把 ~/.ssh/id_rsa 软链成
 * notes.txt 之后读 notes.txt 就绕过了整张读禁清单——写侧同理（软链指到 dsc 的配置文件
 * 就能免掉「改说明书必须当面确认」）。Windows 上文件软链要管理员/开发者模式，目录 junction
 * 不需要，所以这条洞在默认环境里是真实可达的。真实路径与字面路径相同时只判一次。
 *
 * @param target - 调用方给的路径（相对路径按进程目录展开）。
 * @returns 去重后的路径清单：字面路径在前，真实路径在后。
 */
function policyPaths(target: string): string[] {
  const literal = resolve(target)
  const real = realPath(literal)
  return normalizeKey(real) === normalizeKey(literal) ? [literal] : [literal, real]
}

/**
 * 读这个路径要不要拒。
 *
 * 这是「文件内容能不能进对话」的**唯一判定**，所有读盘入口共用：`read`、`read_image`、
 * `ops_*` 的只读工具，以及遍历型搜索 `grep`（`packages/tools-default/search-tools.ts`）。
 * 新加任何逐文件读内容的工具时也接这里，别在工具里再写一份名单——名单一分为二，
 * 就会像 2026-11-09 审查里的 `grep` 那样从没人想到的那条路上漏出去。
 *
 * 判两遍（字面路径 + 跟到底的真实路径）：软链/junction 指到禁读文件时只判字面路径会漏。
 * 代价是每个文件一次 `realpathSync`；遍历几万个文件时确实多一次系统调用，但搜索本来
 * 就要逐个 `stat` + `readFile`，这点开销远小于漏读一份私钥的代价。
 */
export function readBlockReason(target: string): PathVerdict {
  for (const candidate of policyPaths(target)) {
    const verdict = readBlockReasonOne(candidate)
    if (verdict !== null) return verdict
  }
  return null
}

/** 读禁判定的单路径版本（字面与真实路径各判一次）。 */
function readBlockReasonOne(target: string): PathVerdict {
  const name = basename(target)
  const lowered = name.toLowerCase()
  if (isEnvFamily(lowered)) {
    return `禁止读取 ${name}：这是本地密钥文件。要看格式请读 ${lowered.replace(/^\.env/, '.env.example')}，或直接问用户。`
  }
  if (READ_DENIED_BASENAMES.has(lowered)) {
    return `禁止读取 ${name}：这是凭据或私钥文件，读进对话就等于把它交出去了。`
  }
  if (READ_DENIED_EXTENSIONS.some((ext) => lowered.endsWith(ext))) {
    return `禁止读取 ${name}：密钥/证书类文件不进对话。`
  }
  if (NT_NAMESPACE.test(target)) return '禁止访问 Windows 设备命名空间路径（\\\\?\\ 或 \\\\.\\）。'
  const segments = normalizeKey(target).split('\\')
  const hit = segments.find((segment) => READ_DENIED_DIR_SEGMENTS.includes(segment))
  if (hit !== undefined) return `禁止读取路径中的 ${hit} 目录（凭据存放区）。`
  if (lowered === 'config.yaml' || lowered === 'config.yml') {
    if (normalizeKey(target).startsWith(normalizeKey(DSC_HOME))) {
      return '禁止直接读取 dsc 自己的配置：端点清单从设置页看，密钥一律不返回。'
    }
  }
  if (DSC_CONTROL_BASENAMES.has(lowered)) {
    const key = normalizeKey(target)
    const home = normalizeKey(DSC_HOME)
    // 用分隔符收尾，别让 `~/.dsc2/plugins.json` 这类同前缀目录蹭到判定。
    if (key.startsWith(`${home}\\`)) {
      return `禁止直接读取 dsc 自己的控制文件 ${name}：插件与钩子配置里可能带密钥，要改请走设置页。`
    }
  }
  return null
}

/** 写这个路径要不要硬拒（硬拒 = 任何模式都不放行，包括审批）。 */
export function writeHardBlockReason(target: string): PathVerdict {
  for (const candidate of policyPaths(target)) {
    const verdict = writeHardBlockReasonOne(candidate)
    if (verdict !== null) return verdict
  }
  return null
}

/** 写硬拒的单路径版本：字面路径与真实路径各判一次，软链指到禁写区也拦得住。 */
function writeHardBlockReasonOne(target: string): PathVerdict {
  const candidate = target.replace(/[\\/]+$/, '')
  for (const { re, why } of WRITE_DENIED_PATTERNS) {
    if (re.test(candidate) || re.test(candidate.replace(/\\/g, '/'))) return `禁止写入：${why}。`
  }
  const key = normalizeKey(candidate)
  const home = normalizeKey(DSC_HOME)
  if (key === normalizeKey(joinHomeAbsolute('.dsc', 'credentials.yaml'))) {
    return '禁止写入 dsc 的凭据文件：API key 只能从设置页写入。'
  }
  // 受管安全策略是企业/管理员下发的不可放宽约束，模型任何模式都不得改写。
  if (key === `${home}\\managed-security.json`) {
    return '禁止写入 dsc 的受管安全策略文件（managed-security.json）：只能由管理员在宿主外维护。'
  }
  return null
}

/**
 * 这个写操作是不是「说明书」类改动（永远要弹一次卡，不受权限模式影响）。
 *
 * 字面路径与真实路径各判一次：软链/junction 指到 dsc 的配置文件时，只判字面路径会漏。
 */
export function isProtectedInstruction(target: string, cwd: string): PathVerdict {
  for (const candidate of policyPaths(target)) {
    const verdict = isProtectedInstructionOne(candidate, cwd)
    if (verdict !== null) return verdict
  }
  return null
}

/** 说明书写判定的单路径版本。 */
function isProtectedInstructionOne(target: string, cwd: string): PathVerdict {
  const name = basename(target).toLowerCase()
  const key = normalizeKey(target)
  const home = normalizeKey(DSC_HOME)
  const underHome = key === home || key.startsWith(`${home}\\`)
  if (underHome && key.startsWith(`${home}\\rules\\`) && key.endsWith('.rules')) {
    return '.rules 下的规则文件是 dsc 的控制文件，改动它必须用户当面确认一次。'
  }
  if (!PROTECTED_INSTRUCTION_BASENAMES.has(name)) return null
  // dsc 自己目录下的控制文件不豁免：它们就是权限体系本身，模型改它们等于自己给自己改权限
  // （2026-09-29 审查发现原来的豁免让 ~/.dsc/settings.json 与 plugins.json 免卡可写）。
  if (underHome) {
    return `${name} 是 dsc 的控制文件，改动它必须用户当面确认一次。`
  }
  // 工作区外的 settings.json 多半是别的软件的（VS Code 用户设置这类），不归这层管。
  if (name === 'settings.json' && !isInsideCwd(cwd, target)) return null
  return `${name} 是给 agent 看的说明书或 dsc 的配置，改动它必须用户当面确认一次。`
}

/**
 * 台账的键：真实路径（软链别名与它指向的文件记同一笔）。
 *
 * 不跟真实路径的话，「读 link.txt、写真实文件」这一对就查不到记录，
 * 整写覆盖检查（没读过就整写）会被一条软链绕过去。
 */
function ledgerKey(target: string): string {
  return normalizeKey(realPath(resolve(target)))
}

/** 记录一次读取（read 工具执行后调用），带上当时的修改时间。按会话记账（0.6.48）。 */
export function noteRead(target: string, sessionId: string): void {
  try {
    ledgerOf(sessionId).set(ledgerKey(target), statSync(target).mtimeMs)
  } catch {
    ledgerOf(sessionId).delete(ledgerKey(target))
  }
}

/** 记录一次写入（write/edit 成功后调用），免得刚写完的文件被自己拦成「已变」。 */
export function noteWrite(target: string, sessionId: string): void {
  noteRead(target, sessionId)
}

/**
 * 整写覆盖前的检查：没读过 / 读之后文件又变了，都不许整写。
 * 只针对已存在的文件；新建文件直接放行。
 */
export function staleOverwriteReason(target: string, sessionId: string): PathVerdict {
  let mtime: number
  try {
    mtime = statSync(target).mtimeMs
  } catch {
    return null // 文件不存在 = 新建，没有覆盖问题
  }
  const seen = ledgerOf(sessionId).get(ledgerKey(target))
  if (seen === undefined) {
    return `${basename(target)} 已存在但本次会话没读过它。先读一遍再整写，不然会把别人改过的内容整片抹掉。`
  }
  if (Math.abs(seen - mtime) > 1) {
    return `${basename(target)} 在你上次读它之后又被改动了。重新读一遍再写。`
  }
  return null
}

/**
 * edit 定点替换前的检查（T35）：只拦「模型读过、之后又被第三方改过」这一半——
 * edit 自己会现读盘上现值，没读过的文件也允许直接改（这是它与整写覆盖的语义差别）。
 */
export function staleEditReason(target: string, sessionId: string): PathVerdict {
  const seen = ledgerOf(sessionId).get(ledgerKey(target))
  if (seen === undefined) return null
  let mtime: number
  try {
    mtime = statSync(target).mtimeMs
  } catch {
    return null // 文件没了：让 edit 自己的 readFile 去报错
  }
  if (Math.abs(seen - mtime) > 1) {
    return `${basename(target)} 在你上次读它之后又被改动了。重新读一遍再改。`
  }
  return null
}

/** 清掉某个会话的读取台账（agent 收摊时调用，防长会话窗口里台账无界增长）。 */
export function clearReadLedger(sessionId: string): void {
  readLedger.delete(sessionId)
}

/** `~` 开头展开成用户目录；其余原样返回（相对路径交给后续文件操作按 cwd 解析）。
 *
 * 为什么放这里：此前 `core/spill.ts` 与 `packages/hooks/lifecycle-hooks.ts` 各写了一份逐字相同的
 * `expandHome` / `expandPath`，而「用户写的路径怎么解释」本来就是本模块的事。
 */
export function expandHome(text: string): string {
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2))
  return text
}

/** 主目录（测试与提示词用）。 */
export function userHome(): string {
  return homedir()
}
