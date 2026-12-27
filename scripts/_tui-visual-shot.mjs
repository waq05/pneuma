/**
 * TUI 视觉走查快照器（开发辅助，不进测试电池）：隔离 HOME + 假 runtime，无头渲染
 * 真 App，把当前帧原样打出来。用来对照首页（落地页）与补全卡片的版面，比
 * `_tui-visual-run.mjs`（交互跑真终端、要人眼看）更适合贴到文档/对话里核对。
 *
 * 用法：
 *   node scripts/_tui-visual-shot.mjs                 # 首页 120x40
 *   node scripts/_tui-visual-shot.mjs panel 120 40    # 首页 + `/` 面板
 *   node scripts/_tui-visual-shot.mjs model 120 40    # 首页 + `/model ` 模型候选
 *   node scripts/_tui-visual-shot.mjs chat 120 40     # 对话页（喂两条条目）
 *   node scripts/_tui-visual-shot.mjs rich 120 40     # 长回复 + 思考 + 工具 + 代码块 + 链接 + 任务列表
 *   node scripts/_tui-visual-shot.mjs home 80 24      # 指定尺寸
 *
 * @module dsc/scripts/_tui-visual-shot
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import { render } from 'ink'

process.env.DSC_HOME = mkdtempSync(join(tmpdir(), 'dsc-shot-'))
const { App } = await import('../lib/packages/tui/app/App.js')
const { dispatchCommand } = await import('./_tui-commands.mjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const args = process.argv.slice(2)
const raw = args.includes('--raw')
const [mode = 'home', colsArg = '120', rowsArg = '40'] = args.filter((arg) => arg !== '--raw')
const columns = Number(colsArg)
const rows = Number(rowsArg)

/** 启动横幅一条 system 条目：真实启动就有它，首页判定不能把它当「有对话」。 */
const bootBanner = {
  id: 1,
  kind: 'system',
  text: '会话 1385963f · 模型 opencode/deepseek-v4.1-flash',
}
const chatEntries = [
  bootBanner,
  { id: 2, kind: 'user', text: '把 README 的安装段过一遍，有坑标出来' },
  { id: 3, kind: 'text', text: '看完了：三处要改。\n\n1. pnpm 版本写的是 11，lockfile 是 9 生成的\n2. Windows 上 `pnpm run build` 要 pwsh 7\n3. 缺 `.node-version`' },
]

const richEntries = [
  bootBanner,
  { id: 2, kind: 'user', text: '解释一下这次改动，并列出验证项' },
  {
    id: 3,
    kind: 'thinking',
    text: '先看 diff，再按构建、测试、文档三条线总结风险。\n还要确认 Windows 路径与链接行为。',
    durationMs: 2400,
  },
  {
    id: 4,
    kind: 'tool',
    call: {
      callId: 'c1',
      name: 'bash',
      argsText: 'pnpm run build',
      resultText: '> tsc -p tsconfig.json\n> build ok in 2.4s',
      status: 'done',
      durationMs: 1400,
    },
  },
  {
    id: 5,
    kind: 'text',
    text: [
      '改动要点：',
      '',
      '```ts',
      'const hello = (name: string) => `hi ${name}`',
      'console.log(hello("numa"))',
      '```',
      '',
      '详见 [项目文档](https://example.com/docs)。',
      '',
      '- [x] 构建通过',
      '- [ ] 真机走查',
    ].join('\n'),
  },
]

const snapshot = {
  entries: mode === 'rich' ? richEntries : mode === 'chat' || mode === 'chatpanel' ? chatEntries : [bootBanner],
  sessions: [],
  sessionsLoading: false,
  sessionStates: {},
  status: {
    turnState: 'idle',
    model: 'deepseek-v4.1-flash',
    effort: 'default',
    usage: { inputTokens: 9876, outputTokens: 512, cacheHitTokens: 9700, cacheMissTokens: 176 },
    contextWindow: 1_000_000,
    contextUsed: 9876,
    sessionId: '/w/1385963f.jsonl',
    cwd: 'C:\\Windows\\System32',
  },
  surfaces: {
    pendingApproval: null,
    pendingQuestion: null,
    pendingPlan: null,
    goal: null,
    todos: { total: 0, done: 0, active: null },
    mode: { options: [{ id: 'build', label: '执行' }, { id: 'plan', label: '计划' }], current: 'build' },
    policy: { options: [{ id: 'auto-edit', label: '自动编辑' }, { id: 'readonly', label: '只读' }], current: 'auto-edit' },
  },
  subagents: [],
}

const listeners = new Set()
const runtime = {
  subscribe(cb) {
    listeners.add(cb)
    return () => listeners.delete(cb)
  },
  getSnapshot: () => snapshot,
  listModels: () => [
    { value: 'opencode/deepseek-v4.1-flash', model: 'deepseek-v4.1-flash', description: '默认推理模型 · 128k' },
    { value: 'opencode/glm-5.3', model: 'glm-5.3', description: '长上下文备选 · 200k' },
    { value: 'deepseek/deepseek-chat', model: 'deepseek-chat', description: '便宜档 · 64k' },
  ],
  dock: () => Promise.resolve({ entries: [{ name: 'src', dir: true }, { name: 'README.md', dir: false }] }),
  submit: () => {},
  openSession: () => {},
  refreshSessions: () => Promise.resolve(),
  listArchivedSessions: () => Promise.resolve({ items: [] }),
  renameSession: () => Promise.resolve({ ok: true }),
  setSessionPinned: () => Promise.resolve({ ok: true }),
  archiveSessions: () => Promise.resolve({ ok: true }),
  restoreSessions: () => Promise.resolve({ ok: true }),
  purgeSessions: () => Promise.resolve({ ok: true }),
  listUserMessages: () => Promise.resolve([]),
  listTeammates: () => [],
  peekTranscript: () => Promise.resolve([]),
  setModel: () => {},
  interrupt: () => {},
  exit: () => {},
}

const stdin = new PassThrough()
stdin.isTTY = true
stdin.setRawMode = () => {}
stdin.ref = () => {}
stdin.unref = () => {}

const stdout = new PassThrough()
stdout.columns = columns
stdout.rows = rows
stdout.isTTY = false

let output = ''
stdout.on('data', (chunk) => {
  output += String(chunk)
})

render(React.createElement(App, { runtime, dispatchCommand }), {
  stdin,
  stdout,
  exitOnCtrlC: false,
  patchConsole: false,
})

const press = async (keys, wait = 200) => {
  output = ''
  stdin.write(keys)
  await sleep(wait)
}

const lastFrame = () => {
  const idx = output.lastIndexOf('\x1b[2K')
  const tail = idx >= 0 ? output.slice(idx) : output
  // 默认剥 SGR 只留文本（贴对话好读）；`--raw` 留 ANSI，用来核对选中的强调色/加粗。
  return raw ? tail : tail.replace(/\x1b\[[0-9;?<]*[A-Za-z]/g, '')
}

await sleep(220)
if (mode === 'panel') await press('/')
if (mode === 'chatpanel') await press('/')
if (mode === 'model') await press('/model ')
if (mode === 'mention') await press('@')
await sleep(160)

const frame = lastFrame()
process.stdout.write(`\n===== ${mode} ${String(columns)}x${String(rows)} =====\n`)
for (const line of frame.replace(/\n$/, '').split('\n')) process.stdout.write(`|${line}\n`)
process.exit(0)
