/**
 * DSH SDK 桥真机评测：起真 numa 进程，用官方 `@deepseek-ai/dsh-sdk-client` 投递任务，
 * 看模型在真工作区里改出来的文件是否真的对。
 *
 * 隔离口径与 `scripts/_sa-resume-e2e.mjs:46-79` 一致：**一题一个临时 HOME、一题一个
 * 临时工作区、一题一个 numa 进程**。临时 HOME 下写 `config.yaml`（指向 DeepSeek 官方端点）
 * 与 `settings.json`（`defaultPolicy: full-access`），真实 `~/.dsc` 一个字节都不碰。
 *
 * 为什么 `settings.json` 必须是 `full-access`：官方 `HarnessClient` **不处理反向请求**，
 * 一旦 `defaultPolicy` 是 `auto-edit` / `ask`，审批插件会弹卡，`approval/request` 打到
 * 客户端拿回 `-32601`，工具被按拒处理，六个任务会全挂。这是已知限制，不是 bug；
 * 要验审批链路请跑 `approval-e2e.mjs`，那条自己应答。
 *
 * 判据不在本文件里自述：每个任务跑完都调 `tasks.mjs` 的 `verify(workDir)` 看磁盘。
 *
 * 用法：
 *   node scripts/dsh-sdk-eval/run.mjs                     # 六个全跑
 *   node scripts/dsh-sdk-eval/run.mjs --tasks=1           # 只跑 1 号
 *   node scripts/dsh-sdk-eval/run.mjs --model=deepseek-chat --out=report.md
 *
 * 环境：`DEEPSEEK_API_KEY`，或 `$DSH_HOME/.credentials.yaml` 里的 `DEEPSEEK_API_KEY:` 行。
 * key 只进子进程环境，不打印、不落盘、不进报告。
 *
 * 退出码：全过 0，有失败 1，环境不满足 2。
 *
 * @module dsc/scripts/dsh-sdk-eval/run
 */
import { HarnessClient } from '@deepseek-ai/dsh-sdk-client'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { pickTasks, tasks } from './tasks.mjs'

/** 仓库根：本文件在 `scripts/dsh-sdk-eval/` 下。 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 交互式投递的上限：模型这一轮可能跑很久，但 60 s 还没受理就是链路坏了。 */
const QUERY_TIMEOUT_MS = 60_000

/** 等一轮结束的上限：真模型改文件 + 跑命令，给足 5 分钟。 */
const WAIT_TIMEOUT_MS = 300_000

/** 关进程的上限：`HarnessClient.close()` 自己会走 EOF → SIGTERM → SIGKILL，这里只兜底。 */
const CLOSE_TIMEOUT_MS = 20_000

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

/**
 * 把一段文本压成一行、限长。
 *
 * @param {string} text 原文。
 * @param {number} [max] 上限字符数。
 * @returns {string} 单行摘要。
 */
function clip(text, max = 300) {
  const oneLine = String(text).split('\n').join(' ⏎ ')
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}

/**
 * 读 `--name=value` 形式的参数。
 *
 * @param {string[]} argv 去掉 node 与脚本名后的参数。
 * @param {string} name 参数名（不含 --）。
 * @returns {string | undefined} 值；没给返回 undefined。
 */
function argOf(argv, name) {
  const prefix = `--${name}=`
  const hit = argv.find((item) => item.startsWith(prefix))
  if (hit !== undefined) return hit.slice(prefix.length)
  const at = argv.indexOf(`--${name}`)
  return at >= 0 && argv[at + 1] !== undefined && !argv[at + 1].startsWith('--') ? argv[at + 1] : undefined
}

/**
 * 取 API key：先环境变量，再 `$DSH_HOME/.credentials.yaml`。
 *
 * 两个来源都只读不写；本函数绝不把值打到任何输出里。
 *
 * @returns {string | null} key；两处都没有返回 null。
 */
function findApiKey() {
  const fromEnv = process.env['DEEPSEEK_API_KEY']
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  const dshHome = process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
  const file = join(dshHome, '.credentials.yaml')
  if (!existsSync(file)) return null
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*DEEPSEEK_API_KEY:\s*(.+)$/.exec(line)
    if (match !== null) return match[1].trim().replace(/^['"]|['"]$/g, '')
  }
  return null
}

/**
 * 写临时 HOME 里那套 numa 配置。
 *
 * @param {string} home 临时 HOME。
 * @param {string} dsc 临时 DSC_HOME。
 * @param {string} policy `settings.json` 的 `defaultPolicy`。
 */
function writeNumaSetup(home, dsc, policy) {
  mkdirSync(dsc, { recursive: true })
  writeFileSync(
    join(dsc, 'config.yaml'),
    [
      'default:',
      '  provider: deepseek',
      '  model: deepseek-chat',
      'providers:',
      '  deepseek:',
      '    displayName: DeepSeek',
      '    baseURL: https://api.deepseek.com',
      '    apiKeyEnv: DEEPSEEK_API_KEY',
      '    models:',
      '      - id: deepseek-chat',
      '        name: DeepSeek Chat',
      '        contextWindow: 64000',
      '        maxTokens: 8000',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(join(dsc, 'settings.json'), `${JSON.stringify({ defaultPolicy: policy })}\n`, 'utf8')
  // 临时 HOME 里放一份 git 身份：任务 6 要提交，缺 user.name/email 会直接失败；
  // 这属于「环境准备」，不该变成模型要猜的坑。
  writeFileSync(
    join(home, '.gitconfig'),
    [
      '[user]',
      '\tname = numa-sdk-eval',
      '\temail = eval@example.invalid',
      '[init]',
      '\tdefaultBranch = main',
      '',
    ].join('\n'),
    'utf8',
  )
}

/**
 * 收一批通知：事件条数、工具调用条数、状态、本轮最后的助手正文。
 *
 * `session.event` 的条目形状见 `src/packages/dsh-sdk-bridge/handlers.ts:341-352`：
 * `entryKind` 是类型，工具调用就是 `tool`（`src/contract/transcript.ts:189`）。
 *
 * @param {HarnessClient} client 客户端。
 * @returns {{ state: object, subscription: object, done: Promise<void> }} 累计状态、
 * 订阅句柄、以及后台读取任务（关闭时自行收尾，不会悬挂）。
 */
function collectNotifications(client) {
  const state = { events: 0, toolCalls: 0, statuses: [], finalResponse: '', lastText: '', completions: 0 }
  const subscription = client.subscribe()
  const done = (async () => {
    try {
      for await (const notification of subscription) {
        const params = notification.params ?? {}
        if (notification.method === 'session.event') {
          state.events += 1
          const event = params['event']
          if (event !== null && typeof event === 'object') {
            if (event.entryKind === 'tool') state.toolCalls += 1
            if (event.entryKind === 'text' && typeof event.text === 'string') state.lastText = event.text
            // 桥从 2026-11-25 起把助手正文按规范发成 `assistant/message`（官方客户端
            // `finalResponse()` 就是拼它的 `data.message.content` 里 type==='text' 那几块）。
            // 早期只认 `transcript/text`，那之后报告全变成「模型没有回正文」——两条都认。
            if (event.type === 'assistant/message') {
              const content = event.data?.message?.content
              if (Array.isArray(content)) {
                const text = content
                  .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
                  .map((block) => String(block.text ?? ''))
                  .join('')
                if (text !== '') state.lastText = text
              }
            }
          }
          continue
        }
        if (notification.method === 'session.status') {
          state.statuses.push(String(params['status']))
          continue
        }
        if (notification.method === 'session.query.completed') {
          state.completions += 1
          if (typeof params['finalResponse'] === 'string') state.finalResponse = params['finalResponse']
        }
      }
    } catch {
      // 客户端关闭时订阅被 reject，这是收尾路径，不是失败。
    }
  })()
  return { state, subscription, done }
}

/**
 * 跑一个任务：隔离现场 → 起 numa → 投递 → 等回合 → 看磁盘 → 关进程。
 *
 * 任何一步抛错都只把这一题记成 FAIL，不往上冒——整轮评测不能因为一题崩掉。
 *
 * @param {{id: number, title: string, goal: string, setup: Function, verify: Function}} task 任务。
 * @param {{model: string, apiKey: string}} options 模型与 key。
 * @returns {Promise<object>} 这一题的记录（会原样进 JSON 报告）。
 */
async function runOne(task, options) {
  const startedAt = Date.now()
  const tempRoot = mkdtempSync(join(tmpdir(), `dsh-sdk-eval-${String(task.id)}-`))
  const home = join(tempRoot, 'home')
  const dsc = join(tempRoot, 'dsc')
  const work = join(tempRoot, 'work')
  mkdirSync(home, { recursive: true })
  mkdirSync(dsc, { recursive: true })
  mkdirSync(work, { recursive: true })

  const record = {
    id: task.id,
    title: task.title,
    goal: task.goal,
    ok: false,
    detail: '',
    error: '',
    elapsedMs: 0,
    events: 0,
    toolCalls: 0,
    statuses: [],
    completions: 0,
    finalResponse: '',
    serverInfo: null,
    tempRoot,
  }

  let client = null
  let collector = null
  try {
    writeNumaSetup(home, dsc, 'full-access')
    task.setup(work)
    record.turnStartedAt = Date.now()
    client = new HarnessClient({
      command: process.execPath,
      args: [join(root, 'bin', 'numa-sdk.cjs')],
      // 进程 cwd 就是会话的工作目录：`session.open(undefined)` 不传目录时，
      // 新建会话落在宿主启动目录上（`src/packages/session/index.ts:52-53,108-114`）。
      cwd: work,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        DSC_HOME: dsc,
        DEEPSEEK_API_KEY: options.apiKey,
      },
      requestTimeoutMs: QUERY_TIMEOUT_MS,
    })
    client.start()
    const init = await client.initialize({ cwd: work, provider: 'deepseek', model: options.model })
    record.serverInfo = init.serverInfo
    console.log(`[task ${String(task.id)}] 已握手：${init.serverInfo.name} ${init.serverInfo.version}`)

    collector = collectNotifications(client)
    const sessionId = `dsh-sdk-eval-${String(task.id)}`
    const accepted = await client.request(
      'session/query',
      { sessionId, contentBlocks: [{ type: 'text', text: task.goal }] },
      QUERY_TIMEOUT_MS,
    )
    console.log(`[task ${String(task.id)}] 已投递：${clip(JSON.stringify(accepted), 160)}`)

    await client.request('session/wait', { sessionId }, WAIT_TIMEOUT_MS)
    console.log(`[task ${String(task.id)}] 回合结束，用时 ${((Date.now() - record.turnStartedAt) / 1000).toFixed(1)} s`)
    // 让尾巴上的通知落地（session.event 是逐条推的，wait 回来不代表最后几条已收完）。
    await sleep(500)
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error)
    console.log(`[task ${String(task.id)}] FAIL 链路异常：${clip(record.error, 200)}`)
  } finally {
    if (collector !== null) {
      collector.subscription.close()
      await Promise.race([collector.done, sleep(2_000)])
      record.events = collector.state.events
      record.toolCalls = collector.state.toolCalls
      record.statuses = collector.state.statuses
      record.completions = collector.state.completions
      record.finalResponse = collector.state.finalResponse !== '' ? collector.state.finalResponse : collector.state.lastText
    }
    if (client !== null) {
      try {
        await Promise.race([client.close(), sleep(CLOSE_TIMEOUT_MS)])
      } catch (error) {
        record.error = `${record.error === '' ? '' : `${record.error}；`}关进程失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
  }

  // 最后再看磁盘：链路异常也照样验，模型可能已经把文件写好了。
  try {
    const verdict = task.verify(work)
    record.ok = record.error === '' && verdict.ok
    record.detail = verdict.detail
  } catch (error) {
    record.ok = false
    record.detail = `verify 抛异常：${error instanceof Error ? error.message : String(error)}`
  }
  record.elapsedMs = Date.now() - startedAt
  console.log(`[task ${String(task.id)}] ${record.ok ? 'PASS' : 'FAIL'} — ${clip(record.detail, 200)}`)
  return record
}

/**
 * 转义会让 Markdown 当成链接的方括号。
 *
 * 模型的回复里常有 `[hello.js](hello.js)` 或 `[stats.py](C:\...)` 这种自造链接；
 * 报告里原样渲染出来会变成指向不存在的路径的死链，转义后按文字显示。
 *
 * @param {string} text 原文。
 * @returns {string} 方括号被转义后的文本。
 */
function escapeBrackets(text) {
  return String(text).replace(/\[/g, '\\[').replace(/\]/g, '\\]')
}

/**
 * 拼人看的 Markdown 报告。
 *
 * @param {object[]} records 每题记录。
 * @param {{model: string, startedAt: Date, durationMs: number, commit: string}} meta 轮次元信息。
 * @returns {string} Markdown 正文。
 */
function renderMarkdown(records, meta) {
  const passed = records.filter((item) => item.ok).length
  const failed = records.length - passed
  const lines = []
  lines.push('# DSH SDK 桥评测报告')
  lines.push('')
  lines.push(`- 生成时间：${meta.startedAt.toISOString()}（耗时 ${(meta.durationMs / 1000).toFixed(1)} s）`)
  lines.push(`- 模型：\`${meta.model}\`（provider \`deepseek\`，端点 https://api.deepseek.com）`)
  lines.push(`- 仓库：\`${root}\`，提交 \`${meta.commit}\``)
  lines.push(`- Node：\`${process.version}\`，平台 \`${process.platform}\``)
  lines.push('- 隔离：每题一个临时 HOME / 临时工作区 / 独立 numa 进程；`defaultPolicy: full-access`')
  lines.push(`- 结果：**${String(passed)} PASS / ${String(failed)} FAIL**（共 ${String(records.length)} 题）`)
  lines.push('')
  lines.push('## 汇总')
  lines.push('')
  lines.push('| # | 任务 | 结果 | 耗时 | session.event | 工具调用 | 判据 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const record of records) {
    const cell = escapeBrackets(clip(record.detail, 120)).replace(/\|/g, '/')
    lines.push(
      `| ${String(record.id)} | ${record.title} | ${record.ok ? 'PASS' : 'FAIL'} | ${(record.elapsedMs / 1000).toFixed(1)} s | ${String(record.events)} | ${String(record.toolCalls)} | ${cell} |`,
    )
  }
  lines.push('')
  lines.push('## 逐题现场')
  for (const record of records) {
    lines.push('')
    lines.push(`### ${String(record.id)}. ${record.title} — ${record.ok ? 'PASS' : 'FAIL'}`)
    lines.push('')
    lines.push(`- 判据：${escapeBrackets(clip(record.detail, 600))}`)
    lines.push(`- 耗时：${(record.elapsedMs / 1000).toFixed(1)} s；session.event ${String(record.events)} 条；工具调用 ${String(record.toolCalls)} 次；本轮完成通知 ${String(record.completions)} 条（普通提示词按规范不发 session.query.completed，只有命令查询才发，所以这里正常就是 0）`)
    lines.push(`- 状态流：${record.statuses.length === 0 ? '（没收到）' : record.statuses.join(' → ')}`)
    if (record.serverInfo !== null && record.serverInfo !== undefined) {
      lines.push(`- serverInfo：\`${record.serverInfo.name}\` ${record.serverInfo.version}`)
    }
    if (record.error !== '') lines.push(`- 进程级异常：${escapeBrackets(clip(record.error, 400))}`)
    const reply = record.finalResponse === '' ? '（模型没有回正文）' : escapeBrackets(clip(record.finalResponse, 200))
    lines.push(`- 模型最终回复（前 200 字）：${reply}`)
    lines.push('')
    lines.push('任务要求：')
    lines.push('')
    lines.push('```text')
    lines.push(record.goal)
    lines.push('```')
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * 取当前提交号（取不到就写 unknown，不影响评测结论）。
 *
 * @returns {string} 短提交号。
 */
function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const rawTasks = argOf(argv, 'tasks')
const model = argOf(argv, 'model') ?? 'deepseek-chat'
const outArg = argOf(argv, 'out')

const pickedIds = rawTasks === undefined
  ? null
  : rawTasks.split(',').map((item) => Number(item.trim())).filter((id) => Number.isInteger(id))
const { picked, unknown } = pickTasks(pickedIds)
if (unknown.length > 0) {
  console.error(`不认识的题号：${unknown.join(', ')}；可选：${tasks.map((task) => task.id).join(', ')}`)
  process.exit(2)
}
if (picked.length === 0) {
  console.error('没有选中任何任务')
  process.exit(2)
}

if (!existsSync(join(root, 'bin', 'numa-sdk.cjs')) || !existsSync(join(root, 'lib', 'dsh-sdk.js'))) {
  console.error('入口或编译产物缺失：先跑 `pnpm run build`（需要 bin/numa-sdk.cjs 与 lib/dsh-sdk.js）')
  process.exit(2)
}
const apiKey = findApiKey()
if (apiKey === null) {
  console.error('找不到 DeepSeek key：设 DEEPSEEK_API_KEY，或写进 $DSH_HOME/.credentials.yaml 的 DEEPSEEK_API_KEY 行')
  process.exit(2)
}

const startedAt = new Date()
const began = Date.now()
console.log(`[dsh-sdk-eval] 跑 ${picked.map((task) => task.id).join(',')} 号任务；模型 ${model}`)
console.log(`[dsh-sdk-eval] 仓库根 ${root}`)

/** @type {object[]} */
const records = []
for (const task of picked) {
  console.log('')
  records.push(await runOne(task, { model, apiKey }))
}

const durationMs = Date.now() - began
const report = {
  generatedAt: startedAt.toISOString(),
  durationMs,
  model,
  provider: 'deepseek',
  baseURL: 'https://api.deepseek.com',
  repo: root,
  commit: gitCommit(),
  node: process.version,
  platform: process.platform,
  policy: 'full-access',
  total: records.length,
  passed: records.filter((item) => item.ok).length,
  failed: records.filter((item) => !item.ok).length,
  tasks: records,
}

const md = renderMarkdown(records, { model, startedAt, durationMs, commit: report.commit })
const base = outArg === undefined ? join(dirname(fileURLToPath(import.meta.url)), 'dsh-sdk-eval-report') : resolve(outArg).replace(/\.(md|json)$/i, '')
mkdirSync(dirname(base), { recursive: true })
writeFileSync(`${base}.md`, md, 'utf8')
writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

console.log('')
console.log(`[dsh-sdk-eval] ${String(report.passed)} PASS / ${String(report.failed)} FAIL，耗时 ${(durationMs / 1000).toFixed(1)} s`)
console.log(`[dsh-sdk-eval] 报告：${base}.md / ${base}.json`)
process.exit(report.failed === 0 ? 0 : 1)
