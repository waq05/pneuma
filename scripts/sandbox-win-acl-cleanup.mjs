#!/usr/bin/env node
/**
 * 清理旧版 Windows 沙箱留在工作区上的 ACL 副作用（P0）。
 *
 * 清什么：
 *   1. 伪造能力 SID（S-1-4-*）的 Allow ACE；
 *   2. 与授权配套的 Everyone FILE_DELETE_CHILD Deny ACE（仅显式、仅 CI）；
 *   3. Low 强制标签（S-1-16-4096）。
 * 改动前默认写 JSONL 备份，支持 `--restore <备份文件>` 逆序恢复。
 *
 * 用法：
 *   pnpm run build
 *   node scripts/sandbox-win-acl-cleanup.mjs [选项] <路径>...
 *
 * 选项：
 *   --dry-run              只报告不写盘
 *   --dirs-only            只检查目录（旧授权只在目录根上；文件继承项随父目录传播清除）
 *   --include-files        连文件一起检查（默认）
 *   --prune a,b            递归时跳过这些目录名（如 node_modules,.git,dist-new）
 *   --backup <file>        指定备份 JSONL 路径（默认 DSC_HOME/sandbox/acl-cleanup/...）
 *   --restore <file>       按备份 JSONL 逆序恢复 ACL
 *   -h, --help             显示帮助
 *
 * @module dsc/scripts/sandbox-win-acl-cleanup
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const LIB_DIR = join(ROOT, 'lib', 'packages', 'sandbox', 'win')

if (process.platform !== 'win32') {
  console.error('非 Windows 平台：没有 Windows ACL 需要清理')
  process.exit(0)
}

const argv = process.argv.slice(2)
const paths = []
let dryRun = false
let includeFiles = true
let pruneNames = []
let backupFile = null
let restoreFile = null

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  if (arg === '--dry-run') {
    dryRun = true
  } else if (arg === '--dirs-only') {
    includeFiles = false
  } else if (arg === '--include-files') {
    includeFiles = true
  } else if (arg === '--prune') {
    const value = argv[index + 1]
    if (value === undefined) fail('--prune 后面要跟逗号分隔的目录名')
    index += 1
    pruneNames = value.split(',').map((name) => name.trim()).filter((name) => name !== '')
  } else if (arg === '--backup') {
    const value = argv[index + 1]
    if (value === undefined) fail('--backup 后面要跟文件路径')
    index += 1
    backupFile = resolve(value)
  } else if (arg === '--restore') {
    const value = argv[index + 1]
    if (value === undefined) fail('--restore 后面要跟备份文件路径')
    index += 1
    restoreFile = resolve(value)
  } else if (arg === '--help' || arg === '-h') {
    printHelp()
    process.exit(0)
  } else if (arg.startsWith('--')) {
    fail(`不认识的选项：${arg}`)
  } else {
    paths.push(resolve(arg))
  }
}

if (restoreFile !== null) {
  await restore(restoreFile)
} else {
  if (paths.length === 0) {
    fail('必须显式指定要清理的路径（不会默认递归当前目录）；用法见 --help')
  }
  await cleanup(paths)
}

function fail(message) {
  console.error(`错误：${message}`)
  process.exit(2)
}

function printHelp() {
  console.log(`用法：node scripts/sandbox-win-acl-cleanup.mjs [选项] <路径>...（必须显式给路径）
  --dry-run         只报告不写盘
  --dirs-only       只检查目录
  --include-files   连文件一起检查（默认）
  --prune a,b       跳过这些目录名
  --backup <file>   指定备份 JSONL 路径
  --restore <file>  按备份逆序恢复 ACL
  -h, --help        显示本帮助`)
}

async function loadWin() {
  const needed = ['ffi.js', 'acl-cleanup.js']
  for (const file of needed) {
    if (!existsSync(join(LIB_DIR, file))) {
      console.error(`找不到构建产物 ${join(LIB_DIR, file)}：先跑 pnpm run build`)
      process.exit(1)
    }
  }
  const ffiMod = await import(pathToFileURL(join(LIB_DIR, 'ffi.js')).href)
  const cleanupMod = await import(pathToFileURL(join(LIB_DIR, 'acl-cleanup.js')).href)
  const loaded = ffiMod.tryLoadFfi()
  if (!loaded.ok) {
    console.error(`Win32 FFI 底座不可用：${loaded.why}`)
    process.exit(1)
  }
  return { bound: ffiMod.bindAll(loaded.ffi), cleanupMod }
}

async function restore(file) {
  const text = readFileSync(file, 'utf8')
  const { bound, cleanupMod } = await loadWin()
  const result = cleanupMod.restoreAclBackupText(bound, text)
  console.log(`恢复完成：${String(result.restored)} 条成功，${String(result.errors.length)} 条失败`)
  for (const error of result.errors) console.log(`  FAIL 第 ${String(error.line)} 行：${error.why}`)
  process.exit(result.errors.length > 0 ? 1 : 0)
}

async function cleanup(roots) {
  const { bound, cleanupMod } = await loadWin()
  let backupPath = backupFile
  if (backupPath === null && !dryRun) {
    const dscHome = process.env.DSC_HOME && process.env.DSC_HOME.trim() !== ''
      ? process.env.DSC_HOME.trim()
      : join(homedir(), '.dsc')
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupPath = join(dscHome, 'sandbox', 'acl-cleanup', `acl-cleanup-${stamp}.jsonl`)
  }
  if (backupPath !== null && !dryRun) mkdirSync(dirname(backupPath), { recursive: true })
  let wroteBackup = false
  let hadError = false
  let totalChanged = 0
  let totalPlanned = 0

  for (const root of roots) {
    const result = cleanupMod.cleanupAcl(bound, {
      path: root,
      includeFiles,
      dryRun,
      pruneNames,
      onBackup: (record) => {
        if (backupPath === null) return
        appendFileSync(backupPath, `${JSON.stringify(record)}\n`, 'utf8')
        wroteBackup = true
      },
    })
    console.log(`\n扫描 ${result.root}：检查 ${String(result.scanned)} 项，跳过链接 ${String(result.skippedLinks)} 项`)
    for (const entry of result.entries) {
      const total = entry.capabilityAces + entry.denyAces + entry.lowLabels
      if (total === 0) continue
      const verb = dryRun ? '将清理' : entry.changed ? '已清理' : '未清理'
      console.log(
        `  ${verb} ${entry.path}：能力 ACE ${String(entry.capabilityAces)}，Deny ACE ${String(entry.denyAces)}，Low 标签 ${String(entry.lowLabels)}`,
      )
    }
    for (const error of result.errors) {
      hadError = true
      console.log(`  FAIL ${error.path}：${error.why}`)
    }
    totalPlanned += result.planned
    totalChanged += result.changed
    if (result.errors.length === 0 && result.planned === 0) console.log('  （没有发现残留）')
  }

  console.log(
    dryRun
      ? `\n演练完成：发现 ${String(totalPlanned)} 项残留，未写盘`
      : `\n清理完成：发现 ${String(totalPlanned)} 项残留，已改 ${String(totalChanged)} 项`,
  )
  if (wroteBackup && backupPath !== null) console.log(`备份：${backupPath}`)
  if (hadError) console.log('有失败项，详情见上')
  process.exit(hadError ? 1 : 0)
}
