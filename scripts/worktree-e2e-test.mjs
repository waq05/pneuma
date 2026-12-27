/**
 * 受管工作树的全链路探针：真起宿主、真仓库、真 `git worktree`，一句话也不许假。
 *
 * 为什么要有它：包级单测（`src/packages/worktree/tests/worktree.spec.ts`）只验两个判断函数；
 * 「真建出一条树、会话 cwd 指过去、`.env` 被拷进来、删得掉、有改动时删不掉」这条链路
 * 以前一行代码都没有。接错一处（例如忘了把 seeds 传给 `session.open`）不会让任何单测变红，
 * 只会让用户第一次点「独立工作树」时看到一个没有归属的会话。
 *
 * 假只假在**模型**那一端：本探针不连通模型（首条消息传空串，插件就跳过 `followup`），
 * 其余全是真货——真 git、真会话 jsonl、真宿主内核。
 *
 * 判据（逐条打印 PASS / FAIL，退出码 0 / 1）：
 *   1. 隔离：临时 HOME / USERPROFILE / DSC_HOME，用户真实的 `~/.dsc` 一个字节不碰；
 *   2. 宿主里 `worktree` 服务在，`surfaces` 有这一片；
 *   3. 建树：目录在 `<DSC_HOME>/worktrees/<4 位 hex>/<仓库名>` 下，`git worktree list` 里有它；
 *   4. 会话：cwd 在树里，`meta.worktree` 三个字段齐全且与目录一致；
 *   5. `.worktreeinclude`：被 git 忽略的 `.env` 出现在新树里，内容与源一致；
 *   6. 主检出：仍然干净、仍然没有 `.env` 被跟踪——工作树没有反向影响它；
 *   7. 列表：`list({repo})` 能看见这条树，且认出「谁在用」；
 *   8. 删除：干净且空闲的树删得掉（目录与 git 登记一起消失）；
 *   9. 拒绝：有未提交改动时不给删；`force` 才删；
 *  10. 拒绝：布局外的路径（例如主检出）不给当受管工作树删；
 *  11. 失败不留垃圾：起点无效时抛错，且数据根下没有留下新目录。
 *
 * 前置：先 `pnpm run build`（宿主跑 `lib/`）。被 `scripts/check-core.mjs` 按 `<话题>-test.mjs`
 * 自动发现。
 *
 * @module dsc/scripts/worktree-e2e-test
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

// ── 隔离：三条都设，别只设 HOME（只设 HOME 时 DSC_HOME 会从父进程继承，写进真实数据目录）──
const home = mkdtempSync(join(tmpdir(), 'dsc-worktree-e2e-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSC_HOME = join(home, '.dsc')
mkdirSync(process.env.DSC_HOME, { recursive: true })

let passed = 0
const failed = []
const check = (label, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`  PASS  ${label}`)
  } else {
    failed.push(label)
    console.log(`  FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })

/** `git worktree list --porcelain` 里的工作树根（按 realpath 归一，Windows 临时目录常是 8.3 短名）。 */
const listedWorktrees = (cwd) =>
  git(cwd, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim())

const registered = (cwd, target) =>
  listedWorktrees(cwd).some((path) => {
    try {
      return realpathSync.native(path).toLowerCase() === realpathSync.native(target).toLowerCase()
    } catch {
      return false
    }
  })

/** 等到某个条件成立：会话文件是流式写的，`createWriteStream` 的文件打开是异步的。 */
const until = async (fn, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (fn()) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// ── 一个真仓库：一个提交 + 一个被忽略的 .env + 一份 .worktreeinclude ─────────────────
const repo = join(home, 'repo')
mkdirSync(repo, { recursive: true })
git(repo, ['init', '-q'])
git(repo, ['config', 'user.email', 'probe@example.com'])
git(repo, ['config', 'user.name', 'probe'])
writeFileSync(join(repo, 'README.md'), '# probe repo\n', 'utf8')
writeFileSync(join(repo, '.gitignore'), '.env\n', 'utf8')
writeFileSync(join(repo, '.worktreeinclude'), '.env\n', 'utf8')
writeFileSync(join(repo, '.env'), 'SECRET_FROM_MAIN=1\n', 'utf8')
git(repo, ['add', '-A'])
git(repo, ['commit', '-q', '-m', 'init'])
const mainHead = git(repo, ['rev-parse', 'HEAD']).trim()

// ── 起宿主（不连模型：首条消息为空，插件直接跳过 followup）────────────────────────
process.chdir(repo)
const { createKernel } = await import('../lib/host/kernel.js')
const ctx = await createKernel({
  config: {
    providers: {
      test: {
        name: 'test',
        displayName: 'Test',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: 'k',
        models: [
          {
            id: 'm',
            name: 'm',
            contextWindow: 100000,
            maxTokens: 500,
            modalities: ['text'],
            thinkingLevels: [],
            thinkingParam: 'none',
            effortMap: {},
          },
        ],
      },
    },
    defaultProvider: 'test',
    defaultModel: 'm',
  },
  resumeSessionPath: null,
})

const worktree = ctx.get('worktree')
const surfaces = ctx.get('surfaces')
const managedRoot = join(process.env.DSC_HOME, 'worktrees')

try {
  console.log('[1] 宿主装配')
  check('worktree 服务在宿主里', worktree !== undefined && worktree !== null, String(worktree))
  check('surfaces 有 worktree 这一片', surfaces.ids.includes('worktree'), surfaces.ids.join(','))

  console.log('[2] 建树 + 开会话')
  const created = await worktree.createSession({ repo, text: '' })
  const sessionPath = created.sessionPath
  const current = ctx.session.current()
  const currentCwd = current.meta.cwd
  check('会话标成已落盘（写了第一条 note）', current.persisted === true, String(current.persisted))
  check('会话文件存在（等流式写入打开）', await until(() => existsSync(sessionPath)), String(sessionPath))
  check(
    '会话 cwd 落在 <DSC_HOME>/worktrees/<bucket>/<仓库名>',
    currentCwd.startsWith(managedRoot) && currentCwd.includes(basename(repo)),
    currentCwd,
  )
  const parts = currentCwd.slice(managedRoot.length).split(/[\\/]/).filter(Boolean)
  check('bucket 是 4 位小写 hex', /^[0-9a-f]{4}$/.test(parts[0] ?? ''), String(parts[0]))
  const worktreeRoot = join(managedRoot, parts[0] ?? '', parts[1] ?? '')
  check(
    'git worktree list 里有这条树',
    registered(repo, worktreeRoot),
    listedWorktrees(repo).join(' / '),
  )

  console.log('[3] 会话元数据')
  const firstLine = readFileSync(sessionPath, 'utf8').split('\n')[0] ?? ''
  const record = JSON.parse(firstLine)
  const meta = record.type === 'meta' ? record : record.meta
  check('meta.worktree 记住了源仓库', meta.worktree?.repo === repo, JSON.stringify(meta.worktree))
  check('meta.worktree.root 就是树根', meta.worktree?.root === worktreeRoot, String(meta.worktree?.root))
  check('meta.worktree.sha 是起点 commit', meta.worktree?.sha === mainHead, String(meta.worktree?.sha))

  console.log('[4] .worktreeinclude')
  check('被忽略的 .env 被拷进新树', existsSync(join(worktreeRoot, '.env')), '')
  check(
    '.env 内容与源一致',
    readFileSync(join(worktreeRoot, '.env'), 'utf8') === 'SECRET_FROM_MAIN=1\n',
    readFileSync(join(worktreeRoot, '.env'), 'utf8').slice(0, 40),
  )
  check('已跟踪的文件也在（检出保证）', existsSync(join(worktreeRoot, 'README.md')), '')

  console.log('[5] 主检出没有被反向影响')
  check('主检出仍然没有把 .env 纳入跟踪', git(repo, ['ls-files', '.env']).trim() === '', '')
  check('主检出 HEAD 没动', git(repo, ['rev-parse', 'HEAD']).trim() === mainHead, '')
  check('主检出的 .env 还在原处', existsSync(join(repo, '.env')), '')

  console.log('[6] 列表与「谁在用」')
  await ctx.session.refresh()
  const listed = await worktree.list({ repo })
  const row = listed.find((entry) => entry.path === worktreeRoot)
  check('列表里能看见这条树', row !== undefined, JSON.stringify(listed.map((entry) => entry.path)))
  check('列表认得出 bucket 与名字', row?.bucket === parts[0] && row?.name === basename(repo), JSON.stringify(row))
  check('列表里有会话在用', (row?.sessions.length ?? 0) >= 1, JSON.stringify(row?.sessions))
  check('新建的树是干净的', row?.dirty === false, String(row?.dirty))
  check('列表带出 HEAD 提交说明', row?.commitSubject === 'init', String(row?.commitSubject))

  console.log('[7] 拒绝：主检出不是受管工作树')
  let notManaged = ''
  try {
    await worktree.remove({ path: repo })
  } catch (error) {
    notManaged = error instanceof Error ? error.message : String(error)
  }
  check('删主检出被拒（只认受管布局）', notManaged.includes('不在 numa 管理的工作树目录里'), notManaged)

  console.log('[8] 拒绝：有改动时不给删')
  writeFileSync(join(worktreeRoot, 'dirty.txt'), 'dirty\n', 'utf8')
  let dirtyRefusal = ''
  try {
    await worktree.remove({ path: worktreeRoot })
  } catch (error) {
    dirtyRefusal = error instanceof Error ? error.message : String(error)
  }
  check('有未提交改动时删不掉', dirtyRefusal.includes('未提交的改动'), dirtyRefusal)
  check('拒了之后目录还在', existsSync(worktreeRoot), '')
  check('拒了之后 git 登记还在', registered(repo, worktreeRoot), listedWorktrees(repo).join(' / '))

  console.log('[9] force 才删得掉')
  await worktree.remove({ path: worktreeRoot, force: true })
  check('目录没了', !existsSync(worktreeRoot), worktreeRoot)
  check('git 登记也没了', !registered(repo, worktreeRoot), listedWorktrees(repo).join(' / '))
  check('bucket 目录一起清了', !existsSync(join(managedRoot, parts[0] ?? '')), parts[0] ?? '')

  console.log('[10] 失败不留垃圾')
  const before = readdirSync(managedRoot).length
  let badRef = ''
  try {
    await worktree.createSession({ repo, text: '', ref: 'no-such-ref-xyz' })
  } catch (error) {
    badRef = error instanceof Error ? error.message : String(error)
  }
  check('无效起点抛错', badRef !== '', badRef)
  check('数据根下没有多出目录', readdirSync(managedRoot).length === before, `${String(before)} -> ${String(readdirSync(managedRoot).length)}`)
  check('主检出的登记也没多（没有半成品）', !git(repo, ['worktree', 'list', '--porcelain']).includes('no-such'), '')
} catch (error) {
  check('探针没有抛未捕获异常', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  await ctx.dispose?.()
  // 清理不许把结论顶掉：Windows 上新树里的文件偶尔还被 git 句柄占着，删不掉就留着，
  // 临时目录由系统自己收——这属于「探针收尾」，不是被测行为。
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // 忽略
  }
}

console.log(`\n工作树端到端：${String(passed)}/${String(passed + failed.length)} 通过`)
if (failed.length > 0) console.log(`失败：${failed.join('；')}`)
process.exit(failed.length === 0 ? 0 : 1)
