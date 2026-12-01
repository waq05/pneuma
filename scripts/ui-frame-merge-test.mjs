/**
 * 帧归并（界面壳侧 `ui-core/frames.ts`）的回归探针。
 *
 * ## 2026-12-02：多会话时「点会话切换延迟巨大」
 *
 * 宿主在流式期间每 80ms 推一帧，绝大多数帧只带 meta（状态 / 用量 / 时钟）与
 * liveEntries（直播尾），**已定稿条目一条没动**。旧实现无条件重建 entries 数组，
 * `useHostSelector(readEntries)` 每帧都拿到新引用 → 整个对话流每帧重渲染一遍
 * （一屏几百条工具行）。这条探针钉住新口径：三张表（added / updated / removedIds）
 * 都空时沿用上一帧的条目数组**引用**，有改动时才换新引用。
 *
 * 跑法：node scripts/ui-frame-merge-test.mjs（`check:ui` 自动发现并跑）
 *
 * @module dsc/scripts/ui-frame-merge-test
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0
const check = (name, condition, detail = '') => {
  if (condition) console.log(`  ok  ${name}`)
  else {
    console.log(`  FAIL ${name}${detail === '' ? '' : `：${detail}`}`)
    failures += 1
  }
}

/**
 * 找 esbuild 的可执行文件（三个安装位置都认：仓库根 / desktop / ui-shell 的 .pnpm，
 * Windows 在包根、Linux 在 bin/）。
 */
function findEsbuild() {
  for (const store of [
    join(root, 'node_modules', '.pnpm'),
    join(root, 'desktop', 'node_modules', '.pnpm'),
    join(root, 'ui-shell', 'node_modules', '.pnpm'),
  ]) {
    if (!existsSync(store)) continue
    for (const entry of readdirSync(store)) {
      if (!entry.startsWith('@esbuild+')) continue
      const pkgDir = join(store, entry, 'node_modules', '@esbuild')
      if (!existsSync(pkgDir)) continue
      for (const platform of readdirSync(pkgDir)) {
        for (const name of ['esbuild.exe', 'esbuild']) {
          for (const bin of [join(pkgDir, platform, name), join(pkgDir, platform, 'bin', name)]) {
            if (existsSync(bin)) return bin
          }
        }
      }
    }
  }
  return null
}

const esbuild = findEsbuild()
if (esbuild === null) {
  console.log('  FAIL 找不到 esbuild（node_modules/.pnpm 与 desktop、ui-shell 的 .pnpm 下都没有 @esbuild/*）')
  process.exit(1)
}

// 入口用仓库里的原文件：相对 import（`../../core/records.js`）要靠它才解析得到。
const dir = mkdtempSync(join(tmpdir(), 'dsc-frame-merge-'))
const bundleOut = join(dir, 'frames.mjs')
try {
  execFileSync(
    esbuild,
    [join(root, 'src', 'packages', 'ui-core', 'frames.ts'), '--bundle', '--format=esm', '--platform=node', `--outfile=${bundleOut}`, '--log-level=silent'],
    { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] },
  )
} catch {
  console.log('  FAIL 打不出 ui-core/frames.ts 的 ESM（esbuild 失败）')
  process.exit(1)
}
const mod = await import(pathToFileURL(bundleOut).href)

/** 一帧全量：两条条目。 */
const full = (seq, entries, liveEntries = []) => ({ type: 'snapshot', seq, full: true, sessionId: 's1', entries, liveEntries })

const first = mod.applyHostFrame(null, full(1, [{ id: 1, kind: 'text', text: '甲' }, { id: 2, kind: 'text', text: '乙' }]))

// ── [1] 首帧必须全量 ────────────────────────────────────────────────────────────
let firstDeltaError = null
try {
  mod.applyHostFrame(null, { seq: 1, full: false, meta: {}, added: [], updated: [], removedIds: [], liveEntries: [] })
} catch (error) {
  firstDeltaError = error
}
check('[1] 首帧是增量：报错而不是画一份没基准的状态', firstDeltaError instanceof mod.HostFrameError)

// ── [2] 条目一条没动：沿用同一份数组引用（本轮的核心） ─────────────────────────────
const idle = mod.applyHostFrame(first, {
  seq: 2,
  full: false,
  meta: { sessionId: 's1', status: { turnState: 'working', usage: { totalTokens: 10 } } },
  added: [],
  updated: [],
  removedIds: [],
  liveEntries: [{ id: -1, kind: 'thinking', text: '正在想' }],
})
check('[2] 条目没动：entries 是同一个数组引用（对话流不必重渲染）', idle.entries === first.entries)
check('[2] seq 与 meta 照旧前进', idle.seq === 2 && idle.status?.turnState === 'working')
check('[2] liveEntries 每帧照收', Array.isArray(idle.liveEntries) && idle.liveEntries.length === 1)
check('[2] 上一帧的条目内容没被丢', idle.entries.length === 2 && idle.entries[1].text === '乙')

// ── [3] 有条目改了：换新引用，内容替换，其余保持 ─────────────────────────────────
const updated = mod.applyHostFrame(idle, {
  seq: 3,
  full: false,
  meta: { sessionId: 's1' },
  added: [],
  updated: [{ id: 2, kind: 'text', text: '乙改' }],
  removedIds: [],
  liveEntries: [],
})
check('[3] 有更新时换新数组引用', updated.entries !== idle.entries)
check('[3] 按 id 替换，条数不变', updated.entries.length === 2 && updated.entries[1].text === '乙改')

// ── [4] 新增：按 id 升序插进去 ──────────────────────────────────────────────────
const added = mod.applyHostFrame(updated, {
  seq: 4,
  full: false,
  meta: { sessionId: 's1' },
  added: [{ id: 3, kind: 'tool', text: '丙' }],
  updated: [],
  removedIds: [],
  liveEntries: [],
})
check('[4] 新增的条目进表且按 id 升序', JSON.stringify(added.entries.map((entry) => entry.id)) === '[1,2,3]')

// ── [5] 删除：removedIds 生效 ───────────────────────────────────────────────────
const removed = mod.applyHostFrame(added, { seq: 5, full: false, meta: { sessionId: 's1' }, added: [], updated: [], removedIds: [2], liveEntries: [] })
check('[5] removedIds 删掉对应条目', JSON.stringify(removed.entries.map((entry) => entry.id)) === '[1,3]')

// ── [6] 复核：只改 meta 的帧仍然复用引用 ───────────────────────────────────────
const again = mod.applyHostFrame(removed, { seq: 6, full: false, meta: { sessionId: 's1', status: { turnState: 'idle' } }, added: [], updated: [], removedIds: [], liveEntries: [] })
check('[6] 连续只改 meta 的帧都复用引用', again.entries === removed.entries)

// ── [7] 跳号与回退 ──────────────────────────────────────────────────────────────
let gapError = null
try {
  mod.applyHostFrame(again, { seq: 9, full: false, meta: { sessionId: 's1' }, added: [], updated: [], removedIds: [], liveEntries: [] })
} catch (error) {
  gapError = error
}
check('[7] 增量跳号抛 HostFrameGapError', gapError instanceof mod.HostFrameGapError)
check('[7] 回退帧（seq 不大于手上）返回原对象', mod.applyHostFrame(again, { seq: 3, full: false, meta: {}, added: [], updated: [], removedIds: [], liveEntries: [] }) === again)

// ── [8] 全量帧仍然换引用（会话切换、锚帧） ─────────────────────────────────────
const reFull = mod.applyHostFrame(again, full(7, [{ id: 1, kind: 'text', text: '甲' }]))
check('[8] 全量帧换新数组引用', reFull.entries !== again.entries && reFull.entries.length === 1)

rmSync(dir, { recursive: true, force: true })

if (failures === 0) console.log('全部通过')
process.exit(failures === 0 ? 0 : 1)
