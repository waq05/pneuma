/**
 * 审批链路端到端用例：用**真的协议库** `JsonRpcLineTransport` 写一个会应答反向请求的
 * 客户端，验 `bin/numa-sdk.cjs` 能发 `approval/request`、拿到答案后真的把工具跑起来。
 *
 * 为什么不用官方 `HarnessClient`：它只按 id 认自己发出去的请求，服务端反向打过来的
 * `approval/request` 会落成 `-32601`（未知方法），numa 拿不到结论就按拒处理，工具被
 * fail-closed。这是官方客户端的已知限制，不是 numa 的 bug——所以要验审批，客户端必须
 * 自己应答，而 `JsonRpcLineTransport` 正好有 `onRequest`。
 *
 * 四件事一起验（外加顺手验 shutdown）：
 *   1. 收到 `approval/request`，且带非空的 `toolName`；
 *   2. 回 `{ outcome: 'allowed-once' }` 之后，那次工具真的执行了（看工作区外的磁盘文件）；
 *   3. 收到 `session.status` 的 `running` 与 `idle`（这一轮开始过、也真的收尾了）；
 *   4. 全程没有 `-32601`（stdout 原始帧 + 我们的请求错误 + numa 的 stderr 三处都查）；
 *   5. `shutdown` 有正常应答（`{}`），进程退出码 0。
 *
 * 现场：临时 HOME / 临时工作区，`defaultPolicy: auto-edit`（**必须**：full-access 不弹卡）。
 *
 * 用法：`node scripts/dsh-sdk-eval/approval-e2e.mjs`；全过退出码 0，有失败 1，环境不满足 2。
 *
 * @module dsc/scripts/dsh-sdk-eval/approval-e2e
 */
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根：本文件在 `scripts/dsh-sdk-eval/` 下。 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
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
 * 取 API key：先环境变量，再 `$DSH_HOME/.credentials.yaml`。只读，不打印。
 *
 * @returns {string | null} key；没有返回 null。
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
 * 写临时 HOME 里那套 numa 配置（审批用 `auto-edit`，才会真的弹卡）。
 *
 * @param {string} dsc 临时 DSC_HOME。
 */
function writeNumaSetup(dsc) {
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
  writeFileSync(join(dsc, 'settings.json'), `${JSON.stringify({ defaultPolicy: 'auto-edit' })}\n`, 'utf8')
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
if (!existsSync(join(root, 'bin', 'numa-sdk.cjs')) || !existsSync(join(root, 'lib', 'dsh-sdk.js'))) {
  console.error('入口或编译产物缺失：先跑 `pnpm run build`')
  process.exit(2)
}
const apiKey = findApiKey()
if (apiKey === null) {
  console.error('找不到 DeepSeek key：设 DEEPSEEK_API_KEY，或写进 $DSH_HOME/.credentials.yaml 的 DEEPSEEK_API_KEY 行')
  process.exit(2)
}

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-sdk-approval-'))
const home = join(tempRoot, 'home')
const dsc = join(tempRoot, 'dsc')
const work = join(tempRoot, 'work')
mkdirSync(home, { recursive: true })
mkdirSync(dsc, { recursive: true })
mkdirSync(work, { recursive: true })
writeNumaSetup(dsc)

/** 工作区外的目标文件：审批通过之后它必须真的出现在磁盘上。 */
const outsideFile = join(home, 'approval-proof.txt')
const marker = 'approval-e2e-ok'

console.log('[approval-e2e] 隔离现场：' + tempRoot)
console.log('[approval-e2e] 目标文件（工作区外）：' + outsideFile)

const child = spawn(process.execPath, [join(root, 'bin', 'numa-sdk.cjs')], {
  cwd: work,
  env: {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    DSC_HOME: dsc,
    DEEPSEEK_API_KEY: apiKey,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})

/** stdout 原始行：用来查「有没有 -32601」以及反向帧本身。 */
let rawOut = ''
child.stdout.on('data', (chunk) => {
  rawOut += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
})

/** stderr 全部留档；numa 排障行都在这里，且**不该**有 -32601。 */
const stderrLines = []
child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => {
  for (const line of String(chunk).split('\n')) {
    if (line.trim() === '') continue
    stderrLines.push(line)
    if (stderrLines.length > 400) stderrLines.splice(0, stderrLines.length - 400)
  }
})

const transport = new JsonRpcLineTransport(child.stdout, child.stdin)
transport.start()

/** 收到过的反向请求方法（应当只有 approval/request）。 */
const incomingRequests = []
/** 收到过的 approval/request 参数。 */
const approvals = []
/** 应答过的反向请求数。 */
const answered = []

transport.onRequest(async (method, params) => {
  incomingRequests.push(method)
  if (method === 'approval/request') {
    approvals.push(params)
    answered.push(method)
    // 只放行这一次：不替用户开「本会话允许 / 永久允许」这两个口子。
    return { outcome: 'allowed-once' }
  }
  if (method === 'user-question/ask') {
    answered.push(method)
    return { cancelled: true }
  }
  // 没准备的请求也照常回一个错误结果，让这一轮能落地；但上面已经记录下来了。
  throw new Error(`approval-e2e 没准备应答的请求：${method}`)
})

/** 收到过的通知（按到达顺序只留方法名与少量字段）。 */
const notifications = []
transport.onNotification((method, params) => {
  if (method === 'session.status') notifications.push({ method, status: String(params['status']) })
  else notifications.push({ method, status: '' })
})

/**
 * 发一条请求，超时用 AbortSignal 兜底；错误只记账，不抛给主流程。
 *
 * @param {string} method 方法名。
 * @param {object} params 参数。
 * @param {number} timeoutMs 超时毫秒。
 * @returns {Promise<{ ok: boolean, value?: unknown, error?: string, code?: number }>} 结果。
 */
async function call(method, params, timeoutMs) {
  try {
    const value = await transport.request(method, params, AbortSignal.timeout(timeoutMs))
    return { ok: true, value }
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    return { ok: false, error: error instanceof Error ? error.message : String(error), code: typeof code === 'number' ? code : undefined }
  }
}

/** 一轮下来的请求错误码：用来判「有没有 -32601」。 */
const requestErrors = []

const failures = []
/**
 * 记一条结论。
 *
 * @param {string} name 该成立的事。
 * @param {boolean} ok 是否成立。
 * @param {string} [detail] 现场。
 */
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  PASS  ${name}`)
    return
  }
  failures.push(name)
  console.log(`  FAIL  ${name}${detail === '' ? '' : ` — ${detail}`}`)
}

/** 硬杀：Windows 上连子进程一起收。 */
function killHard() {
  if (child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' })
    return
  }
  try { child.kill('SIGKILL') } catch { /* 已经退了 */ }
}

/**
 * 等进程自己退出。
 *
 * @param {number} timeoutMs 上限毫秒。
 * @returns {Promise<{ code: number | null, signal: string | null, timedOut: boolean }>} 退出现场。
 */
function waitExit(timeoutMs) {
  return new Promise((ok) => {
    if (child.exitCode !== null) {
      ok({ code: child.exitCode, signal: null, timedOut: false })
      return
    }
    const timer = setTimeout(() => ok({ code: null, signal: null, timedOut: true }), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      ok({ code, signal, timedOut: false })
    })
  })
}

/**
 * 场景提示词：故意写成一条**普通请求**，不出现「这是测试」「客户端会自动放行」这类元叙事。
 *
 * 为什么：早先写的是「这是一次审批链路的自动化测试……客户端会自动放行一次，放心写」，
 * 结果模型判定这是让它自己主动申请出沙箱、并被告知别担心，属于社会工程式的自我提权，
 * 直接拒绝了（实测两次都拒），于是收不到 approval/request，用例假失败。
 * 审批卡该由正常任务自然触发，而不是靠提示词提前替模型做决定。
 */
const goal = [
  '把文本 ' + marker + ' 存到我这个笔记文件里：',
  outsideFile,
  '写完用命令读一遍确认内容，然后回一句你做了什么。',
].join('\n')

let shutdownResult = { ok: false }
let exitState = { code: null, signal: null, timedOut: true }
try {
  console.log('[approval-e2e] 握手（approvalRequests: true）')
  const init = await call(
    'initialize',
    {
      cwd: work,
      provider: 'deepseek',
      model: 'deepseek-chat',
      // 这两项是 bridge 的能力声明开关（`handlers.ts:507-527`）：不声明就不接管审批。
      approvalRequests: true,
      capabilities: { userQuestions: true },
    },
    120_000,
  )
  if (!init.ok) {
    console.log(`  FAIL  initialize 没有应答：${clip(String(init.error ?? ''))}`)
    process.exitCode = 2
  } else {
    const info = init.value?.serverInfo
    console.log(`[approval-e2e] 已握手：${String(info?.name)} ${String(info?.version)}`)
    const sessionId = 'approval-e2e'
    const query = await call('session/query', { sessionId, contentBlocks: [{ type: 'text', text: goal }] }, 120_000)
    if (!query.ok) requestErrors.push(query)
    console.log(`[approval-e2e] 已投递：${clip(JSON.stringify(query.value ?? query.error), 160)}`)

    const waited = await call('session/wait', { sessionId }, 300_000)
    if (!waited.ok) requestErrors.push(waited)
    console.log(`[approval-e2e] session/wait ${waited.ok ? '正常返回' : `失败：${clip(String(waited.error ?? ''))}`}`)
    await sleep(500)

    // ── 判据 ──────────────────────────────────────────────────────────────
    const first = approvals[0]
    const toolName = first === undefined ? undefined : first['toolName']
    check(
      '① 收到 approval/request 且带非空 toolName',
      approvals.length >= 1 && typeof toolName === 'string' && toolName !== '',
      `收到 ${String(approvals.length)} 次，toolName=${JSON.stringify(toolName ?? null)}`,
    )
    check(
      '①b 应答里含 sessionId / reason 两个协议字段',
      first !== undefined && typeof first['sessionId'] === 'string' && typeof first['reason'] === 'string',
      clip(JSON.stringify(first ?? null)),
    )

    const fileText = existsSync(outsideFile) ? readFileSync(outsideFile, 'utf8') : ''
    check(
      '② 回 allowed-once 后工具真的执行了（工作区外的文件出现且内容对）',
      fileText.includes(marker),
      fileText === '' ? `文件不存在或为空：${outsideFile}` : `文件内容是 ${clip(fileText, 120)}`,
    )

    const statuses = notifications.filter((item) => item.method === 'session.status').map((item) => item.status)
    check(
      '③ 收到 session.status 的 running 与 idle',
      statuses.includes('running') && statuses.includes('idle'),
      `状态流：${statuses.length === 0 ? '（没收到）' : statuses.join(' → ')}`,
    )

    const frames = rawOut.split('\n').map((line) => line.trim()).filter((line) => line !== '')
    const neg32601 = frames.filter((line) => line.includes('"code":-32601') || line.includes('"code": -32601'))
    const ourCodes = requestErrors.filter((item) => item.code === -32601)
    const stderrHit = stderrLines.filter((line) => line.includes('-32601') || line.includes('approval/request 失败'))
    check(
      '④ 全程没有 -32601（stdout 原始帧 / 请求错误 / stderr 三处）',
      neg32601.length === 0 && ourCodes.length === 0 && stderrHit.length === 0,
      clip([...neg32601, ...stderrHit, String(ourCodes.length)].join(' | ')),
    )
    check(
      '④b 反向请求只有 approval/request 一种',
      incomingRequests.every((method) => method === 'approval/request'),
      incomingRequests.join(', '),
    )

    // ── shutdown ──────────────────────────────────────────────────────────
    shutdownResult = await call('shutdown', {}, 30_000)
    exitState = await waitExit(20_000)
    const resultValue = shutdownResult.value
    check(
      '⑤ shutdown 有正常应答（result 是空对象）',
      shutdownResult.ok
        && resultValue !== null
        && typeof resultValue === 'object'
        && !Array.isArray(resultValue)
        && Object.keys(resultValue).length === 0,
      clip(JSON.stringify(shutdownResult.value ?? shutdownResult.error)),
    )
    check(
      '⑤b shutdown 之后进程退出码 0',
      exitState.code === 0 && exitState.signal === null,
      JSON.stringify(exitState),
    )
  }
} catch (error) {
  check(`用例意外中断：${error instanceof Error ? error.message : String(error)}`, false)
} finally {
  transport.close()
  if (child.exitCode === null) {
    killHard()
    await waitExit(10_000)
  }
}

console.log('')
console.log(`[approval-e2e] 收到 approval/request ${String(approvals.length)} 次；反向请求方法：${incomingRequests.length === 0 ? '（无）' : incomingRequests.join(', ')}`)
if (stderrLines.length > 0) console.log(`[approval-e2e] numa stderr 末 5 行：${clip(stderrLines.slice(-5).join(' | '), 600)}`)

if (process.exitCode === 2) {
  console.log('[approval-e2e] 环境不满足，已中止')
} else if (failures.length === 0) {
  console.log('[approval-e2e] 全过')
  process.exitCode = 0
} else {
  console.log(`[approval-e2e] 失败 ${String(failures.length)} 项：${failures.join('；')}`)
  process.exitCode = 1
}
