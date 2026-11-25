/**
 * 提问链路端到端：模型主动调 `ask_user`，客户端按协议应答，答案要真的回到工具结果里。
 *
 * 为什么单独一条：`user-question/ask` 是两条反向请求里更冷的那条，此前只有假 deps 的
 * stub 证据（`tests/reverse.test.mjs` 那几条），没有真模型真的发起过。审批那条已经有
 * `approval-e2e.mjs`，这条补上提问那一半。
 *
 * 现场与 `approval-e2e.mjs` 同口径：临时 HOME / USERPROFILE / DSC_HOME 三件套、临时工作区、
 * 独立 numa 进程；`defaultPolicy: full-access`，因为这条**不该**撞审批卡，撞了说明现场没隔离干净。
 *
 * 客户端用官方协议库 `JsonRpcLineTransport`（`@deepseek-ai/dsh-sdk-protocol`）自己注册
 * `onRequest`，于是 `user-question/ask` 能被应答。官方 `HarnessClient` 不处理反向请求，
 * 所以这条不能用它跑。
 *
 * 判据（全部看磁盘与线上的真实数据，不看模型自述）：
 *   1. 收到 `user-question/ask`，且 `questions[].id` 非空、选项带 `description`；
 *   2. 应答之后模型按所选内容写了文件，文件内容与选项一致；
 *   3. 同一张卡只发一次请求（不重复问）；
 *   4. 没有 `user-question.cancelled`（正常应答路径不该出现取消）；
 *   5. 状态流只有 running → idle，`shutdown` 有应答、进程退出码 0。
 *
 * 用法：`node scripts/dsh-sdk-eval/question-e2e.mjs`；全过退出码 0，有失败 1，环境不就绪 2。
 *
 * @module dsc/scripts/dsh-sdk-eval/question-e2e
 */
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const failures = []
const check = (name, ok, detail = '') => {
  if (ok) {
    console.log('  PASS  ' + name)
    return
  }
  failures.push(name)
  console.log('  FAIL  ' + name + (detail === '' ? '' : ' — ' + detail))
}
const clip = (text, max = 200) => (text.length <= max ? text : text.slice(0, max) + '…')

/**
 * 找 DeepSeek key：先看环境变量，再读 DSH 的凭据文件。
 *
 * 只把值交给子进程环境，**不打印、不落盘**。
 *
 * @returns key 或 null。
 */
function findApiKey() {
  const fromEnv = process.env['DEEPSEEK_API_KEY']
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const home = process.env['DSH_HOME']
  if (typeof home !== 'string' || home === '') return null
  const file = join(home, '.credentials.yaml')
  if (!existsSync(file)) return null
  const matched = /DEEPSEEK_API_KEY:\s*(\S+)/.exec(readFileSync(file, 'utf8'))
  return matched === null ? null : matched[1]
}

/**
 * 写 numa 的临时配置：模型指到 DeepSeek 官方端点，权限档设成不问。
 *
 * @param dsc - 临时 DSC_HOME。
 */
function writeNumaSetup(dsc) {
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
  writeFileSync(join(dsc, 'settings.json'), `${JSON.stringify({ defaultPolicy: 'full-access' })}\n`, 'utf8')
}

if (!existsSync(join(root, 'bin', 'numa-sdk.cjs')) || !existsSync(join(root, 'lib', 'dsh-sdk.js'))) {
  console.error('入口或编译产物缺失：先跑 `pnpm run build`')
  process.exit(2)
}
const apiKey = findApiKey()
if (apiKey === null) {
  console.error('找不到 DeepSeek key：设 DEEPSEEK_API_KEY，或写进 $DSH_HOME/.credentials.yaml 的 DEEPSEEK_API_KEY 行')
  process.exit(2)
}

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-sdk-question-'))
const home = join(tempRoot, 'home')
const dsc = join(tempRoot, 'dsc')
const work = join(tempRoot, 'work')
mkdirSync(home, { recursive: true })
mkdirSync(dsc, { recursive: true })
mkdirSync(work, { recursive: true })
writeNumaSetup(dsc)

const answerFile = join(work, 'choice.txt')
const chosen = '蓝色'
const other = '绿色'

console.log('[question-e2e] 隔离现场：' + tempRoot)

const child = spawn(process.execPath, [join(root, 'bin', 'numa-sdk.cjs')], {
  cwd: work,
  env: { ...process.env, HOME: home, USERPROFILE: home, DSC_HOME: dsc, DEEPSEEK_API_KEY: apiKey },
  stdio: ['pipe', 'pipe', 'pipe'],
})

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

/** 收到的提问请求（协议载荷原样）。 */
const asks = []
/** 收到的取消通知。 */
const cancels = []
/** 状态流。 */
const statuses = []

transport.onRequest(async (method, params) => {
  if (method === 'approval/request') {
    // full-access 下不该有审批；真来了也放行，但记一笔，方便判断现场是不是没隔离干净。
    console.log('[question-e2e] 意外收到 approval/request：' + JSON.stringify(params).slice(0, 160))
    return { outcome: 'allowed-once' }
  }
  if (method !== 'user-question/ask') throw new Error(`question-e2e 没准备应答的请求：${method}`)
  asks.push(params)
  const questions = Array.isArray(params['questions']) ? params['questions'] : []
  const first = questions[0] ?? {}
  const firstId = typeof first['id'] === 'string' ? first['id'] : ''
  console.log(`[question-e2e] 收到提问请求 requestId=${String(params['requestId'])} 题数=${String(questions.length)}`)
  // 按协议回：每个题 id 恰好一次。选中项用选项 label。
  return { answers: [{ id: firstId, selected: [chosen] }] }
})

transport.onNotification((method, params) => {
  if (method === 'session.status') statuses.push(String(params['status']))
  if (method === 'user-question.cancelled') cancels.push(params)
})

/**
 * 发一条请求，失败只记账。
 *
 * @param method - 方法名。
 * @param params - 参数。
 * @param timeoutMs - 超时毫秒。
 * @returns `{ ok, value, error }`。
 */
async function call(method, params, timeoutMs) {
  try {
    const value = await transport.request(method, params, AbortSignal.timeout(timeoutMs))
    return { ok: true, value, error: '' }
  } catch (error) {
    return { ok: false, value: undefined, error: error instanceof Error ? error.message : String(error) }
  }
}

const sessionId = 'question-e2e'
const goal = [
  '当前目录要新建一个 choice.txt。',
  `内容只能是两个字：${chosen} 或 ${other}，取决于我选哪个。`,
  '请先用 ask_user 工具问我要哪一个（两个选项，把选中后会写的内容写清），拿到我的回答之后再写文件，最后回一句你写了什么。',
].join('\n')

try {
  const init = await call(
    'initialize',
    {
      cwd: work,
      provider: 'deepseek',
      model: 'deepseek-chat',
      approvalRequests: true,
      capabilities: { userQuestions: true },
    },
    120_000,
  )
  check('initialize 成功', init.ok, clip(String(init.error)))
  const query = await call('session/query', { sessionId, contentBlocks: [{ type: 'text', text: goal }] }, 120_000)
  check('session/query 被接受', query.ok, clip(String(query.error)))
  const waited = await call('session/wait', { sessionId }, 300_000)
  check('session/wait 正常返回', waited.ok, clip(String(waited.error)))

  check('收到 user-question/ask', asks.length > 0, String(asks.length))
  const ask = asks[0] ?? {}
  check('载荷带 requestId 与会话 id', typeof ask['requestId'] === 'string' && ask['sessionId'] === sessionId, JSON.stringify(ask).slice(0, 200))
  const questions = Array.isArray(ask['questions']) ? ask['questions'] : []
  const first = questions[0] ?? {}
  check('题目带非空 id', typeof first['id'] === 'string' && first['id'] !== '', JSON.stringify(first).slice(0, 200))
  const options = Array.isArray(first['options']) ? first['options'] : []
  check('选项带了 description', options.length >= 2 && options.every((item) => typeof item['description'] === 'string' && item['description'] !== ''), JSON.stringify(options).slice(0, 240))
  check('只问了一次（同一张卡不重复发）', asks.length === 1, String(asks.length))
  check('没有发 user-question.cancelled', cancels.length === 0, JSON.stringify(cancels).slice(0, 200))

  const wrote = existsSync(answerFile) ? readFileSync(answerFile, 'utf8') : null
  check('模型按所选内容写了文件', wrote !== null && wrote.includes(chosen), wrote === null ? '文件不存在' : clip(wrote, 120))
  check('状态流只有 running → idle', statuses.length >= 2 && statuses[0] === 'running' && statuses[statuses.length - 1] === 'idle', statuses.join(' → '))

  const shutdown = await call('shutdown', {}, 10_000)
  check('shutdown 有正常应答', shutdown.ok, clip(String(shutdown.error)))
  const exited = await new Promise((done) => {
    if (child.exitCode !== null) {
      done({ code: child.exitCode })
      return
    }
    const timer = setTimeout(() => done({ code: null }), 10_000)
    child.once('exit', (code) => {
      clearTimeout(timer)
      done({ code })
    })
  })
  check('shutdown 之后进程退出码 0', exited.code === 0, String(exited.code))
} finally {
  transport.close()
  if (child.exitCode === null) child.kill()
  if (stderrLines.length > 0) {
    const tail = stderrLines.slice(-5).join(' | ')
    if (failures.length > 0) console.log('[question-e2e] numa stderr 末 5 行：' + tail)
  }
  if (failures.length === 0) rmSync(tempRoot, { recursive: true, force: true })
  console.log(
    failures.length === 0
      ? '[question-e2e] 全过'
      : `[question-e2e] 失败 ${String(failures.length)} 项：${failures.join('；')}`,
  )
  process.exitCode = failures.length === 0 ? 0 : 1
}
