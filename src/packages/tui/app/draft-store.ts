/**
 * 会话草稿持久化（P1 D13）：按会话身份存 `$DSC_HOME/tui-drafts.json`。
 *
 * 只在 Composer 收到 `draftKey`（App 传当前会话 id）时启用；切会话自动取回草稿，
 * 提交成功清掉。读写吞异常（草稿不是关键路径，坏档按无草稿处理）。
 *
 * @module dsc-tui/app/draft-store
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const MAX_DRAFTS = 50
/** 单条草稿长度上限（UTF-16 字符）：防止误粘贴超大内容把草稿档撑爆。 */
export const MAX_DRAFT_LENGTH = 200_000
/** 整个草稿文件体积上限（字节）：超出时丢掉最旧的草稿。 */
export const MAX_DRAFT_FILE_BYTES = 2 * 1024 * 1024

/** 截断草稿到上限（避免切在代理对中间）。 */
function clampDraft(text: string): string {
  if (text.length <= MAX_DRAFT_LENGTH) return text
  let end = MAX_DRAFT_LENGTH
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

function filePath(): string {
  const home = process.env.DSC_HOME ?? join(homedir(), '.dsc')
  return join(home, 'tui-drafts.json')
}

function readAll(): Record<string, string> {
  try {
    const file = filePath()
    if (!existsSync(file)) return {}
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return {}
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value !== '') out[key] = clampDraft(value)
    }
    return out
  } catch {
    return {}
  }
}

function writeAll(drafts: Record<string, string>): void {
  try {
    let entries = Object.entries(drafts).slice(-MAX_DRAFTS)
    const file = filePath()
    let serialized = `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`
    while (entries.length > 1 && Buffer.byteLength(serialized, 'utf8') > MAX_DRAFT_FILE_BYTES) {
      entries = entries.slice(1)
      serialized = `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`
    }
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, serialized, 'utf8')
  } catch {
    // 草稿写不进不影响输入
  }
}

/** 读某会话的草稿（无则空串）。 */
export function readDraft(key: string | undefined): string {
  if (key === undefined || key === '') return ''
  return readAll()[key] ?? ''
}

/** 写/清某会话的草稿（空串 = 删除该键）。 */
export function saveDraft(key: string | undefined, text: string): void {
  if (key === undefined || key === '') return
  const drafts = readAll()
  const safeText = typeof text === 'string' ? clampDraft(text) : ''
  if (safeText === '') {
    if (drafts[key] === undefined) return
    delete drafts[key]
  } else {
    if (drafts[key] === safeText) return
    delete drafts[key]
    drafts[key] = safeText
  }
  writeAll(drafts)
}

/** 清掉某会话草稿。 */
export function clearDraft(key: string | undefined): void {
  saveDraft(key, '')
}
