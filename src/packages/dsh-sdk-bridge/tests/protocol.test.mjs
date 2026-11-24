/**
 * @pneuma/dsh-sdk-bridge 的包级黑盒测试：只按协议规格断言，不读实现。
 *
 * 钉住这些线（每条都对应一次真会出事的回归）：
 *   1. `initialize` 往返：`result.serverInfo.name` 逐字为 `deepseek-harness-sdk-runtime`，版本 `0.0.1`；
 *   2. 未知方法回 `error.code === -32601`，且消息非空；
 *   3. 没有 id 的帧（通知）不产生任何响应；
 *   4. 坏 JSON 行被忽略，进程不崩，后续请求照常应答；
 *   5. 最后一行没有换行符，也按完整帧处理；
 *   6. stdin 关闭（EOF）进程退出码 0；
 *   7. stdout 纯净：每一行都能 `JSON.parse`，且都是协议帧（响应或通知）。
 *
 * `shutdown` 用独立进程验：`result` 是 `{}`，随后退出码 0。
 *
 * 为什么用脚本式断言而不是 `node:test`：`scripts/package-tests.mjs` 以
 * `node <file>` 起进程、按退出码判定，并在末尾读一行 `通过 N` 计断言数；
 * 脚本式写法在这两套调用下行为一致，也方便把「进程没起来」记成一条 FAIL
 * 而不是整轮异常。
 *
 * 不依赖网络、API key、真实 `~/.dsc`：子进程的 `DSC_HOME` 指向临时目录。
 *
 * 运行：
 *   node src/packages/dsh-sdk-bridge/tests/protocol.test.mjs
 *   node --test src/packages/dsh-sdk-bridge/tests/protocol.test.mjs
 *
 * @module @pneuma/dsh-sdk-bridge/tests/protocol
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  isNotificationFrame,
  isReplyFrame,
  parseJsonLine,
  repoRoot,
  startBridge,
} from './_bridge-harness.mjs'

/** 单次等待上限：进程要挂 82 个插件包，30 s 是下限而不是宽裕值。 */
const WAIT_MS = 30_000

const root = repoRoot()

const startedAt = Date.now()

let total = 0
let passed = 0
let failed = 0

/**
 * 记一条断言。不抛错，让后面的用例继续跑完，FAIL 才看得全。
 *
 * @param {string} name 断言名（一句话说清「该发生什么」）。
 * @param {boolean} ok 成立与否。
 * @param {string} [detail] 失败时的现场。
 */
function check(name, ok, detail = '') {
  total += 1
  if (ok) {
    passed += 1
    console.log(`  PASS  ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL  ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

/** 提示里贴现场用，别把整轮输出刷爆。 */
function clip(text, max = 320) {
  const oneLine = String(text).split('\n').join(' ⏎ ')
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}

/** 等一个响应，把「没等到/进程先退」折成结果，而不是抛断整轮。 */
async function awaitResponse(bridge, id, label) {
  try {
    return { ok: true, frame: (await bridge.waitForResponse(id, { timeout: WAIT_MS, label })).value }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** 等进程退出，超时也折成结果。 */
async function awaitExit(bridge) {
  try {
    return { ok: true, value: await bridge.waitExit(WAIT_MS) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** `{}`：空对象，不是 null、不是数组。 */
function isEmptyObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0
}

console.log('@pneuma/dsh-sdk-bridge 包级测试：DSH SDK 协议黑盒')
console.log(`  仓库根 ${root}`)

// 产物前置：bin/numa-sdk.cjs 只是 shim，真正的入口是编译产物 lib/dsh-sdk.js。
check(
  '构建产物 lib/dsh-sdk.js 在（缺了先跑 pnpm run build）',
  existsSync(join(root, 'lib', 'dsh-sdk.js')),
  join(root, 'lib', 'dsh-sdk.js'),
)

// ── 1. 主流程：initialize / 未知方法 / 通知 / 坏 JSON / 末行无换行 / EOF ──────

console.log('\n[1] 主流程：一次进程里把边界全走一遍')
{
  const bridge = await startBridge({ timeoutMs: WAIT_MS })
  try {
    // 三条先埋进去：坏 JSON 行、无 id 通知、正常的 initialize。
    // 它们挤在同一条 stdin 流里，正好验「坏帧与通知不会污染后面的请求」。
    bridge.sendRaw('{"jsonrpc":"2.0","id":99,"method":"initialize"\n')
    bridge.sendFrame({ jsonrpc: '2.0', method: 'session/status', params: { state: 'idle' } })
    bridge.sendFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { cwd: root, provider: 'dsh-sdk-bridge-test', model: 'blackbox' },
    })

    const init = await awaitResponse(bridge, 1, 'initialize')
    check('initialize 收到同 id 的响应', init.ok, init.ok ? '' : init.reason)
    const payload = init.ok ? init.frame : undefined
    check('响应帧带 jsonrpc:"2.0"', payload?.jsonrpc === '2.0', clip(JSON.stringify(payload)))
    const info = payload?.result?.serverInfo
    check(
      'serverInfo.name 逐字一致',
      info?.name === 'deepseek-harness-sdk-runtime',
      `实际：${clip(JSON.stringify(info))}`,
    )
    check('serverInfo.version 是 0.0.1', info?.version === '0.0.1', `实际：${clip(JSON.stringify(info))}`)
    check('initialize 响应不带 error 字段', payload !== undefined && !('error' in payload), clip(JSON.stringify(payload)))

    // 未知方法：必须按 JSON-RPC 的 method-not-found 回。
    bridge.sendFrame({ jsonrpc: '2.0', id: 2, method: 'foo/bar', params: {} })
    const unknown = await awaitResponse(bridge, 2, '未知方法')
    check('未知方法收到响应', unknown.ok, unknown.ok ? '' : unknown.reason)
    check(
      '未知方法 error.code === -32601',
      unknown.ok && unknown.frame?.error?.code === -32601,
      clip(JSON.stringify(unknown.ok ? unknown.frame : unknown.reason)),
    )
    check(
      '未知方法 error.message 是非空字符串',
      unknown.ok && typeof unknown.frame?.error?.message === 'string' && unknown.frame.error.message !== '',
      clip(JSON.stringify(unknown.ok ? unknown.frame : unknown.reason)),
    )
    check(
      '未知方法响应不带 result（不能拿成功帧糊过去）',
      unknown.ok && unknown.frame !== undefined && !('result' in unknown.frame),
      clip(JSON.stringify(unknown.ok ? unknown.frame : unknown.reason)),
    )

    // 给「本不该出现的响应」留出冒头时间，再做缺席断言。
    await bridge.settle(600)

    const bogusReplies = bridge.lines.filter(
      (entry) => entry.frame.ok && isReplyFrame(entry.frame.value) && !Number.isInteger(entry.frame.value.id),
    )
    check(
      '通知（没有 id 的帧）不产生任何响应行',
      bogusReplies.length === 0,
      clip(JSON.stringify(bogusReplies.map((entry) => entry.raw))),
    )
    check(
      '坏 JSON 行不产生响应（没有 id 99 的帧）',
      !bridge.lines.some((entry) => entry.frame.ok && entry.frame.value?.id === 99),
      clip(JSON.stringify(bridge.rawLines())),
    )
    check('坏 JSON 之后进程仍存活（没被一行坏帧打崩）', bridge.isAlive())

    // 末行无换行：写完整 JSON 但不写 \n，随后立刻 EOF。
    // 这一帧必须是「最后一个字节」，否则它只是半行缓冲，验不到规格。
    bridge.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'foo/bar', params: {} }))
    bridge.endStdin()

    const tailFrame = await awaitResponse(bridge, 3, '末行无换行帧')
    check('末行没有换行符，也被当作完整帧处理', tailFrame.ok, tailFrame.ok ? '' : tailFrame.reason)
    check(
      '末行帧的内容正确（仍是 -32601）',
      tailFrame.ok && tailFrame.frame?.error?.code === -32601,
      clip(JSON.stringify(tailFrame.ok ? tailFrame.frame : tailFrame.reason)),
    )

    const exited = await awaitExit(bridge)
    check('stdin 关闭（EOF）后退出码是 0', exited.ok && exited.value.code === 0, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))
    check('EOF 退出不是被信号杀掉的', exited.ok && exited.value.signal === null, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))

    // stdout 纯净：整轮收到的每一行都得是协议帧。
    const raw = bridge.rawLines()
    const parsed = raw.map((line) => parseJsonLine(line))
    check('stdout 每一行都能 JSON.parse', raw.length > 0 && parsed.every((item) => item.ok), clip(JSON.stringify(raw)))
    check(
      'stdout 每一行都是协议帧（响应或通知）',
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

// ── 2. shutdown：result 是 {}，随后退出码 0 ───────────────────────────────────

console.log('\n[2] shutdown：回空对象后干净退出')
{
  const bridge = await startBridge({ timeoutMs: WAIT_MS })
  try {
    bridge.sendFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { cwd: root, provider: 'dsh-sdk-bridge-test', model: 'blackbox' },
    })
    const init = await awaitResponse(bridge, 1, 'initialize')
    check('shutdown 场景：initialize 先应答（否则 shutdown 无从谈起）', init.ok, init.ok ? '' : init.reason)

    bridge.sendFrame({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: {} })
    const bye = await awaitResponse(bridge, 2, 'shutdown')
    check('shutdown 收到同 id 的响应', bye.ok, bye.ok ? '' : bye.reason)
    check(
      'shutdown result 是空对象 {}',
      bye.ok && isEmptyObject(bye.frame?.result),
      clip(JSON.stringify(bye.ok ? bye.frame : bye.reason)),
    )
    check(
      'shutdown 响应不带 error',
      bye.ok && bye.frame !== undefined && !('error' in bye.frame),
      clip(JSON.stringify(bye.ok ? bye.frame : bye.reason)),
    )

    const exited = await awaitExit(bridge)
    check('shutdown 后退出码是 0', exited.ok && exited.value.code === 0, clip(JSON.stringify(exited.ok ? exited.value : exited.reason)))
    check(
      'shutdown 退出不是被信号杀掉的',
      exited.ok && exited.value.signal === null,
      clip(JSON.stringify(exited.ok ? exited.value : exited.reason)),
    )
  } catch (error) {
    check(`shutdown 场景意外中断：${error instanceof Error ? error.message : String(error)}`, false)
  } finally {
    await bridge.dispose()
  }
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(`\n通过 ${String(passed)}，失败 ${String(failed)}（共 ${String(total)} 条断言，${seconds}s）`)
process.exit(failed === 0 ? 0 : 1)
