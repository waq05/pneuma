/**
 * DSH SDK 协议桥探针：`bin/numa-sdk.cjs` 起进程，按 newline-delimited JSON-RPC
 * 喂帧，验它对外承诺的那几条协议契约。
 *
 * 与包级测试（`src/packages/dsh-sdk-bridge/tests/protocol.test.mjs`）的分工：
 * 包级测试只盯「这个包自己」，这里多验一条集成味道的行为——**四条请求一次
 * 灌进去**，响应必须按 id 各自对上，不能靠「先发先回」蒙对。两条都跑同一份
 * `tests/_bridge-harness.mjs`，不各写一套 spawn/分行逻辑。
 *
 * 只按协议规格断言，不读实现：initialize 的 serverInfo、未知方法 -32601、
 * 通知不回复、坏 JSON 不崩、末行无换行、EOF 退出码 0、stdout 纯净；
 * 另外还验两件只有真进程才看得出来的事——
 *   - 投递后的**入队回执**（`agent/inbox/spliced`）与 initialize.cwd 真的落到会话上；
 *   - **跨进程 resume**：绑定的会话与 `/goal` 落的目标，另一个进程读得回
 *     （`$DSC_HOME/sdk-sessions.json`），失效绑定会被清掉；
 *   - 有 key 时用官方 `DeepSeekHarness.run()` 跑一轮真模型，`run()` 必须真的返回、
 *     `finalResponse` 必须是模型真实回复。没有 key 就打印 SKIP（不计入 PASS/FAIL）。
 *
 * 运行：node scripts/dsh-sdk-bridge-test.mjs
 * 判据：退出码。本文件打印的 PASS/FAIL 只当注释（与 `_check-runner.mjs` 的
 * 口径一致：门禁只看退出码）。
 *
 * @module dsc/scripts/dsh-sdk-bridge-test
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isNotificationFrame,
  isReplyFrame,
  parseJsonLine,
  repoRoot,
  startBridge,
  TEST_MODEL,
  TEST_PROVIDER,
} from '../src/packages/dsh-sdk-bridge/tests/_bridge-harness.mjs'

/** 单次等待上限：启动要挂 82 个插件包，30 s 起步。 */
const WAIT_MS = 30_000

const root = repoRoot()
const startedAt = Date.now()

let pass = 0
let fail = 0

/**
 * 记一条结论。
 *
 * @param {string} name 该发生什么。
 * @param {boolean} ok 是否成立。
 * @param {string} [detail] 失败现场。
 */
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
    console.log(`  PASS  ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL  ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

function clip(text, max = 320) {
  const oneLine = String(text).split('\n').join(' ⏎ ')
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}

async function awaitResponse(bridge, id, label) {
  try {
    return { ok: true, frame: (await bridge.waitForResponse(id, { timeout: WAIT_MS, label })).value }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

async function awaitExit(bridge) {
  try {
    return { ok: true, value: await bridge.waitExit(WAIT_MS) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

console.log('DSH SDK 协议桥探针：bin/numa-sdk.cjs 的协议契约')
console.log(`  仓库根 ${root}`)

check(
  '入口与编译产物都在（bin/numa-sdk.cjs + lib/dsh-sdk.js）',
  existsSync(join(root, 'bin', 'numa-sdk.cjs')) && existsSync(join(root, 'lib', 'dsh-sdk.js')),
  `${join(root, 'bin', 'numa-sdk.cjs')} / ${join(root, 'lib', 'dsh-sdk.js')}`,
)

// ── 1. 协议主流程：四条请求一次灌进去，按 id 各自对上 ────────────────────────

console.log('\n[1] 协议主流程（initialize / 未知方法 / 通知 / 坏 JSON / 末行无换行 / EOF）')
{
  const bridge = await startBridge({ timeoutMs: WAIT_MS })
  try {
    // 故意一次写四条：坏 JSON、无 id 通知、initialize(id=1)、未知方法(id=2)。
    // 响应按 id 取，不按到达顺序取——协议允许乱序。
    bridge.sendRaw('{"jsonrpc":"2.0","id":99,"method":"initialize",\n')
    bridge.sendFrame({ jsonrpc: '2.0', method: 'session/status', params: { state: 'idle' } })
    bridge.sendFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { cwd: root, provider: TEST_PROVIDER, model: TEST_MODEL },
    })
    bridge.sendFrame({ jsonrpc: '2.0', id: 2, method: 'foo/bar', params: {} })

    const init = await awaitResponse(bridge, 1, 'initialize')
    const info = init.ok ? init.frame?.result?.serverInfo : undefined
    check('initialize 有同 id 响应', init.ok, init.ok ? '' : init.reason)
    check('initialize 的 jsonrpc 是 "2.0"', init.ok && init.frame?.jsonrpc === '2.0', clip(JSON.stringify(init.ok ? init.frame : init.reason)))
    check(
      'serverInfo.name 逐字等于 deepseek-harness-sdk-runtime',
      info?.name === 'deepseek-harness-sdk-runtime',
      `实际：${clip(JSON.stringify(info))}`,
    )
    check('serverInfo.version 是 0.0.1', info?.version === '0.0.1', `实际：${clip(JSON.stringify(info))}`)

    const unknown = await awaitResponse(bridge, 2, '未知方法')
    check('未知方法有同 id 响应', unknown.ok, unknown.ok ? '' : unknown.reason)
    check(
      '未知方法 error.code === -32601',
      unknown.ok && unknown.frame?.error?.code === -32601,
      clip(JSON.stringify(unknown.ok ? unknown.frame : unknown.reason)),
    )
    check(
      '未知方法 error.message 非空',
      unknown.ok && typeof unknown.frame?.error?.message === 'string' && unknown.frame.error.message !== '',
      clip(JSON.stringify(unknown.ok ? unknown.frame : unknown.reason)),
    )

    await bridge.settle(600)
    const bogus = bridge.lines.filter(
      (entry) => entry.frame.ok && isReplyFrame(entry.frame.value) && !Number.isInteger(entry.frame.value.id),
    )
    check('没有 id 的通知不产生响应行', bogus.length === 0, clip(JSON.stringify(bogus.map((entry) => entry.raw))))
    check(
      '坏 JSON 行被忽略（没有 id 99 的响应）',
      !bridge.lines.some((entry) => entry.frame.ok && entry.frame.value?.id === 99),
      clip(JSON.stringify(bridge.rawLines())),
    )
    check('坏 JSON 之后进程仍存活', bridge.isAlive())

    // 末行无换行：写完整 JSON 但不写 \n，紧接着 EOF。
    bridge.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'foo/bar', params: {} }))
    bridge.endStdin()

    const last = await awaitResponse(bridge, 3, '末行无换行帧')
    check('末行没有换行符也按完整帧处理（id=3 有响应）', last.ok, last.ok ? '' : last.reason)
    check(
      '末行帧仍按未知方法处理（-32601）',
      last.ok && last.frame?.error?.code === -32601,
      clip(JSON.stringify(last.ok ? last.frame : last.reason)),
    )

    const exited = await awaitExit(bridge)
    check('stdin 关闭后退出码 0', exited.ok && exited.value.code === 0, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))
    check('EOF 退出不是被信号杀掉的', exited.ok && exited.value.signal === null, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))

    const raw = bridge.rawLines()
    const parsed = raw.map((line) => parseJsonLine(line))
    check('stdout 每一行都能 JSON.parse', raw.length > 0 && parsed.every((item) => item.ok), clip(JSON.stringify(raw)))
    check(
      'stdout 只有协议帧（响应或通知，没有杂项输出）',
      parsed.every(
        (item) =>
          item.ok &&
          item.value !== null &&
          typeof item.value === 'object' &&
          item.value.jsonrpc === '2.0' &&
          (isReplyFrame(item.value) || isNotificationFrame(item.value)),
      ),
      clip(JSON.stringify(raw)),
    )
    check('stdout 收尾没有半截没换行的尾巴', bridge.pendingTail().trim() === '', clip(bridge.pendingTail()))
  } catch (error) {
    check(`主流程意外中断：${error instanceof Error ? error.message : String(error)}`, false)
  } finally {
    await bridge.dispose()
  }
}

// ── 2. shutdown：回 {} 后退出码 0 ────────────────────────────────────────────

console.log('\n[2] shutdown：result 是 {}，进程自行退出码 0')
{
  const bridge = await startBridge({ timeoutMs: WAIT_MS })
  try {
    bridge.sendFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { cwd: root, provider: TEST_PROVIDER, model: TEST_MODEL },
    })
    const init = await awaitResponse(bridge, 1, 'initialize')
    check('shutdown 前 initialize 有应答', init.ok, init.ok ? '' : init.reason)

    bridge.sendFrame({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: {} })
    const bye = await awaitResponse(bridge, 2, 'shutdown')
    check('shutdown 有同 id 响应', bye.ok, bye.ok ? '' : bye.reason)
    check(
      'shutdown result 是空对象 {}',
      bye.ok && bye.frame?.result !== null && typeof bye.frame?.result === 'object' && !Array.isArray(bye.frame.result) && Object.keys(bye.frame.result).length === 0,
      clip(JSON.stringify(bye.ok ? bye.frame : bye.reason)),
    )

    const exited = await awaitExit(bridge)
    check('shutdown 后退出码 0', exited.ok && exited.value.code === 0, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))
  } catch (error) {
    check(`shutdown 场景意外中断：${error instanceof Error ? error.message : String(error)}`, false)
  } finally {
    await bridge.dispose()
  }
}

// ── 3. 真进程里的规范事件：入队回执 + initialize.cwd ─────────────────────────

console.log('\n[3] 投递后的入队回执（agent/inbox/spliced）与 initialize.cwd')
{
  const bridge = await startBridge({ timeoutMs: WAIT_MS })
  // 一个只属于这次断言的临时工作目录：`session/working-directory/get` 必须回它，
  // 才证明 initialize.cwd 真的被拿去建会话了（不是恰好等于进程 cwd 的巧合）。
  const workDir = mkdtempSync(join(tmpdir(), 'dsc-sdk-bridge-cwd-'))
  try {
    // 先验未握手：规范要求客户端先 initialize 再投递。
    bridge.sendFrame({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 'p1', contentBlocks: [{ type: 'text', text: '你好' }] } })
    const early = await awaitResponse(bridge, 10, '未握手的 session/prompt')
    check(
      '未 initialize 的 session/prompt 被拒（-32002）',
      early.ok && early.frame?.error?.code === -32002,
      clip(JSON.stringify(early.ok ? early.frame : early.reason)),
    )

    bridge.sendFrame({
      jsonrpc: '2.0',
      id: 11,
      method: 'initialize',
      params: { cwd: workDir, provider: TEST_PROVIDER, model: TEST_MODEL },
    })
    const init = await awaitResponse(bridge, 11, 'initialize')
    check('带 cwd 的 initialize 有应答', init.ok, init.ok ? '' : init.reason)

    bridge.sendFrame({
      jsonrpc: '2.0',
      id: 12,
      method: 'session/prompt',
      params: { sessionId: 'p1', contentBlocks: [{ type: 'text', text: '你好' }] },
    })
    const prompt = await awaitResponse(bridge, 12, 'session/prompt')
    const messageId = prompt.ok ? prompt.frame?.result?.messageId : undefined
    check('握手后 session/prompt 回 messageId', typeof messageId === 'string' && messageId !== '', clip(JSON.stringify(prompt.ok ? prompt.frame : prompt.reason)))

    // 回执是通知，等它出现在 stdout 上（按内容找，不按先后猜）。
    const receipt = await bridge
      .waitForLine(
        (value) =>
          value?.method === 'session.event' &&
          value?.params?.event?.type === 'agent/inbox/spliced' &&
          Array.isArray(value.params.event.data?.inserted) &&
          value.params.event.data.inserted.some((item) => item?.id === messageId),
        { timeout: WAIT_MS, label: '入队回执 agent/inbox/spliced' },
      )
      .catch((error) => ({ error }))
    check(
      '投递后真的收到入队回执，且 inserted 里的 id 与 messageId 一致',
      receipt !== undefined && receipt.error === undefined,
      receipt?.error !== undefined ? String(receipt.error.message ?? receipt.error) : clip(JSON.stringify(receipt?.value)),
    )

    bridge.sendFrame({ jsonrpc: '2.0', id: 13, method: 'session/working-directory/get', params: { sessionId: 'p1' } })
    const cwdReply = await awaitResponse(bridge, 13, 'working-directory/get')
    check(
      'initialize.cwd 落到了会话上（get 回的就是那个目录）',
      cwdReply.ok && cwdReply.frame?.result?.cwd === workDir,
      clip(JSON.stringify(cwdReply.ok ? cwdReply.frame?.result : cwdReply.reason)),
    )

    bridge.sendFrame({ jsonrpc: '2.0', id: 14, method: 'shutdown', params: {} })
    const bye = await awaitResponse(bridge, 14, 'shutdown')
    check('这一节收尾 shutdown 有应答', bye.ok, bye.ok ? '' : bye.reason)
    const exited = await awaitExit(bridge)
    check('这一节退出码 0', exited.ok && exited.value.code === 0, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))
  } catch (error) {
    check(`入队回执场景意外中断：${error instanceof Error ? error.message : String(error)}`, false)
  } finally {
    await bridge.dispose()
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch {
      // 临时目录删不掉不影响结论
    }
  }
}

// ── 4. 跨进程 resume：落盘映射 + 目标在新的进程里读得回 ───────────────────────

/**
 * 等一个条件成立（文件落盘是异步的）。
 *
 * @param {() => boolean} predicate 条件。
 * @param {number} ms 上限。
 * @returns {Promise<boolean>} 成立与否（超时返回 false，不抛）。
 */
async function waitUntil(predicate, ms) {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > ms) return false
    await new Promise((done) => setTimeout(done, 50))
  }
  return true
}

console.log('\n[4] 跨进程 resume：绑定与目标落盘，新进程读得回')
{
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsc-sdk-bridge-resume-'))
  const dscHome = join(tempRoot, '.dsc')
  mkdirSync(dscHome, { recursive: true })
  const storeFile = join(dscHome, 'sdk-sessions.json')
  const readStore = () => {
    try {
      return JSON.parse(readFileSync(storeFile, 'utf8'))
    } catch {
      return null
    }
  }

  const first = await startBridge({ timeoutMs: WAIT_MS, dscHome })
  try {
    first.sendFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { cwd: root, provider: TEST_PROVIDER, model: TEST_MODEL },
    })
    const init = await awaitResponse(first, 1, '第一个进程 initialize')
    check('第一个进程 initialize 有应答', init.ok, init.ok ? '' : init.reason)

    // `/goal <文本>`：建目标 + 落会话日志 + 投一轮（模型请求会连不上，不影响我们要的证据）。
    first.sendFrame({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/query',
      params: { sessionId: 'resume-s1', contentBlocks: [{ type: 'text', text: '/goal 跨进程恢复验证' }] },
    })
    const query = await awaitResponse(first, 2, '第一个进程 /goal')
    check(
      '/goal 被当成命令接受',
      query.ok && query.frame?.result?.kind === 'command',
      clip(JSON.stringify(query.ok ? query.frame : query.reason)),
    )

    // 绑定文件与会话日志都是异步写的：等日志里真的出现 goal 状态再收工。
    const binding = await (async () => {
      let hit = null
      await waitUntil(() => {
        const store = readStore()
        const found = store?.bindings?.find((item) => item.sessionId === 'resume-s1')
        if (found === undefined) return false
        try {
          if (!readFileSync(found.filePath, 'utf8').includes('"id":"goal"')) return false
        } catch {
          return false
        }
        hit = found
        return true
      }, 10_000)
      return hit
    })()
    check('绑定与 goal 状态落盘（sdk-sessions.json + 会话日志）', binding !== null, clip(JSON.stringify(readStore())))

    first.sendFrame({ jsonrpc: '2.0', id: 3, method: 'shutdown', params: {} })
    await awaitResponse(first, 3, '第一个进程 shutdown')
    const exited = await awaitExit(first)
    check('第一个进程正常退出（码 0）', exited.ok && exited.value.code === 0, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))
  } catch (error) {
    check(`跨进程 resume 前半段意外中断：${error instanceof Error ? error.message : String(error)}`, false)
  } finally {
    await first.dispose()
  }

  // 手工塞一条失效绑定：新进程读映射时应当顺手清掉（不然文件会无限长）。
  const storeBefore = readStore()
  if (storeBefore !== null) {
    storeBefore.bindings = [
      ...storeBefore.bindings,
      { sessionId: 'ghost-session', filePath: join(tempRoot, 'ghost.jsonl') },
    ]
    writeFileSync(storeFile, `${JSON.stringify(storeBefore, null, 2)}\n`, 'utf8')
  }

  const second = await startBridge({ timeoutMs: WAIT_MS, dscHome })
  try {
    second.sendFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { cwd: root, provider: TEST_PROVIDER, model: TEST_MODEL },
    })
    const init = await awaitResponse(second, 1, '第二个进程 initialize')
    check('第二个进程 initialize 有应答', init.ok, init.ok ? '' : init.reason)

    second.sendFrame({ jsonrpc: '2.0', id: 2, method: 'session/resume', params: { sessionId: 'resume-s1' } })
    const resumed = await awaitResponse(second, 2, '第二个进程 session/resume')
    check(
      '新进程按落盘映射 resume 成功（不再 -32602）',
      resumed.ok && JSON.stringify(resumed.frame?.result) === '{}',
      clip(JSON.stringify(resumed.ok ? resumed.frame : resumed.reason)),
    )

    second.sendFrame({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/query',
      params: { sessionId: 'resume-s1', contentBlocks: [{ type: 'text', text: '/goal' }] },
    })
    const goalShow = await awaitResponse(second, 3, '新进程 /goal')
    check(
      '恢复出来的会话里目标还在（/goal 显示原目标）',
      goalShow.ok && String(goalShow.frame?.result?.execution?.result?.text ?? '').includes('跨进程恢复验证'),
      clip(JSON.stringify(goalShow.ok ? goalShow.frame?.result : goalShow.reason)),
    )

    const pruned = readStore()
    check(
      '读映射时清掉了失效绑定（ghost-session 不在文件里）',
      pruned !== null && !pruned.bindings.some((item) => item.sessionId === 'ghost-session'),
      clip(JSON.stringify(pruned)),
    )

    second.sendFrame({ jsonrpc: '2.0', id: 4, method: 'shutdown', params: {} })
    await awaitResponse(second, 4, '第二个进程 shutdown')
    const exited = await awaitExit(second)
    check('第二个进程正常退出（码 0）', exited.ok && exited.value.code === 0, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))
  } catch (error) {
    check(`跨进程 resume 后半段意外中断：${error instanceof Error ? error.message : String(error)}`, false)
  } finally {
    await second.dispose()
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch {
      // 临时目录删不掉不影响结论
    }
  }
}

// ── 5. 真机：官方 DeepSeekHarness.run() 必须真的返回 ─────────────────────────

/**
 * 找 API key：先环境变量，再 `$DSH_HOME/.credentials.yaml` 的 `DEEPSEEK_API_KEY:` 行。
 *
 * 与 `scripts/dsh-sdk-eval/run.mjs:85-96` 同一套口径。**绝不打印 key**。
 *
 * @returns {string | null} key；没有返回 null。
 */
function findApiKey() {
  const fromEnv = process.env['DEEPSEEK_API_KEY']
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  const dshHome = process.env['DSH_HOME'] ?? join(homedir(), '.dsh')
  for (const file of [join(dshHome, '.credentials.yaml'), join(homedir(), '.dsc', 'credentials.yaml')]) {
    if (!existsSync(file)) continue
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = /^\s*DEEPSEEK_API_KEY:\s*(.+)$/.exec(line)
      if (match !== null) return match[1].trim().replace(/^['"]|['"]$/g, '')
    }
  }
  return null
}

/**
 * 给一个 Promise 加超时（`run()` 自己不带超时：回执收不到就会一直等）。
 *
 * @param {Promise<unknown>} promise 目标。
 * @param {number} ms 上限。
 * @param {string} label 超时消息。
 * @returns {Promise<unknown>} 结果或超时抛错。
 */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超过 ${String(ms / 1000)} s 没返回`)), ms)),
  ])
}

console.log('\n[5] 真机：DeepSeekHarness.run() 能不能真的返回')
{
  const apiKey = findApiKey()
  if (apiKey === null) {
    // 没有 key 不算失败：这一节验的是真模型交互，环境不满足就按 SKIP 报出来。
    console.log('  SKIP  没有 DEEPSEEK_API_KEY（环境变量或 $DSH_HOME/.credentials.yaml）：真机一轮跳过')
  } else {
    const model = process.env['DSH_SDK_LIVE_MODEL'] ?? 'deepseek-chat'
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsc-sdk-bridge-live-'))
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
        `  model: ${model}`,
        'providers:',
        '  deepseek:',
        '    displayName: DeepSeek',
        '    baseURL: https://api.deepseek.com',
        '    apiKeyEnv: DEEPSEEK_API_KEY',
        '    models:',
        `      - id: ${model}`,
        '        name: DeepSeek Chat',
        '        contextWindow: 64000',
        '        maxTokens: 8000',
        '',
      ].join('\n'),
      'utf8',
    )
    // 这轮只读一个词、不跑工具，但把审批放宽成 full-access 免得弹卡打扰。
    writeFileSync(join(dsc, 'settings.json'), `${JSON.stringify({ defaultPolicy: 'full-access' })}\n`, 'utf8')

    /** 官方高层客户端；`run()` 靠 `agent/inbox/spliced` 回执 + `assistant/message` 收尾。 */
    let harness = null
    try {
      const { DeepSeekHarness } = await import('@deepseek-ai/dsh-sdk-client')
      harness = new DeepSeekHarness({
        launch: {
          command: process.execPath,
          args: [join(root, 'bin', 'numa-sdk.cjs')],
          cwd: work,
          env: { ...process.env, HOME: home, USERPROFILE: home, DSC_HOME: dsc, DEEPSEEK_API_KEY: apiKey },
        },
        cwd: work,
        provider: 'deepseek',
        model,
      })
      const result = await withTimeout(harness.run('回复两个字：收到'), 300_000, 'DeepSeekHarness.run()')
      // 留一行现场：finalResponse 是模型输出，不是凭据，可以贴。
      console.log(`  真机 finalResponse：${clip(JSON.stringify(result?.finalResponse), 200)}`)
      check('run() 真的返回了（没有挂在等入队回执）', result !== null && typeof result === 'object')
      check(
        'finalResponse 是模型真实回复（非空）',
        typeof result?.finalResponse === 'string' && result.finalResponse.trim() !== '',
        clip(JSON.stringify(result?.finalResponse)),
      )
      check(
        'finalResponse 里含「收到」',
        typeof result?.finalResponse === 'string' && result.finalResponse.includes('收到'),
        clip(JSON.stringify(result?.finalResponse)),
      )
      check(
        '事件流里有规范的 assistant/message',
        Array.isArray(result?.events) && result.events.some((event) => event?.type === 'assistant/message'),
        clip(JSON.stringify(result?.events?.map((event) => event?.type))),
      )
    } catch (error) {
      check(`真机 run() 失败：${error instanceof Error ? error.message : String(error)}`, false)
    } finally {
      if (harness !== null) {
        try {
          await withTimeout(harness.close(), 30_000, 'harness.close()')
        } catch {
          // 收尾失败不影响上面的结论
        }
      }
      try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // 临时目录删不掉不影响结论
      }
    }
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\n${String(pass)} PASS / ${String(fail)} FAIL（${seconds}s）`)
process.exit(fail === 0 ? 0 : 1)
