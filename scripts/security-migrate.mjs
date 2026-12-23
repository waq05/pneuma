#!/usr/bin/env node
/**
 * 旧安全配置迁移工具（P7）：把 `$DSC_HOME/policy.rules`（JSON）迁成
 * codex 兼容的 `$DSC_HOME/rules/default.rules`。
 *
 * 用法：
 *   pnpm run build
 *   node scripts/security-migrate.mjs [--home <DSC_HOME>] [--dry-run]
 *
 * 说明：旧文件保留不删；目标已有规则时追加（不覆盖）。规则迁移前经 `.rules`
 * 解析器校验，坏条目进 problems 并以非 0 退出码提示。
 *
 * @module dsc/scripts/security-migrate
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const lib = join(here, '..', 'lib')

function argValue(args, name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：node scripts/security-migrate.mjs [--home <DSC_HOME>] [--dry-run]')
    return
  }
  const home = argValue(args, '--home') ?? process.env.DSC_HOME ?? join(homedir(), '.dsc')
  const dryRun = args.includes('--dry-run')
  const source = join(home, 'policy.rules')
  if (!existsSync(source)) {
    console.log(`没有旧规则文件：${source}（无需迁移）`)
    return
  }
  const rulesStore = await import(pathToFileURL(join(lib, 'core/security/rules-store.js')).href)
  const migrated = rulesStore.migrateLegacyJsonRules(readFileSync(source, 'utf8'), 'policy.rules')
  if (migrated.rules.length === 0) {
    console.error(`没有可迁移的规则；问题：${migrated.problems.join('；') || '（无）'}`)
    process.exitCode = 1
    return
  }
  const dir = join(home, 'rules')
  const target = join(dir, 'default.rules')
  if (dryRun) {
    console.log(`[dry-run] 将迁移 ${migrated.rules.length} 条规则到 ${target}`)
    console.log(migrated.text)
    if (migrated.problems.length > 0) console.log(`问题：${migrated.problems.join('；')}`)
    return
  }
  mkdirSync(dir, { recursive: true })
  const existing = existsSync(target) ? readFileSync(target, 'utf8') : ''
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
  const separator = prefix.trim() === '' ? '' : '\n'
  writeFileSync(target, `${prefix}${separator}${migrated.text}`, 'utf8')
  console.log(`已迁移 ${migrated.rules.length} 条规则：${source} → ${target}`)
  if (migrated.problems.length > 0) {
    console.error(`问题：${migrated.problems.join('；')}`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
