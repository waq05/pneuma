/**
 * 旧版 ACL 残留清理（`sandbox/win/acl-cleanup.ts`）的纯逻辑测试。
 *
 * 只验证「哪些 ACE/标签该摘、哪些必须留」的字节级判断，不碰真实 ACL。
 * 真实写盘与恢复由 `scripts/sandbox-win-acl-cleanup.mjs` 在临时目录上做集成验证。
 *
 * @module dsc/packages/sandbox/win/acl-cleanup.spec
 */
import { describe, expect, test } from 'vitest'
import {
  ACCESS_ALLOWED_ACE_TYPE,
  ACCESS_DENIED_ACE_TYPE,
  ACL_FIRST_ACE_OFFSET,
  ACL_REVISION,
  CONTAINER_INHERIT_ACE,
  FILE_DELETE_CHILD,
  GRANT_MASK,
  INHERITED_ACE,
  OBJECT_INHERIT_ACE,
  SYSTEM_MANDATORY_LABEL_ACE_TYPE,
  SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
  WinWorldSid,
} from './abi.js'
import { planAclCleanup, LOW_INTEGRITY_LABEL_SID } from './acl-cleanup.js'
import type { PathAclSnapshot } from './acl.js'

const EVERYONE = 'S-1-1-0'
const CAP_SID = 'S-1-4-524495637-837102015'
const CAP_SID_TEMP = 'S-1-4-123-456-1'

function encodeSid(sid: string): Buffer {
  const parts = sid.split('-')
  const revision = Number(parts[1] ?? 1)
  const authority = BigInt(parts[2] ?? 5)
  const subAuthorities = parts.slice(3).map((part) => Number(part))
  const buffer = Buffer.alloc(8 + subAuthorities.length * 4)
  buffer[0] = revision
  buffer[1] = subAuthorities.length
  let value = authority
  for (let index = 7; index >= 2; index -= 1) {
    buffer[index] = Number(value & 0xffn)
    value >>= 8n
  }
  subAuthorities.forEach((sub, index) => buffer.writeUInt32LE(sub >>> 0, 8 + index * 4))
  return buffer
}

function makeAce(type: number, flags: number, mask: number, sid: Buffer | string): Buffer {
  const sidBytes = typeof sid === 'string' ? encodeSid(sid) : sid
  const ace = Buffer.alloc(8 + sidBytes.length)
  ace[0] = type
  ace[1] = flags
  ace.writeUInt16LE(ace.length, 2)
  ace.writeUInt32LE(mask >>> 0, 4)
  sidBytes.copy(ace, 8)
  return ace
}

function makeAcl(aces: readonly Buffer[]): Buffer {
  const size = ACL_FIRST_ACE_OFFSET + aces.reduce((sum, ace) => sum + ace.length, 0)
  const acl = Buffer.alloc(size)
  acl[0] = ACL_REVISION
  acl.writeUInt16LE(size, 2)
  acl.writeUInt16LE(aces.length, 4)
  let offset = ACL_FIRST_ACE_OFFSET
  for (const ace of aces) {
    ace.copy(acl, offset)
    offset += ace.length
  }
  return acl
}

const everyone = encodeSid(EVERYONE)

describe('planAclCleanup：只摘旧版沙箱产物，其它 ACE 原样保留', () => {
  test('摘掉显式与继承的能力 ACE、配套 Deny Everyone；Low 标签显式/继承都摘；其它 ACE 保留', () => {
    const capability = makeAce(ACCESS_ALLOWED_ACE_TYPE, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE, GRANT_MASK, CAP_SID)
    const capabilityTemp = makeAce(ACCESS_ALLOWED_ACE_TYPE, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE, GRANT_MASK, CAP_SID_TEMP)
    const ownDeny = makeAce(ACCESS_DENIED_ACE_TYPE, CONTAINER_INHERIT_ACE, FILE_DELETE_CHILD, EVERYONE)
    const inheritedCapability = makeAce(
      ACCESS_ALLOWED_ACE_TYPE,
      INHERITED_ACE | OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE,
      GRANT_MASK,
      CAP_SID,
    )
    const inheritedDeny = makeAce(
      ACCESS_DENIED_ACE_TYPE,
      INHERITED_ACE | CONTAINER_INHERIT_ACE,
      FILE_DELETE_CHILD,
      EVERYONE,
    )
    const other = makeAce(ACCESS_ALLOWED_ACE_TYPE, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE, 0x1f01ff, 'S-1-5-32-544')
    const lowLabel = makeAce(SYSTEM_MANDATORY_LABEL_ACE_TYPE, 0x3, SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, LOW_INTEGRITY_LABEL_SID)
    const inheritedLow = makeAce(
      SYSTEM_MANDATORY_LABEL_ACE_TYPE,
      INHERITED_ACE | OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE,
      SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
      LOW_INTEGRITY_LABEL_SID,
    )
    const mediumLabel = makeAce(SYSTEM_MANDATORY_LABEL_ACE_TYPE, 0x3, 0, 'S-1-16-8192')
    const audit = makeAce(0x02, 0x40, 0x1, 'S-1-1-0')

    const snapshot: PathAclSnapshot = {
      dacl: makeAcl([other, capability, ownDeny, capabilityTemp, inheritedCapability, inheritedDeny]),
      sacl: makeAcl([lowLabel, inheritedLow, mediumLabel, audit]),
    }
    const plan = planAclCleanup(snapshot, everyone)

    expect(plan.capabilityAces).toBe(3)
    expect(plan.denyAces).toBe(2)
    expect(plan.lowLabels).toBe(2)
    expect(plan.changedDacl).toBe(true)
    expect(plan.changedSacl).toBe(true)
    expect(plan.keptDacl.map((ace) => Buffer.from(ace.bytes))).toEqual([other])
    expect(plan.keptSacl.map((ace) => Buffer.from(ace.bytes))).toEqual([mediumLabel, audit])
  })

  test('只有旧标签、没有旧 ACE 时也识别（SACL 清理），反之亦然', () => {
    const low = makeAce(SYSTEM_MANDATORY_LABEL_ACE_TYPE, 0x3, SYSTEM_MANDATORY_LABEL_NO_WRITE_UP, LOW_INTEGRITY_LABEL_SID)
    const cap = makeAce(ACCESS_ALLOWED_ACE_TYPE, 0x3, GRANT_MASK, CAP_SID)
    const labelOnly = planAclCleanup({ dacl: makeAcl([]), sacl: makeAcl([low]) }, everyone)
    expect(labelOnly).toMatchObject({
      capabilityAces: 0,
      denyAces: 0,
      lowLabels: 1,
      changedDacl: false,
      changedSacl: true,
      keptSacl: [],
    })
    const aceOnly = planAclCleanup({ dacl: makeAcl([cap]), sacl: null }, everyone)
    expect(aceOnly).toMatchObject({
      capabilityAces: 1,
      denyAces: 0,
      lowLabels: 0,
      changedDacl: true,
      changedSacl: false,
    })
  })

  test('幂等：计划好的 ACL 再算一次为零改动', () => {
    const other = makeAce(ACCESS_ALLOWED_ACE_TYPE, 0x3, 0x1f01ff, 'S-1-5-32-544')
    const snapshot: PathAclSnapshot = { dacl: makeAcl([other]), sacl: null }
    const plan = planAclCleanup(snapshot, everyone)
    expect(plan).toMatchObject({
      capabilityAces: 0,
      denyAces: 0,
      lowLabels: 0,
      changedDacl: false,
      changedSacl: false,
    })
    expect(plan.keptDacl).toHaveLength(1)
  })

  test('不误伤：非 S-1-4 的 ACE、非 Low 标签、非 CI 的 Deny、非 Everyone 的 Deny 都保留', () => {
    const otherCapability = makeAce(ACCESS_ALLOWED_ACE_TYPE, 0x3, GRANT_MASK, 'S-1-5-21-1-2-3-1000')
    const denyWithOi = makeAce(ACCESS_DENIED_ACE_TYPE, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE, FILE_DELETE_CHILD, EVERYONE)
    const denyOtherMask = makeAce(ACCESS_DENIED_ACE_TYPE, CONTAINER_INHERIT_ACE, 0x1, EVERYONE)
    const denyOtherSid = makeAce(ACCESS_DENIED_ACE_TYPE, CONTAINER_INHERIT_ACE, FILE_DELETE_CHILD, 'S-1-5-32-544')
    const highLabel = makeAce(SYSTEM_MANDATORY_LABEL_ACE_TYPE, 0x3, 0, 'S-1-16-12288')
    const snapshot: PathAclSnapshot = {
      dacl: makeAcl([otherCapability, denyWithOi, denyOtherMask, denyOtherSid]),
      sacl: makeAcl([highLabel]),
    }
    const plan = planAclCleanup(snapshot, everyone)
    expect(plan.changedDacl).toBe(false)
    expect(plan.changedSacl).toBe(false)
    expect(plan.keptDacl).toHaveLength(4)
    expect(plan.keptSacl).toHaveLength(1)
  })

  test('NULL DACL / NULL SACL 都能处理', () => {
    expect(planAclCleanup({ dacl: null, sacl: null }, everyone)).toMatchObject({
      capabilityAces: 0,
      denyAces: 0,
      lowLabels: 0,
      changedDacl: false,
      changedSacl: false,
    })
  })

  test('Everyone SID 字节布局与 Win32 一致（revision 1 / count 1 / authority 1 / sub 0）', () => {
    expect(WinWorldSid).toBe(1)
    expect([...everyone]).toEqual([1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0])
  })
})
