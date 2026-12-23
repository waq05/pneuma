/**
 * 清理旧版 Windows 沙箱留在工作区上的 ACL 副作用（P0）。
 *
 * 旧版 `grantWrite` 会打「三件套」：能力 SID（S-1-4-*）Allow ACE、Everyone 的
 * FILE_DELETE_CHILD Deny ACE、以及 Low 强制标签（S-1-16-4096 + NO_WRITE_UP）。
 * 新版本不再降令牌完整性、也不再打 Low 标签，但历史目录需要一次可回滚的清理：
 *
 *   1. 摘掉显式的 Allow ACE：SID 是 S-1-4 伪造能力 SID（`S-1-4-x-y` / `S-1-4-x-y-1`）；
 *   2. 摘掉显式的 Deny ACE：EveryOne / 仅 CI / FILE_DELETE_CHILD（与授权配套的那条）；
 *   3. 摘掉显式的 Low 强制标签；SACL 里还有别的 ACE 时逐条保留，没有时传 NULL 清空标签。
 *
 * 三条纪律：
 *   - **只摘自己签名的项**：能力 Allow（S-1-4-*，OI|CI + GRANT_MASK）、配套 Deny
 *     （Everyone，CI + FILE_DELETE_CHILD）与 Low 标签；其它 ACE/标签原样保留。
 *     这三类连**残留的继承项**也一起摘——D 盘工作区实测父目录清理后，子项上仍可能挂着
 *     没有传播掉的旧继承项；但正常授权期的继承项由父目录传播负责，这里只做补漏。
 *   - **改动前先备份**：每条实际要改的路径都把改前的原始 DACL / SACL 字节（base64）
 *     交给 `onBackup`，由调用方落盘；默认脚本写 JSONL，另提供 restore 函数。
 *   - **幂等**：没有要摘的东西就不调 SetNamedSecurityInfoW，二次运行零改动。
 *
 * 文件遍历默认只走目录（旧版的授权只会落在目录根上；文件上的都是继承项，会随父目录
 * 的传播消失），`includeFiles: true` 时可连文件一起检查显式残留。
 *
 * @module dsc/core/sandbox/win/acl-cleanup
 */
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  ACCESS_ALLOWED_ACE_TYPE,
  ACCESS_DENIED_ACE_TYPE,
  CONTAINER_INHERIT_ACE,
  DACL_SECURITY_INFORMATION,
  FILE_DELETE_CHILD,
  GRANT_MASK,
  INHERITED_ACE,
  LABEL_SECURITY_INFORMATION,
  OBJECT_INHERIT_ACE,
  SE_FILE_OBJECT,
  SYSTEM_MANDATORY_LABEL_ACE_TYPE,
  WinWorldSid,
  WRITE_OWNER,
} from './abi.js'
import {
  parseAclAces,
  readPathAcl,
  rebuildAcl,
  sameSid,
  type PathAclSnapshot,
  type RawAce,
} from './acl.js'
import { addressOf, throwWin32, type BoundWin32 } from './ffi.js'
import { sidStringToBuffer, wellKnownSidBuffer } from './token.js'
import { utf16Buffer } from './utf16.js'
import { errText as errorText } from '../../../core/err-text.js'

/** 旧版授权打的 Low 标签 SID：S-1-16-4096。 */
export const LOW_INTEGRITY_LABEL_SID = 'S-1-16-4096'

/** 单条路径的清理结论。 */
export interface AclCleanupPathResult {
  path: string
  /** 摘掉的显式能力 SID Allow ACE 数量。 */
  capabilityAces: number
  /** 摘掉的显式 Everyone Deny ACE 数量。 */
  denyAces: number
  /** 摘掉的显式 Low 强制标签数量。 */
  lowLabels: number
  /** 是否真的写盘（dryRun 时永远为 false）。 */
  changed: boolean
}

/** 改动前备份的一条记录（JSONL 每行一条）。 */
export interface AclBackupRecord {
  version: 1
  path: string
  at: string
  /** 改前 DACL 原始字节的 base64；NULL DACL 为 null。 */
  dacl: string | null
  /** 改前 SACL 原始字节的 base64；无 SACL 为 null。 */
  sacl: string | null
}

/** `cleanupAcl` 的入参。 */
export interface AclCleanupOptions {
  /** 清理起点（绝对或相对路径；内部会 realpath 规范化）。 */
  path: string
  /** 是否递归子目录，默认 true。 */
  recursive?: boolean
  /** 是否连文件也检查，默认 true；只清目录时传 false（继承项会随父目录传播清除）。 */
  includeFiles?: boolean
  /** 只演练不写盘，默认 false。 */
  dryRun?: boolean
  /** 递归时跳过的目录名（大小写不敏感，如 `node_modules`、`.git`；继承项仍会由父目录传播清除）。 */
  pruneNames?: readonly string[]
  /** 每次实际改动前调用（写备份用）；抛错会中止该路径的改动。 */
  onBackup?: (record: AclBackupRecord) => void
  /** 覆盖时间戳（测试用）。 */
  now?: () => Date
}

/** `cleanupAcl` 的汇总结果。 */
export interface AclCleanupResult {
  root: string
  scanned: number
  changed: number
  planned: number
  capabilityAces: number
  denyAces: number
  lowLabels: number
  skippedLinks: number
  entries: AclCleanupPathResult[]
  errors: Array<{ path: string; why: string }>
}

/** 路径 ACL 的清理计划（纯函数：不改任何东西，测试直接喂字节）。 */
export interface AclCleanupPlan {
  keptDacl: RawAce[]
  keptSacl: RawAce[]
  capabilityAces: number
  denyAces: number
  lowLabels: number
  changedDacl: boolean
  changedSacl: boolean
}

/** SID 的标识授权（REVISION@0, COUNT@1, AUTHORITY 6 字节大端 @2）。 */
function sidAuthority(sid: Uint8Array): bigint {
  if (sid.length < 8) return -1n
  let authority = 0n
  for (let index = 2; index < 8; index += 1) authority = (authority << 8n) | BigInt(sid[index]!)
  return authority
}

/** 是不是旧版伪造能力 SID：revision 1 + authority 4（S-1-4-x-y / S-1-4-x-y-1）。 */
function isCapabilitySid(sid: Uint8Array): boolean {
  return sid.length >= 8 && sid[0] === 1 && sid[1]! >= 2 && sidAuthority(sid) === 4n
}

/** 是不是 Low 强制标签 SID：S-1-16-4096。 */
function isLowLabelSid(sid: Uint8Array): boolean {
  if (sid.length < 12 || sid[0] !== 1 || sid[1] !== 1 || sidAuthority(sid) !== 16n) return false
  const view = new DataView(sid.buffer, sid.byteOffset, sid.byteLength)
  return view.getUint32(8, true) === 4096
}

/**
 * 纯函数：给一份 DACL/SACL 快照算清理计划。
 *
 * @param snapshot - 当前对象的原始 ACL 字节（null = 无该 ACL）。
 * @param everyone - Everyone SID 字节（S-1-1-0，来自 wellKnownSidBuffer）。
 */
export function planAclCleanup(snapshot: PathAclSnapshot, everyone: Uint8Array): AclCleanupPlan {
  const daclAces = parseAclAces(snapshot.dacl ?? new Uint8Array())
  const saclAces = parseAclAces(snapshot.sacl ?? new Uint8Array())
  const keptDacl: RawAce[] = []
  let capabilityAces = 0
  let denyAces = 0
  for (const ace of daclAces) {
    const baseFlags = ace.flags & ~INHERITED_ACE
    // 能力 SID 只可能来自旧版沙箱授权；继承项在父目录清理后可能残留（D 盘实测），一并摘掉
    // 继承到文件上的 ACE 只带 INHERITED_ACE（继承位本身剥掉了）；所以这里按
    // 「去掉继承位后只剩目录授权该有的位」判定，兼容 0x3/0x0 两种形态。
    if (
      ace.type === ACCESS_ALLOWED_ACE_TYPE &&
      (baseFlags & ~(OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) === 0 &&
      ace.mask === (GRANT_MASK >>> 0) &&
      isCapabilitySid(ace.sid)
    ) {
      capabilityAces += 1
      continue
    }
    if (
      ace.type === ACCESS_DENIED_ACE_TYPE &&
      baseFlags === CONTAINER_INHERIT_ACE &&
      ace.mask === FILE_DELETE_CHILD &&
      sameSid(ace.sid, everyone)
    ) {
      denyAces += 1
      continue
    }
    keptDacl.push(ace)
  }

  const keptSacl: RawAce[] = []
  let lowLabels = 0
  for (const ace of saclAces) {
    // 标签和 ACE 不一样：继承的 Low 标签在父目录清理后可能因缺少 WRITE_OWNER
    // 没有传播下来（D 盘工作区实测），所以继承项也一并摘掉；子项上的显式 Low 同样处理。
    if (ace.type === SYSTEM_MANDATORY_LABEL_ACE_TYPE && isLowLabelSid(ace.sid)) {
      lowLabels += 1
      continue
    }
    keptSacl.push(ace)
  }

  return {
    keptDacl,
    keptSacl,
    capabilityAces,
    denyAces,
    lowLabels,
    changedDacl: capabilityAces > 0 || denyAces > 0,
    changedSacl: lowLabels > 0,
  }
}

/** 把原始 ACL 字节编成备份字段。 */
function encodeAcl(bytes: Uint8Array | null): string | null {
  return bytes === null ? null : Buffer.from(bytes).toString('base64')
}

/**
 * 构造一条显式 Allow ACE（写权限用；清理标签缺 WRITE_OWNER 时的临时补权）。
 * 只支持普通 ACCESS_ALLOWED_ACE（无对象 GUID）。
 */
function buildAllowAce(sid: Uint8Array, mask: number, flags: number): Buffer {
  const ace = Buffer.alloc(8 + sid.length)
  ace[0] = ACCESS_ALLOWED_ACE_TYPE
  ace[1] = flags
  ace.writeUInt16LE(ace.length, 2)
  ace.writeUInt32LE(mask >>> 0, 4)
  Buffer.from(sid).copy(ace, 8)
  return ace
}

/**
 * 写标签的尝试；返回 Win32 错误码（0 = 成功）。缺 WRITE_OWNER 时临时给所有者补一条
 * WRITE_OWNER ACE，写完立刻把 DACL 恢复成计划后的 keptDacl（所有原始权限项保留）。
 * 这一步只在个人工作区文件缺 WRITE_OWNER 时触发（D 盘实测），不会扩大持久权限。
 */
function applyLabelChange(
  bound: BoundWin32,
  name: Buffer,
  snapshot: PathAclSnapshot,
  plan: AclCleanupPlan,
  pSacl: number,
): number {
  let code = Number(bound.setNamedSecurityInfoW(
    name,
    SE_FILE_OBJECT,
    LABEL_SECURITY_INFORMATION,
    0,
    0,
    0,
    pSacl,
  ))
  if (code === 0 || code !== 5 || snapshot.ownerSid === undefined || snapshot.ownerSid === null) {
    return code
  }
  // 临时给所有者补 WRITE_OWNER，清完标签马上重建回计划后的 DACL
  const tempDacl = rebuildAcl(bound, [
    ...plan.keptDacl,
    { bytes: buildAllowAce(snapshot.ownerSid, WRITE_OWNER, 0) },
  ])
  const grantCode = Number(bound.setNamedSecurityInfoW(
    name,
    SE_FILE_OBJECT,
    DACL_SECURITY_INFORMATION,
    0,
    0,
    addressOf(bound, tempDacl),
    0,
  ))
  if (grantCode !== 0) return code
  code = Number(bound.setNamedSecurityInfoW(
    name,
    SE_FILE_OBJECT,
    LABEL_SECURITY_INFORMATION,
    0,
    0,
    0,
    pSacl,
  ))
  const restoredDacl = rebuildAcl(bound, plan.keptDacl)
  const restoreCode = Number(bound.setNamedSecurityInfoW(
    name,
    SE_FILE_OBJECT,
    DACL_SECURITY_INFORMATION,
    0,
    0,
    addressOf(bound, restoredDacl),
    0,
  ))
  if (restoreCode !== 0 && code === 0) return restoreCode
  return code
}

/** 清理单条路径：读 ACL → 算计划 → 备份 → 写回 DACL/SACL。 */
function cleanupOne(
  bound: BoundWin32,
  path: string,
  everyone: Uint8Array,
  options: AclCleanupOptions,
): AclCleanupPathResult {
  const snapshot = readPathAcl(bound, path)
  const plan = planAclCleanup(snapshot, everyone)
  const result: AclCleanupPathResult = {
    path,
    capabilityAces: plan.capabilityAces,
    denyAces: plan.denyAces,
    lowLabels: plan.lowLabels,
    changed: false,
  }
  if (!plan.changedDacl && !plan.changedSacl) return result
  if (options.dryRun === true) return result

  options.onBackup?.({
    version: 1,
    path,
    at: (options.now ?? (() => new Date()))().toISOString(),
    dacl: encodeAcl(snapshot.dacl),
    sacl: encodeAcl(snapshot.sacl),
  })

  // 重建引用：保留的 ACE 原样拷贝；只有确实要清空 SACL 时才传 NULL pSacl。
  // DACL 与标签分开两次 SetNamedSecurityInfoW 写（实测合并 info 位 + pSacl=0 时
  // 不会触发子项继承传播；分开写才像旧版 grantWrite 那样把清理解释给整棵子树）。
  const name = utf16Buffer(path)
  if (plan.changedDacl) {
    const newDacl = rebuildAcl(bound, plan.keptDacl)
    const daclCode = Number(bound.setNamedSecurityInfoW(
      name,
      SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION,
      0,
      0,
      addressOf(bound, newDacl),
      0,
    ))
    if (daclCode !== 0) throwWin32(bound, 'SetNamedSecurityInfoW(清理 DACL)', daclCode)
  }
  if (plan.changedSacl) {
    const newSacl = plan.keptSacl.length > 0 ? rebuildAcl(bound, plan.keptSacl) : null
    const pSacl = newSacl === null ? 0 : addressOf(bound, newSacl)
    const labelCode = applyLabelChange(bound, name, snapshot, plan, pSacl)
    if (labelCode !== 0) throwWin32(bound, 'SetNamedSecurityInfoW(清理标签)', labelCode)
  }
  result.changed = true
  return result
}

/** 判断条目是不是符号链接/联接点（不跟随，避免清到工作区外或成环）。 */
function isLinkEntry(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return true
  }
}

/**
 * 清理一个路径树上的旧版 ACL 残留。
 *
 * 根路径先清，再自顶向下递归子目录（目录级清理会通过继承传播到子项）；
 * 单条路径失败只记进 `errors`，不中断整轮——清理是维护动作，最后统一报告。
 * 根路径本身不存在 / 无法规范化时直接抛错（调用方配置错了要看见）。
 */
export function cleanupAcl(bound: BoundWin32, options: AclCleanupOptions): AclCleanupResult {
  const root = realpathSync.native(resolve(options.path))
  const everyone = wellKnownSidBuffer(bound, WinWorldSid)
  const recursive = options.recursive !== false
  const includeFiles = options.includeFiles !== false
  const prune = new Set((options.pruneNames ?? []).map((name) => name.toLowerCase()))

  const result: AclCleanupResult = {
    root,
    scanned: 0,
    changed: 0,
    planned: 0,
    capabilityAces: 0,
    denyAces: 0,
    lowLabels: 0,
    skippedLinks: 0,
    entries: [],
    errors: [],
  }

  const visit = (path: string): void => {
    result.scanned += 1
    let stat
    try {
      stat = lstatSync(path)
    } catch (error) {
      result.errors.push({ path, why: `读路径信息失败：${errorText(error)}` })
      return
    }
    if (stat.isSymbolicLink()) {
      result.skippedLinks += 1
      return
    }
    try {
      const entry = cleanupOne(bound, path, everyone, options)
      result.entries.push(entry)
      result.capabilityAces += entry.capabilityAces
      result.denyAces += entry.denyAces
      result.lowLabels += entry.lowLabels
      if (entry.capabilityAces + entry.denyAces + entry.lowLabels > 0) result.planned += 1
      if (entry.changed) result.changed += 1
    } catch (error) {
      result.errors.push({ path, why: errorText(error) })
      return
    }
    if (!stat.isDirectory() || !recursive) return
    let names: string[]
    try {
      names = readdirSync(path).sort()
    } catch (error) {
      result.errors.push({ path, why: `读目录失败：${errorText(error)}` })
      return
    }
    for (const name of names) {
      if (prune.has(name.toLowerCase())) continue
      const child = join(path, name)
      let childStat
      try {
        childStat = lstatSync(child)
      } catch (error) {
        result.errors.push({ path: child, why: `读路径信息失败：${errorText(error)}` })
        continue
      }
      if (childStat.isSymbolicLink()) {
        result.skippedLinks += 1
        continue
      }
      if (childStat.isDirectory()) {
        visit(child)
      } else if (childStat.isFile() && includeFiles) {
        visit(child)
      }
    }
  }

  visit(root)
  return result
}

/** 恢复一条备份记录（把 DACL/SACL 原始字节写回去）。 */
export function restoreAclRecord(bound: BoundWin32, record: AclBackupRecord): void {
  if (!record.path) throw new Error('恢复记录缺少 path')
  const dacl = record.dacl === null ? null : Buffer.from(record.dacl, 'base64')
  const sacl = record.sacl === null ? null : Buffer.from(record.sacl, 'base64')
  const info = DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION
  const pDacl = dacl === null ? 0 : addressOf(bound, dacl)
  const pSacl = sacl === null ? 0 : addressOf(bound, sacl)
  const code = Number(bound.setNamedSecurityInfoW(
    utf16Buffer(record.path),
    SE_FILE_OBJECT,
    info,
    0,
    0,
    pDacl,
    pSacl,
  ))
  if (code !== 0) throwWin32(bound, 'SetNamedSecurityInfoW(恢复 ACL)', code)
}

/** 恢复 JSONL 文本里的全部备份记录（按写入的逆序，先恢复子项再恢复父项）。 */
export function restoreAclBackupText(
  bound: BoundWin32,
  text: string,
): { restored: number; errors: Array<{ line: number; why: string }> } {
  const records: Array<{ line: number; record: AclBackupRecord }> = []
  const errors: Array<{ line: number; why: string }> = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!.trim()
    if (raw === '') continue
    try {
      const parsed = JSON.parse(raw) as Partial<AclBackupRecord>
      if (typeof parsed.path !== 'string' || parsed.path === '') throw new Error('缺少 path')
      if (parsed.version !== 1) throw new Error(`不认识的备份版本：${String(parsed.version)}`)
      if (parsed.dacl === undefined || parsed.sacl === undefined) throw new Error('备份记录缺少 dacl/sacl 字段')
      if (parsed.dacl !== null && typeof parsed.dacl !== 'string') throw new Error('备份记录 dacl 字段类型不合法')
      if (parsed.sacl !== null && typeof parsed.sacl !== 'string') throw new Error('备份记录 sacl 字段类型不合法')
      if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) throw new Error('备份记录缺少 at 时间戳')
      records.push({ line: index + 1, record: parsed as AclBackupRecord })
    } catch (error) {
      errors.push({ line: index + 1, why: errorText(error) })
    }
  }
  let restored = 0
  for (const { line, record } of records.reverse()) {
    try {
      restoreAclRecord(bound, record)
      restored += 1
    } catch (error) {
      errors.push({ line, why: `${record.path}: ${errorText(error)}` })
    }
  }
  return { restored, errors }
}

/** 编码一个 SID 串成字节（给测试/诊断用，与 token.ts 同源）。 */
export function sidBytes(bound: BoundWin32, sid: string): Uint8Array {
  return sidStringToBuffer(bound, sid)
}
