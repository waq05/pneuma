/**
 * 三项「补完能力」的端到端验证：真进程、真模型、真磁盘。
 *
 * 为什么单测不够：单测喂的是假件，只能证明「代码按我写的那样被调用」。这三项都要证明
 * 「客户端在协议那头真的看得见 / 真的生效」：
 *
 *   1. `subagent.started` / `subagent.finished`：模型真的派了一个队友，客户端真的收到
 *      两条通知，且父/子会话 id 对得上、只发一次；
 *   2. `initialize.maxTokens`：给了很小的上限，模型输出真的被截断——numa 撞上限时会在
 *      转录里留一条 `turn-max-tokens`，这是「请求里真带上了 max_tokens」的硬证据；
 *   3. `/goal <目标>` 落日志：命令跑完之后，会话 jsonl 里真的有 `goal` 状态条目，
 *      而不是只活在内存里。
 *
 * 现场与 `question-e2e.mjs` 同口径：临时 HOME / USERPROFILE / DSC_HOME 三件套，每项
 * 一个独立 numa 进程。第 1 项还要把 `subagent` 插件打开——它出厂是关的
 * （`src/packages/subagent/cordis.patch.yml` 里 `disabled: true`）。
 *
 * 用法：`node scripts/dsh-sdk-eval/gaps-e2e.mjs`；全过退出码 0，有失败 1，环境不就绪 2。
 *
 * @module dsc/scripts/dsh-sdk-eval/gaps-e2e
 */
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
const clip = (text, max = 180) => {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max) + '…'
}

/** 找 DeepSeek key：先环境变量，再 DSH 凭据文件。只交给子进程，不打印、不落盘。 */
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
 * 铺一份隔离现场。
 *
 * @param label - 临时目录前缀，方便在 %TEMP% 里认出来。
 * @returns 现场三件套与配置写入函数所需的路径。
 */
function makeScene(label) {
  const tempRoot = mkdtempSync(join(tmpdir(), `dsh-sdk-${label}-`))
  const home = join(tempRoot, 'home')
  const dsc = join(tempRoot, 'dsc')
  const work = join(tempRoot, 'work')
  mkdirSync(home, { recursive: true })
  mkdirSync(dsc, { recursive: true })
  mkdirSync(work, { recursive: true })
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
  return { tempRoot, home, dsc, work }
}

/**
 * 把 `subagent` 插件写成启用。格式照条目树：`{version, entries:[{file, disabled, config}]}`。
 *
 * @param dsc - 临时 DSC_HOME。
 */
function enableSubagent(dsc) {
  writeFileSync(
    join(dsc, 'plugins.json'),
    `${JSON.stringify({ version: 1, entries: [{ file: 'subagent', disabled: false, config: {} }] }, null, 2)}\n`,
    'utf8',
  )
}

/**
 * 起一个 numa SDK 进程并接上协议传输。
 *
 * @param scene - 隔离现场。
 * @param apiKey - DeepSeek key。
 * @param onRequest - 反向请求处理器。
 * @param onNotification - 通知处理器。
 * @returns 传输、子进程与 stderr 行。
 */
function startNuma(scene, apiKey, onRequest, onNotification) {
  const child = spawn(process.execPath, [join(root, 'bin', 'numa-sdk.cjs')], {
    cwd: scene.work,
    env: { ...process.env, HOME: scene.home, USERPROFILE: scene.home, DSC_HOME: scene.dsc, DEEPSEEK_API_KEY: apiKey },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stderrLines = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim() === '') continue
      stderrLines.push(line)
      if (stderrLines.length > 300) stderrLines.splice(0, stderrLines.length - 300)
    }
  })
  const transport = new JsonRpcLineTransport(child.stdout, child.stdin)
  transport.start()
  transport.onRequest(onRequest)
  transport.onNotification(onNotification)
  return { child, transport, stderrLines }
}

/**
 * 发一条请求，失败只记账不抛。
 *
 * @param transport - 协议传输。
 * @param method - 方法名。
 * @param params - 参数。
 * @param timeoutMs - 超时毫秒。
 * @returns `{ ok, value, error }`。
 */
async function call(transport, method, params, timeoutMs) {
  try {
    return { ok: true, value: await transport.request(method, params, AbortSignal.timeout(timeoutMs)), error: '' }
  } catch (error) {
    return { ok: false, value: undefined, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 收尾：关传输、等进程退出、删临时目录。
 *
 * @param scene - 隔离现场。
 * @param session - `startNuma` 的返回值。
 */
async function finish(scene, session) {
  await call(session.transport, 'shutdown', {}, 10_000)
  const code = await new Promise((done) => {
    if (session.child.exitCode !== null) {
      done(session.child.exitCode)
      return
    }
    const timer = setTimeout(() => done(null), 10_000)
    session.child.once('exit', (value) => {
      clearTimeout(timer)
      done(value)
    })
  })
  session.transport.close()
  if (session.child.exitCode === null) session.child.kill()
  if (failures.length === 0) rmSync(scene.tempRoot, { recursive: true, force: true })
  return code
}

/** 第一项：子代理通知。 */
async function runSubagent(apiKey) {
  console.log('[gaps-e2e] 一、subagent.started / subagent.finished')
  const scene = makeScene('subagent')
  enableSubagent(scene.dsc)
  const starts = []
  const ends = []
  const session = startNuma(
    scene,
    apiKey,
    async (method) => {
      if (method === 'approval/request') return { outcome: 'allowed-once' }
      if (method === 'user-question/ask') return { cancelled: true }
      throw new Error(`没准备的请求：${method}`)
    },
    (method, params) => {
      if (method === 'subagent.started') starts.push(params)
      if (method === 'subagent.finished') ends.push(params)
    },
  )
  try {
    const sid = 'subagent-e2e'
    const init = await call(session.transport, 'initialize', { cwd: scene.work, provider: 'deepseek', model: 'deepseek-chat' }, 120_000)
    check('initialize 成功', init.ok, clip(init.error))
    const goal = [
      '用 subagent 工具派一个队友：action=spawn，role=explorer，background=false，keep=false，',
      'task 写「只回一句话：队友在。不要读文件、不要改任何东西」。',
      '拿到它的结果之后，用一句话告诉我它回了什么。',
    ].join('')
    const query = await call(session.transport, 'session/query', { sessionId: sid, contentBlocks: [{ type: 'text', text: goal }] }, 120_000)
    check('session/query 被接受', query.ok, clip(query.error))
    const waited = await call(session.transport, 'session/wait', { sessionId: sid }, 300_000)
    check('session/wait 正常返回', waited.ok, clip(waited.error))

    check('收到 subagent.started', starts.length === 1, String(starts.length))
    const started = starts[0] ?? {}
    check(
      'started 只有父/子两个 id 且都非空',
      Object.keys(started).sort().join(',') === 'childSessionId,parentSessionId' &&
        started['parentSessionId'] === sid &&
        typeof started['childSessionId'] === 'string' &&
        started['childSessionId'] !== sid,
      JSON.stringify(started),
    )
    check('收到 subagent.finished', ends.length === 1, String(ends.length))
    const ended = ends[0] ?? {}
    check('finished 的父/子 id 与 started 一致', ended['parentSessionId'] === started['parentSessionId'] && ended['childSessionId'] === started['childSessionId'], JSON.stringify(ended))
    check('finished 的 agentId 等于 childSessionId', ended['agentId'] === started['childSessionId'], String(ended['agentId']))
    check('finished 的 provider 是 spawn', ended['provider'] === 'spawn', String(ended['provider']))
    check('finished 的 stopReason 是合法值', ['completed', 'aborted', 'error', 'max-tokens', 'refusal'].includes(String(ended['stopReason'])), String(ended['stopReason']))
    check('finished 的 status 与 stopReason 自洽', (ended['stopReason'] === 'completed') === (ended['status'] === 'ok'), `${String(ended['stopReason'])}/${String(ended['status'])}`)
    const tail = ended['lastAssistantMessage']
    check(
      'finished 的 lastAssistantMessage 是 text 块数组（或没产出时省略）',
      tail === undefined ||
        (Array.isArray(tail) && tail.length > 0 && tail.every((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')),
      JSON.stringify(tail)?.slice(0, 160),
    )
  } finally {
    const code = await finish(scene, session)
    check('退出码 0', code === 0, String(code))
    if (failures.length > 0 && session.stderrLines.length > 0) {
      console.log('[gaps-e2e] stderr 末 3 行：' + session.stderrLines.slice(-3).join(' | '))
    }
  }
}

/** 第二项：`initialize.maxTokens` 真生效。 */
async function runMaxTokens(apiKey) {
  console.log('[gaps-e2e] 二、initialize.maxTokens')
  const scene = makeScene('maxtokens')
  const entryKinds = []
  const session = startNuma(
    scene,
    apiKey,
    async (method) => {
      if (method === 'approval/request') return { outcome: 'allowed-once' }
      if (method === 'user-question/ask') return { cancelled: true }
      throw new Error(`没准备的请求：${method}`)
    },
    (method, params) => {
      if (method !== 'session.event') return
      const event = params['event']
      if (event !== null && typeof event === 'object' && typeof event.entryKind === 'string') entryKinds.push(event.entryKind)
    },
  )
  try {
    const sid = 'cap-e2e'
    // 16 个输出 token 装不下一段长说明，必然撞上限。
    const init = await call(session.transport, 'initialize', { cwd: scene.work, provider: 'deepseek', model: 'deepseek-chat', maxTokens: 16 }, 120_000)
    check('initialize（带 maxTokens: 16）成功', init.ok, clip(init.error))
    const goal = '请完整介绍一次你自己的工作流程，分十点，每点至少三十个字，不要省略、不要只给提纲。'
    const query = await call(session.transport, 'session/query', { sessionId: sid, contentBlocks: [{ type: 'text', text: goal }] }, 120_000)
    check('session/query 被接受', query.ok, clip(query.error))
    const waited = await call(session.transport, 'session/wait', { sessionId: sid }, 300_000)
    check('session/wait 正常返回', waited.ok, clip(waited.error))
    check('转录里出现 turn-max-tokens（输出真被截断）', entryKinds.includes('turn-max-tokens'), clip(entryKinds.join(','), 240))
  } finally {
    const code = await finish(scene, session)
    check('退出码 0', code === 0, String(code))
    if (failures.length > 0 && session.stderrLines.length > 0) {
      console.log('[gaps-e2e] stderr 末 3 行：' + session.stderrLines.slice(-3).join(' | '))
    }
  }
}

/**
 * 在会话根下找最新的 jsonl（不含子代理会话：只挑 `work` 那条目录）。
 *
 * @param dsc - 临时 DSC_HOME。
 * @returns 绝对路径或 null。
 */
function latestSessionFile(dsc) {
  const sessionsRoot = join(dsc, 'sessions')
  if (!existsSync(sessionsRoot)) return null
  let best = null
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      const stat = statSync(abs)
      if (stat.isDirectory()) {
        walk(abs)
        continue
      }
      if (!name.endsWith('.jsonl')) continue
      if (best === null || stat.mtimeMs > best.mtimeMs) best = { path: abs, mtimeMs: stat.mtimeMs }
    }
  }
  walk(sessionsRoot)
  return best === null ? null : best.path
}

/** 第三项：`/goal <目标>` 落会话日志。 */
async function runGoalPersist(apiKey) {
  console.log('[gaps-e2e] 三、/goal 落会话日志')
  const scene = makeScene('goal')
  const session = startNuma(
    scene,
    apiKey,
    async (method) => {
      if (method === 'approval/request') return { outcome: 'allowed-once' }
      if (method === 'user-question/ask') return { cancelled: true }
      throw new Error(`没准备的请求：${method}`)
    },
    () => {},
  )
  try {
    const sid = 'goal-e2e'
    const init = await call(session.transport, 'initialize', { cwd: scene.work, provider: 'deepseek', model: 'deepseek-chat' }, 120_000)
    check('initialize 成功', init.ok, clip(init.error))
    const objective = '把 README 的安装步骤补全'
    const command = await call(session.transport, 'session/query', { sessionId: sid, contentBlocks: [{ type: 'text', text: `/goal ${objective}` }] }, 120_000)
    check('/goal 被当成命令而不是普通提示词', command.ok && command.value !== null && typeof command.value === 'object' && command.value.kind === 'command', JSON.stringify(command.value)?.slice(0, 160))
    // 立刻暂停：目标一旦 active，每轮 turn-end 都会触发自动续跑（最多 24 轮），
    // 这条用例只想验「有没有落盘」，不该被续跑拖成随机时长。计划暂停也是一种状态变化，
    // 同样会 persist，落盘的那条记录里 objective 仍在。
    const pause = await call(session.transport, 'session/query', { sessionId: sid, contentBlocks: [{ type: 'text', text: '/goal pause' }] }, 120_000)
    check('/goal pause 被当成命令', pause.ok && pause.value !== null && typeof pause.value === 'object' && pause.value.kind === 'command', JSON.stringify(pause.value)?.slice(0, 160))
    // 再跑一轮，确保会话日志真的落盘（新建会话的首条状态会先攒在内存，等第一条真实记录一起写）。
    const follow = await call(session.transport, 'session/query', { sessionId: sid, contentBlocks: [{ type: 'text', text: '用一句话确认你记住了这个目标。' }] }, 120_000)
    check('后续投递被接受', follow.ok, clip(follow.error))
    const waited = await call(session.transport, 'session/wait', { sessionId: sid }, 180_000)
    check('session/wait 正常返回', waited.ok, clip(waited.error))

    const file = latestSessionFile(scene.dsc)
    check('找到会话 jsonl', file !== null, String(file))
    const lines = file === null ? [] : readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const goalStates = lines
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      // 状态条目的形状是 `{ type: 'state', id: <条目名>, payload }`（`src/core/session.ts:1142`），
      // 字段名叫 `id` 不是 `name`——早先这里写成 name，断言永远为 0。
      .filter((row) => row !== null && row.type === 'state' && row.id === 'goal')
    check('会话日志里有 goal 状态条目', goalStates.length >= 1, String(goalStates.length))
    const lastGoal = goalStates[goalStates.length - 1]?.payload
    check('最后一条 goal 状态带目标原文', lastGoal !== null && typeof lastGoal === 'object' && String(lastGoal.objective ?? '').includes(objective), clip(JSON.stringify(lastGoal)))
  } finally {
    const code = await finish(scene, session)
    check('退出码 0', code === 0, String(code))
    if (failures.length > 0 && session.stderrLines.length > 0) {
      console.log('[gaps-e2e] stderr 末 3 行：' + session.stderrLines.slice(-3).join(' | '))
    }
  }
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

await runSubagent(apiKey)
await runMaxTokens(apiKey)
await runGoalPersist(apiKey)

console.log(failures.length === 0 ? '[gaps-e2e] 全过' : `[gaps-e2e] 失败 ${String(failures.length)} 项：${failures.join('；')}`)
process.exitCode = failures.length === 0 ? 0 : 1
