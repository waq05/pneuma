/**
 * 工作树管理弹窗 / 语音按钮的桌面自检种子：造一个隔离 HOME、一个临时 git 仓库、
 * 两棵 numa 布局的工作树（一棵干净在分支上、一棵游离 HEAD 且带未提交改动），
 * 再写三条会话（主检出一条、两棵树各一条）。
 *
 * 真的 ~/.dsc 一个字节都不写：全部落在 `%TEMP%\dsc-wt-shot` 下。
 *
 * 用法：node desktop/shots/_wt-manage-seed.mjs
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = join(tmpdir(), 'dsc-wt-shot')
const home = join(root, 'home')
const dscHome = join(home, '.dsc')
const repo = join(root, 'repo')

rmSync(root, { recursive: true, force: true })
mkdirSync(join(home, 'AppData', 'Roaming'), { recursive: true })
mkdirSync(join(dscHome, 'usage'), { recursive: true })
mkdirSync(repo, { recursive: true })

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()

const identity = [
  '-c', 'user.name=wt shot',
  '-c', 'user.email=wt@shot.local',
  '-c', 'commit.gpgsign=false',
  '-c', 'init.defaultBranch=main',
]

git(repo, ...identity, 'init', '-q')
writeFileSync(join(repo, 'README.md'), '# demo\n', 'utf8')
git(repo, ...identity, 'add', '-A')
git(repo, ...identity, 'commit', '-qm', 'init')
const sha = git(repo, 'rev-parse', 'HEAD')

// 两棵树都按 numa 的布局来：<DSC_HOME>/worktrees/<4位hex>/<仓库名>
const cleanTree = join(dscHome, 'worktrees', 'ab12', 'repo')
const dirtyTree = join(dscHome, 'worktrees', 'cd34', 'repo')
mkdirSync(join(dscHome, 'worktrees', 'ab12'), { recursive: true })
mkdirSync(join(dscHome, 'worktrees', 'cd34'), { recursive: true })
git(repo, ...identity, 'worktree', 'add', '-q', '-b', 'feat/x', cleanTree, sha)
git(repo, ...identity, 'worktree', 'add', '-q', '--detach', dirtyTree, sha)
// 脏：改一个文件不提交，弹窗那一行该说「有未提交改动」
writeFileSync(join(dirtyTree, 'README.md'), '# demo\n\n改了没提交。\n', 'utf8')

writeFileSync(
  join(dscHome, 'config.yaml'),
  `# 工作树自检专用：端点指向一个不存在的本机端口，不会真发请求
default:
  provider: fake
  model: fake-chat
providers:
  fake:
    displayName: 自检假端点
    baseURL: http://127.0.0.1:18960/v1
    apiKeyEnv: WT_FAKE_KEY
    models:
      - id: fake-chat
        name: Fake Chat
        contextWindow: 128000
        maxTokens: 4096
voice:
  provider: fake
  model: whisper-1
  language: auto
  maxSeconds: 120
`,
  'utf8',
)

writeFileSync(
  join(dscHome, 'settings.json'),
  `${JSON.stringify(
    {
      defaultPolicy: 'readonly',
      defaultEffort: null,
      marketSources: [],
      closeToTray: false,
      ui: {
        sessionSort: 'recent',
        sessionGroup: 'workspace',
        archivedFilter: 'hide',
        workspaceOrder: [],
        workspaceAliases: {},
        themeMode: 'dark',
        fontSize: 1,
        buttonScale: 1,
        density: 'standard',
        processFold: 'standard',
      },
    },
    null,
    2,
  )}\n`,
  'utf8',
)

/** 会话目录名：盘符与分隔符都换成 `-`（宿主扫描靠递归，不靠这层目录名）。 */
const slugOf = (dir) => dir.replace(/[:\\/]+/g, '-').replace(/^-+/, '')

// 桌面记忆：启动就落在这个 git 仓库里（`startHost(state.lastCwd ?? home)`）。
// 不写它的话当前会话在 home 下、不是 git 仓库，输入区那颗「独立工作树」不会出现。
writeFileSync(
  join(dscHome, 'desktop.json'),
  `${JSON.stringify({ lastCwd: repo, recentCwds: [repo] }, null, 2)}\n`,
  'utf8',
)

function seedSession({ name, cwd, worktree }) {
  const id = `${name}-0000-4000-8000-000000000001`
  const base = Date.now() - 180_000
  const meta = { type: 'meta', id, cwd, createdAt: base }
  if (worktree !== undefined) meta.worktree = worktree
  const records = [
    meta,
    { type: 'user', text: worktree === undefined ? '这是哪个目录？' : '在这棵工作树里干活。', ts: base + 1_000 },
    { type: 'assistant', text: worktree === undefined ? '当前在主检出里。' : `当前在 ${worktree.root}。`, ts: base + 2_000 },
  ]
  const dir = join(dscHome, 'sessions', slugOf(cwd))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}.jsonl`)
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`, 'utf8')
  return file
}

const sessions = [
  seedSession({ name: 'aaaa1111', cwd: repo }),
  seedSession({
    name: 'bbbb2222',
    cwd: cleanTree,
    worktree: { repo, root: cleanTree, ref: 'feat/x', sha },
  }),
  seedSession({
    name: 'cccc3333',
    cwd: dirtyTree,
    worktree: { repo, root: dirtyTree, ref: null, sha },
  }),
]

writeFileSync(
  join(root, 'seed.json'),
  `${JSON.stringify({ home, dscHome, repo, cleanTree, dirtyTree, sha, sessions }, null, 2)}\n`,
  'utf8',
)

console.log(`seeded ${home}`)
console.log(`repo       ${repo}`)
console.log(`clean tree ${cleanTree} (feat/x)`)
console.log(`dirty tree ${dirtyTree} (detached, modified)`)
