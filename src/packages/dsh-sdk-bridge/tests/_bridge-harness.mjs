/**
 * DSH SDK 协议桥的黑盒测试工具：起进程、按行喂帧、按 id 等响应。
 *
 * 为什么单独一份：包级测试（`tests/protocol.test.mjs`）与仓库探针
 * （`scripts/dsh-sdk-bridge-test.mjs`）验的是同一套协议契约，两边各写一份
 * 「spawn / 分行 / 超时 / 清理」迟早会漂移。这里只放**怎么跟进程说话**，
 * 断言留在两边的用例里。
 *
 * 黑盒口径：只认 `bin/numa-sdk.cjs` 这个入口与 newline-delimited JSON 这一层，
 * 不读 `index.ts`，也不假设实现内部结构。
 *
 * 两个约束值得写下来：
 *   1. **等待必须按 id**。协议允许多条请求的响应乱序回来，按发送顺序取行会误判。
 *   2. **只支持一个等待者**。用例是串行写的，同时挂两个 `waitForResponse` 会
 *      互相把唤醒信号吃掉；要并发等就自己 `Promise.all` 外面套一层即可。
 *
 * @module @pneuma/dsh-sdk-bridge/tests/harness
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 测试用的假模型端点名（写进临时 `DSC_HOME/config.yaml`）。
 *
 * 为什么要写这份配置：`initialize` 现在会**校验并落实** provider / model
 * （`handlers.ts` 的 `applyInitializeParams`），临时 HOME 里没有 providers 的话
 * 每次握手都会被判成「端点不存在」。名字取成一眼看得出是测试用的，避免和真配置混。
 */
export const TEST_PROVIDER = 'dsh-sdk-bridge-test'

/** 测试用的假模型名（同上）。 */
export const TEST_MODEL = 'blackbox'

/** 临时 `DSC_HOME/config.yaml` 的内容：一个指向本机不可达地址的端点，不发请求。 */
const TEST_CONFIG_YAML = [
  'default:',
  `  provider: ${TEST_PROVIDER}`,
  `  model: ${TEST_MODEL}`,
  'providers:',
  `  ${TEST_PROVIDER}:`,
  '    displayName: DSH SDK Bridge 测试端点',
  '    baseURL: http://127.0.0.1:1/v1',
  '    apiKeyEnv: DSH_SDK_BRIDGE_TEST_KEY',
  '    models:',
  `      - id: ${TEST_MODEL}`,
  '        name: Blackbox',
  '        contextWindow: 64000',
  '        maxTokens: 1024',
  '',
].join('\n')

/** 提示里贴的帧/日志最多这么长，免得超时消息刷爆终端。 */
function clip(text, max = 400) {
  const oneLine = String(text).split('\n').join(' ⏎ ')
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}

/**
 * 仓库根：从本文件往上找，直到看见 `bin/numa-sdk.cjs`。
 *
 * 不按固定层数算——测试工具在 `src/packages/<id>/tests/` 下，未来搬位置时
 * 硬编码的 `../../../../` 会静默指错地方。找不到就直接抛，不猜。
 *
 * @returns {string} 仓库根绝对路径。
 */
export function repoRoot() {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, 'bin', 'numa-sdk.cjs'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`找不到仓库根：从 ${fileURLToPath(import.meta.url)} 往上都没有 bin/numa-sdk.cjs`)
}

/** 一个响应帧（有 `result` 或 `error`）。 */
export function isReplyFrame(value) {
  return value !== null && typeof value === 'object' && ('result' in value || 'error' in value)
}

/** 一个通知帧（有 `method` 且没有 `id`）。 */
export function isNotificationFrame(value) {
  return value !== null && typeof value === 'object' && typeof value.method === 'string' && !('id' in value)
}

/** 一行 stdout 解析成 JSON 的结果；坏行不抛，交给断言判。 */
export function parseJsonLine(raw) {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 起一个 bridge 进程，并把 stdin/stdout 包成「发一帧、等一帧」的小接口。
 *
 * @param {{ timeoutMs?: number, dscHome?: string }} [options] 单次等待的缺省上限；必须远大于启动耗时
 *   （进程要挂 82 个插件包，实测约 1.5 s，这里缺省给 30 s）。
 *   `dscHome`：复用一份现成的 `DSC_HOME`（跨进程 resume 用例要两个进程看同一份
 *   `sdk-sessions.json` 与会话日志）。给了就不新建临时 HOME，`dispose()` 也不删它
 *   —— 清理由调用方负责。
 * @returns {Promise<object>} 见下方注释里的方法说明。
 */
export async function startBridge(options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000
  const root = repoRoot()
  const entry = join(root, 'bin', 'numa-sdk.cjs')

  // 临时 DSC_HOME：不碰开发者真实的 ~/.dsc，也不让测试随本机配置变化。
  // 里面必须有 config.yaml：initialize 会校验 provider / model 是否真的存在。
  const sharedDscHome = typeof options.dscHome === 'string' && options.dscHome !== ''
  const home = sharedDscHome ? null : mkdtempSync(join(tmpdir(), 'dsc-sdk-bridge-home-'))
  const dscHome = sharedDscHome ? options.dscHome : join(home, '.dsc')
  mkdirSync(dscHome, { recursive: true })
  // 共享 DSC_HOME 时第二个进程不再覆盖配置（配置只要存在就够）。
  if (!existsSync(join(dscHome, 'config.yaml'))) {
    writeFileSync(join(dscHome, 'config.yaml'), TEST_CONFIG_YAML, 'utf8')
  }
  const child = spawn(process.execPath, [entry], {
    cwd: root,
    // `apiKeyEnv` 指向的变量必须有值：`toProvider`（`core/config.ts:390-391`）在没有 key
    // 时直接丢掉这个端点，配置就变成空的。值只用于读配置，测试不发任何请求。
    env: {
      ...process.env,
      DSC_HOME: dscHome,
      DSH_SDK_BRIDGE_TEST_KEY: 'dsh-sdk-bridge-test-key',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  /** @type {{ raw: string, at: number, frame: { ok: boolean, value?: any, error?: string } }[]} */
  const lines = []
  const stderr = []
  let tail = ''
  /** @type {{ code: number | null, signal: string | null, at: number } | null} */
  let exit = null
  let wake = null

  function bump() {
    const fn = wake
    if (fn !== null) {
      wake = null
      fn()
    }
  }

  /** 等一个新事件（新行或进程退出），最多 ms 毫秒。 */
  function nextEvent(ms) {
    return new Promise((done) => {
      const timer = setTimeout(() => {
        wake = null
        done()
      }, Math.max(1, ms))
      wake = () => {
        clearTimeout(timer)
        done()
      }
    })
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    tail += chunk
    for (;;) {
      const at = tail.indexOf('\n')
      if (at < 0) break
      const raw = tail.slice(0, at)
      tail = tail.slice(at + 1)
      lines.push({ raw, at: Date.now(), frame: parseJsonLine(raw) })
    }
    bump()
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr.push(chunk)
    bump()
  })

  child.on('exit', (code, signal) => {
    exit = { code, signal, at: Date.now() }
    bump()
  })
  child.on('error', (error) => {
    stderr.push(`[spawn] ${error instanceof Error ? error.message : String(error)}\n`)
    bump()
  })
  // 进程退出后再写 stdin 会 EPIPE：吞掉，让用例按「没等到响应」失败，
  // 而不是被一个未处理的流错误直接打断整轮测试。
  child.stdin.on('error', () => {})

  function stderrText() {
    return stderr.join('')
  }

  function describe() {
    const received = lines.length === 0 ? '（无）' : lines.map((entry) => entry.raw).join(' | ')
    const err = stderrText().trim()
    return `已收到 ${String(lines.length)} 行：${clip(received)}；stderr：${clip(err) || '（空）'}`
  }

  function rawLines() {
    return lines.map((entry) => entry.raw)
  }

  function write(text) {
    if (exit !== null) {
      throw new Error(`进程已退出（code=${String(exit.code)}，signal=${String(exit.signal)}），无法再写 stdin：${clip(text, 120)}。${describe()}`)
    }
    child.stdin.write(text)
  }

  /**
   * 等一条满足谓词的响应帧。
   *
   * @param {(value: any) => boolean} predicate 判帧。
   * @param {{ timeout?: number, label?: string }} [options] 超时与报错里的名字。
   * @returns {Promise<{ raw: string, at: number, value: any }>}
   */
  async function waitForLine(predicate, options = {}) {
    const timeout = options.timeout ?? timeoutMs
    const label = options.label ?? '响应'
    const startedAt = Date.now()
    for (;;) {
      const hit = lines.find((entry) => entry.frame.ok && predicate(entry.frame.value))
      if (hit !== undefined) return { raw: hit.raw, at: hit.at, value: hit.frame.value }
      if (exit !== null) {
        throw new Error(
          `${label}：进程已退出（code=${String(exit.code)}，signal=${String(exit.signal)}）却没等到期望的帧。${describe()}`,
        )
      }
      const left = timeout - (Date.now() - startedAt)
      if (left <= 0) throw new Error(`${label}：${String(timeout)}ms 内没等到期望的帧。${describe()}`)
      await nextEvent(Math.min(200, left))
    }
  }

  /**
   * 等指定 id 的响应。
   *
   * @param {number} id 请求 id。
   * @param {{ timeout?: number, label?: string }} [options]
   */
  async function waitForResponse(id, options = {}) {
    return waitForLine((value) => value !== null && typeof value === 'object' && value.id === id, {
      label: `id=${String(id)} 的响应`,
      ...options,
    })
  }

  /** 等进程退出，超时抛错（报错里带当前已收到的帧）。 */
  async function waitExit(ms = timeoutMs) {
    const startedAt = Date.now()
    while (exit === null) {
      const left = ms - (Date.now() - startedAt)
      if (left <= 0) throw new Error(`进程 ${String(ms)}ms 内没有退出。${describe()}`)
      await nextEvent(Math.min(200, left))
    }
    return exit
  }

  /** 固定等待：给「不该出现的响应」留足冒头时间。 */
  function settle(ms) {
    return new Promise((done) => setTimeout(done, ms))
  }

  /**
   * 收尾：先关 stdin，必要时 kill，最后删临时 HOME。
   *
   * 幂等；即使前面用例抛错也会被 `finally` 调到，所以不会留孤儿进程。
   */
  async function dispose() {
    try {
      child.stdin.end()
    } catch {
      // stdin 已经关了
    }
    if (exit === null) {
      try {
        child.kill()
      } catch {
        // 进程可能刚好自己退出
      }
      const deadline = Date.now() + 3_000
      while (exit === null && Date.now() < deadline) await nextEvent(deadline - Date.now() + 1)
    }
    if (exit === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // 同上
      }
      const deadline = Date.now() + 3_000
      while (exit === null && Date.now() < deadline) await nextEvent(deadline - Date.now() + 1)
    }
    if (home !== null && options.keepHome !== true) {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // 临时目录删不掉不影响测试结论
      }
    }
  }

  return {
    child,
    root,
    /** 已经收到的行（含解析结果）。 */
    lines,
    rawLines,
    stderrText,
    /** stdout 里还没等到换行符的尾巴；正常收尾时应为空。 */
    pendingTail: () => tail,
    isAlive: () => exit === null,
    exitInfo: () => exit,
    /** 原样写一段文本（不加换行），用来造「末行无换行」这类帧。 */
    sendRaw: (text) => write(text),
    /** 写一帧并补上换行符。 */
    sendFrame: (frame) => write(`${JSON.stringify(frame)}\n`),
    endStdin: () => {
      child.stdin.end()
    },
    waitForResponse,
    waitForLine,
    waitExit,
    settle,
    dispose,
  }
}
