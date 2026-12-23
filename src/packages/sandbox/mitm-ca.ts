/**
 * MITM 根证书与叶证书生成（P6）：纯 Node `node:crypto`，不依赖 openssl/外部包。
 *
 * 只用 ECDSA P-256（prime256v1）+ SHA-256：
 *   - CA：self-signed，BasicConstraints CA=true（critical）、KeyUsage keyCertSign+cRLSign；
 *   - 叶证书：按目标主机签发（SAN 支持 DNS 与 IPv4），ExtendedKeyUsage serverAuth；
 *   - CA 落盘在 `$DSC_HOME/sandbox/ca/{ca-cert.pem,ca-key.pem}`（私钥 0600），
 *     已有文件经 X509Certificate 校验且与私钥匹配时复用，坏掉则重新生成。
 *
 * 给子进程环境的信任变量由 {@link caTrustEnv} 给出（NODE_EXTRA_CA_CERTS / SSL_CERT_FILE 等）。
 *
 * @module dsc/packages/sandbox/mitm-ca
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'

// ── 最小 DER 编码器 ──────────────────────────────────────────────────────────

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  let n = length
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content])
}

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts))
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts))
const integer = (value: number): Buffer => tlv(0x02, Buffer.from([value]))
const bool = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0x00]))
const octet = (value: Buffer): Buffer => tlv(0x04, value)
const bitString = (value: Buffer, unusedBits = 0): Buffer =>
  tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), value]))
const utf8 = (value: string): Buffer => tlv(0x0c, Buffer.from(value, 'utf8'))
const ia5 = (value: Buffer): Buffer => tlv(0x16, value)

function integerBytes(raw: Buffer): Buffer {
  let bytes = raw
  while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1)
  if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0x00]), bytes])
  return tlv(0x02, bytes)
}

/** IPv6 字面量 → 16 字节（支持 :: 压缩与嵌入式 IPv4 尾部）。非法返回 null。 */
function ipv6Bytes(host: string): Buffer | null {
  let text = host.toLowerCase().split('%')[0]!
  // 嵌入式 IPv4 尾部（::ffff:192.0.2.1）
  const lastColon = text.lastIndexOf(':')
  const tail = lastColon >= 0 ? text.slice(lastColon + 1) : ''
  if (tail.includes('.')) {
    const parts = tail.split('.').map((part) => Number(part))
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
    const hi = ((parts[0]! << 8) | parts[1]!).toString(16)
    const lo = ((parts[2]! << 8) | parts[3]!).toString(16)
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const left = halves[0] === '' ? [] : halves[0]!.split(':')
  const right = halves.length === 2 && halves[1] !== '' ? halves[1]!.split(':') : []
  if (halves.length === 1 && left.length !== 8) return null
  if (halves.length === 2 && left.length + right.length > 7) return null
  const missing = 8 - left.length - right.length
  const groups = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left
  if (groups.length !== 8) return null
  const out = Buffer.alloc(16)
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i]!
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    const value = Number.parseInt(group, 16)
    out[i * 2] = (value >> 8) & 0xff
    out[i * 2 + 1] = value & 0xff
  }
  return out
}

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map((part) => Number(part))
  const bytes: number[] = [40 * parts[0]! + parts[1]!]
  for (const part of parts.slice(2)) {
    if (part === 0) {
      bytes.push(0)
      continue
    }
    const stack: number[] = []
    let value = part
    while (value > 0) {
      stack.unshift(value & 0x7f)
      value >>= 7
    }
    for (let i = 0; i < stack.length - 1; i += 1) stack[i]! |= 0x80
    bytes.push(...stack)
  }
  return tlv(0x06, Buffer.from(bytes))
}

function timeDer(date: Date): Buffer {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  const year = date.getUTCFullYear()
  const body =
    `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  if (year >= 1950 && year <= 2049) return tlv(0x17, Buffer.from(`${pad(year % 100)}${body}`, 'ascii'))
  return tlv(0x18, Buffer.from(`${pad(year, 4)}${body}`, 'ascii'))
}

function nameDer(commonName: string): Buffer {
  return seq(set(seq(oid('2.5.4.3'), utf8(commonName))))
}

function serialDer(): Buffer {
  const raw = randomBytes(16)
  raw[0]! &= 0x7f
  if (raw.every((byte) => byte === 0)) raw[raw.length - 1] = 1
  return integerBytes(raw)
}

const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2'
const OID_BASIC_CONSTRAINTS = '2.5.29.19'
const OID_KEY_USAGE = '2.5.29.15'
const OID_EXT_KEY_USAGE = '2.5.29.37'
const OID_SUBJECT_ALT_NAME = '2.5.29.17'
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1'

function extension(extOid: string, critical: boolean, value: Buffer): Buffer {
  return seq(oid(extOid), ...(critical ? [bool(true)] : []), octet(value))
}

interface CertificateParts {
  certPem: string
  keyPem: string
  keyObject: KeyObject
  subjectDer: Buffer
}

function buildCertificate(input: {
  commonName: string
  subjectPublicKey: KeyObject
  signingKey: KeyObject
  issuerDer: Buffer
  isCa: boolean
  sanHost?: string
  notBefore: Date
  notAfter: Date
}): { certPem: string; subjectDer: Buffer; tbs: Buffer } {
  const subjectDer = nameDer(input.commonName)
  const spki = input.subjectPublicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const sigAlg = seq(oid(OID_ECDSA_SHA256))
  const extensions: Buffer[] = []
  extensions.push(
    extension(
      OID_BASIC_CONSTRAINTS,
      true,
      input.isCa ? seq(bool(true)) : seq(),
    ),
  )
  // KeyUsage: CA → keyCertSign(5)+cRLSign(6)；叶 → digitalSignature(0)
  extensions.push(
    extension(
      OID_KEY_USAGE,
      true,
      input.isCa ? bitString(Buffer.from([0x06]), 1) : bitString(Buffer.from([0x80]), 7),
    ),
  )
  if (!input.isCa) {
    extensions.push(extension(OID_EXT_KEY_USAGE, false, seq(oid(OID_SERVER_AUTH))))
    if (input.sanHost !== undefined && input.sanHost !== '') {
      const host = input.sanHost
      const ipVersion = isIP(host)
      let generalName: Buffer
      if (ipVersion === 4) {
        const octets = host.split('.').map((part) => Number(part) & 0xff)
        generalName = tlv(0x87, Buffer.from(octets))
      } else if (ipVersion === 6) {
        const bytes = ipv6Bytes(host)
        generalName = bytes === null ? tlv(0x82, Buffer.from(host, 'ascii')) : tlv(0x87, bytes)
      } else {
        // DNS：GeneralName [2] IA5String。
        generalName = tlv(0x82, Buffer.from(host, 'ascii'))
      }
      extensions.push(extension(OID_SUBJECT_ALT_NAME, false, seq(generalName)))
    }
  }

  const tbs = seq(
    tlv(0xa0, integer(2)),
    serialDer(),
    sigAlg,
    input.issuerDer,
    seq(timeDer(input.notBefore), timeDer(input.notAfter)),
    subjectDer,
    spki,
    tlv(0xa3, seq(...extensions)),
  )
  const signature = cryptoSign('sha256', tbs, input.signingKey)
  const certDer = seq(tbs, sigAlg, bitString(signature, 0))
  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')
  return { certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`, subjectDer, tbs }
}

export interface MitmLeafCertificate {
  certPem: string
  keyPem: string
}

export interface MitmCertificateAuthority {
  certPem: string
  keyPem: string
  /** 取（或按需签发）目标主机的叶证书。 */
  leafFor(host: string): MitmLeafCertificate
  /** 清掉叶证书缓存（换 CA 后调用）。 */
  clearCache(): void
}

/** 生成一份新的内存 CA（不落盘；测试/临时代理用）。 */
export function createMitmCertificateAuthority(): MitmCertificateAuthority {
  const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const now = new Date()
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000)
  const notAfter = new Date(now.getTime() + 10 * 365 * 24 * 60 * 60 * 1000)
  const subjectDer = nameDer('dsc Local Sandbox CA')
  const ca = buildCertificate({
    commonName: 'dsc Local Sandbox CA',
    subjectPublicKey: caKeys.publicKey,
    signingKey: caKeys.privateKey,
    issuerDer: subjectDer,
    isCa: true,
    notBefore,
    notAfter,
  })
  const keyPem = caKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const leaves = new Map<string, { leaf: MitmLeafCertificate; expiresAt: number }>()

  return {
    certPem: ca.certPem,
    keyPem,
    leafFor(host: string): MitmLeafCertificate {
      const normalized = host.trim().toLowerCase() || 'localhost'
      const now = new Date()
      const cached = leaves.get(normalized)
      if (cached !== undefined && cached.expiresAt > now.getTime() + 24 * 60 * 60 * 1000) return cached.leaf
      const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      const notAfter = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
      const issued = buildCertificate({
        commonName: normalized.slice(0, 64),
        subjectPublicKey: leafKeys.publicKey,
        signingKey: caKeys.privateKey,
        issuerDer: ca.subjectDer,
        isCa: false,
        sanHost: normalized,
        notBefore: new Date(now.getTime() - 24 * 60 * 60 * 1000),
        notAfter,
      })
      const leaf: MitmLeafCertificate = {
        certPem: issued.certPem,
        keyPem: leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      }
      leaves.set(normalized, { leaf, expiresAt: notAfter.getTime() })
      return leaf
    },
    clearCache(): void {
      leaves.clear()
    },
  }
}

export interface PersistentCertificateAuthority extends MitmCertificateAuthority {
  certPath: string
  keyPath: string
  created: boolean
  /** 给子进程/CLI 的 CA 信任环境变量。 */
  trustEnv: Record<string, string>
}

function readExistingCa(certPath: string, keyPath: string): { certPem: string; keyPem: string } | null {
  if (!existsSync(certPath) || !existsSync(keyPath)) return null
  try {
    const certPem = readFileSync(certPath, 'utf8')
    const keyPem = readFileSync(keyPath, 'utf8')
    const cert = new X509Certificate(certPem)
    const key = createPrivateKey(keyPem)
    const publicKey = createPublicKey(key)
    if (!cert.checkPrivateKey(key)) return null
    // 只复用本模块兼容的 ECDSA P-256 CA（叶证书签名算法固定 ECDSA-with-SHA256）。
    if (publicKey.asymmetricKeyType !== 'ec') return null
    if (publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null
    if (!cert.ca) return null
    const now = Date.now()
    const from = new Date(cert.validFrom).getTime()
    const to = new Date(cert.validTo).getTime()
    if (!Number.isFinite(from) || !Number.isFinite(to) || now < from || now > to) return null
    return { certPem, keyPem }
  } catch {
    return null
  }
}

/**
 * 落盘 CA：`dir/{ca-cert.pem,ca-key.pem}`。已有且合法则复用，否则重新生成。
 */
export function loadOrCreateMitmCertificateAuthority(options: {
  dir: string
  force?: boolean
  now?: Date
}): PersistentCertificateAuthority {
  mkdirSync(options.dir, { recursive: true, mode: 0o700 })
  const certPath = join(options.dir, 'ca-cert.pem')
  const keyPath = join(options.dir, 'ca-key.pem')
  let created = false
  let certPem: string
  let keyPem: string
  const existing = options.force === true ? null : readExistingCa(certPath, keyPath)
  if (existing !== null) {
    certPem = existing.certPem
    keyPem = existing.keyPem
  } else {
    const fresh = createMitmCertificateAuthority()
    certPem = fresh.certPem
    keyPem = fresh.keyPem
    created = true
    writeFileSync(certPath, certPem, { encoding: 'utf8', mode: 0o644 })
    writeFileSync(keyPath, keyPem, { encoding: 'utf8', mode: 0o600 })
  }
  try {
    if (process.platform !== 'win32') {
      chmodSync(keyPath, 0o600)
      chmodSync(options.dir, 0o700)
    }
  } catch {
    // chmod 失败不影响功能（Windows 无 POSIX 权限位）
  }
  const caKeyObject = createPrivateKey(keyPem)
  const cert = new X509Certificate(certPem)
  const subjectDer = certSubjectDer(cert)
  const leaves = new Map<string, { leaf: MitmLeafCertificate; expiresAt: number }>()
  const provider: PersistentCertificateAuthority = {
    certPem,
    keyPem,
    certPath,
    keyPath,
    created,
    trustEnv: caTrustEnv(certPath),
    leafFor(host: string): MitmLeafCertificate {
      const normalized = host.trim().toLowerCase() || 'localhost'
      const now = new Date()
      const cached = leaves.get(normalized)
      if (cached !== undefined && cached.expiresAt > now.getTime() + 24 * 60 * 60 * 1000) return cached.leaf
      const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      const notAfter = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
      const issued = buildCertificate({
        commonName: normalized.slice(0, 64),
        subjectPublicKey: leafKeys.publicKey,
        signingKey: caKeyObject,
        issuerDer: subjectDer,
        isCa: false,
        sanHost: normalized,
        notBefore: new Date(now.getTime() - 24 * 60 * 60 * 1000),
        notAfter,
      })
      const leaf: MitmLeafCertificate = {
        certPem: issued.certPem,
        keyPem: leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      }
      leaves.set(normalized, { leaf, expiresAt: notAfter.getTime() })
      return leaf
    },
    clearCache(): void {
      leaves.clear()
    },
  }
  return provider
}

/**
 * 从 CA PEM 重建 subject DER：X509Certificate.raw 的 TBS 里 issuer 就是 subject。
 * 这里不重新解析 ASN.1：直接用 `new X509Certificate(caCertPem).subject` 的文本
 * 不能还原 DER，所以改为读取证书原始 DER 片段。实现见下：轻量 TLV 扫描取 issuer。
 */
function certSubjectDer(cert: X509Certificate): Buffer {
  // Certificate ::= SEQUENCE { tbsCertificate, ... }；tbs 里第 5 个字段是 subject
  // （version [0] / serial / sigAlg / issuer / validity / subject）。直接扫 TLV。
  const der = cert.raw
  const readTlv = (buf: Buffer, offset: number): { tag: number; start: number; end: number; contentStart: number } => {
    const tag = buf[offset]!
    let cursor = offset + 1
    let length = buf[cursor]!
    cursor += 1
    if (length & 0x80) {
      const count = length & 0x7f
      length = 0
      for (let i = 0; i < count; i += 1) length = (length << 8) | buf[cursor + i]!
      cursor += count
    }
    return { tag, start: offset, end: cursor + length, contentStart: cursor }
  }
  const outer = readTlv(der, 0)
  const tbs = readTlv(der, outer.contentStart)
  let cursor = tbs.contentStart
  const fields: Array<ReturnType<typeof readTlv>> = []
  while (cursor < tbs.end) {
    const item = readTlv(der, cursor)
    fields.push(item)
    cursor = item.end
  }
  // fields: [version], serial, sigAlg, issuer, validity, subject
  const subject = fields[5]
  if (subject === undefined) throw new Error('CA 证书结构异常：找不到 subject')
  return der.subarray(subject.start, subject.end)
}

/** 给子进程注入的 CA 信任环境变量（Node / Python / curl / git / npm）。 */
export function caTrustEnv(certPath: string): Record<string, string> {
  return {
    NODE_EXTRA_CA_CERTS: certPath,
    SSL_CERT_FILE: certPath,
    REQUESTS_CA_BUNDLE: certPath,
    CURL_CA_BUNDLE: certPath,
    GIT_SSL_CAINFO: certPath,
    NPM_CONFIG_CAFILE: certPath,
  }
}

/** 测试/诊断用：把 PEM 转成 X509Certificate（坏 PEM 抛错）。 */
export function parseCertificate(pem: string): X509Certificate {
  return new X509Certificate(pem)
}
