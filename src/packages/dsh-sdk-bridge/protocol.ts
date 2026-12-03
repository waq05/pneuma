/**
 * dsh-sdk-bridge 的传输层：stdin 收行、stdout 发帧、退出前把 stdout 冲干净。
 *
 * 这一层只认「每行一个 JSON-RPC 2.0 帧」这个形状，**不认任何方法名**：分行、坏帧
 * 丢弃、通知不回复、按 id 回响应都在这里；`initialize` 还是 `session/query` 由
 * `handlers.ts` 决定。这么切是为了下一批加方法时不用再碰 stdin/stdout 这摊事。
 *
 * 两个方向都在这里：客户端发来的请求按 method 交出去（`onRequest`），本层自己发出去
 * 的反向请求（`request`，审批 / 提问）按 id 在 `handleFrame` 里认领响应。
 *
 * 分行与 EOF 的写法照抄 host-stdio 的 stdioTransport（`host-stdio/index.ts:134-182`）：
 * 自己攒 buffer、按 '\n' 切、半行留到下一个数据块。差别只有一处：那边丢掉残行，
 * 这边 EOF 时会把残行当完整帧补处理（很多 SDK 最后一行不带换行符）。
 *
 * 不用 readline 的理由：readline 同样在 EOF 时吐出残行，但它会接管 stdin 的编码与
 * pause 行为，清理时更难还原；而且 host-stdio 已经是这套写法，两种传输抄两套更容易分叉。
 *
 * @module @pneuma/dsh-sdk-bridge/protocol
 */

/** JSON-RPC 版本号，DSH SDK 只认 2.0。 */
const JSONRPC_VERSION = '2.0'

/** 退出前等 stdout 排空的上限（毫秒）；超时就照退，宁可少半帧也不挂死。 */
const EXIT_FLUSH_TIMEOUT_MS = 200

/**
 * 反向请求 id 的起始号段。
 *
 * 客户端发来的 id 通常从 1 开始、量级是几百；这里从 100 万起，两边号段不重叠，
 * 所以「这个 id 是不是我发出去的」只看 pending 表就够，不需要再记客户端用过哪些 id。
 */
const REQUEST_ID_BASE = 1_000_000

/**
 * 反向请求等客户端回应的上限（毫秒）。
 *
 * 审批卡与提问卡本来就会等到用户点（可能几分钟），所以给 5 分钟而不是几秒；
 * 超时只是兜底：宁可让发起方拿到一条错误，也不让 Promise 永挂。
 */
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000

/**
 * 一帧合法请求：有字符串 method、id 不为 null/undefined（那是通知）。
 *
 * `id` 保持 unknown：JSON-RPC 2.0 允许 string 或 number，且这里只原样带回，
 * 校验 id 类型不是传输层的活。
 */
export interface RequestFrame {
  method: string
  id: unknown
  params: unknown
}

/** 建传输层的参数。 */
export interface TransportOptions {
  /** 收到一帧合法请求时调用；返回值不等待（处理方法自己负责异步与回收）。 */
  onRequest(frame: RequestFrame): void
  /**
   * 退出前的收尾动作（本批用来 `ctx.agent.interrupt()`，让在跑的回合以 aborted 落地）。
   *
   * 在冲 stdout 之前调用；同步实现（`interrupt()` 就是同步的）就不会拖慢退出。
   * 返回 Promise 时先等它落地再冲，异常一律吞掉并写 stderr——收尾失败不能变成「不退」。
   */
  beforeExit?(): Promise<void> | void
  /** 收端；缺省 `process.stdin`。测试可注入假流。 */
  stdin?: NodeJS.ReadStream
  /** 发端；缺省 `process.stdout`。 */
  stdout?: NodeJS.WriteStream
}

/** 传输层对外的手面：发帧、回响应、发反向请求、请求退出、清理。 */
export interface Transport {
  /** 写一帧。stdout 被协议独占，任何调试输出都必须走 stderr。 */
  send(frame: unknown): void
  /** 回成功响应。`id` 原样带回（JSON-RPC 2.0 允许 string 或 number）。 */
  replyResult(id: unknown, result: unknown): void
  /** 回错误响应。 */
  replyError(id: unknown, code: number, message: string): void
  /**
   * 向客户端发一条**请求**并等同 id 的响应（审批 / 提问这类反向调用）。
   *
   * id 用本层自己的单调递增号段（`REQUEST_ID_BASE` 起），与客户端发来的 id 不撞。
   * 客户端回 `result` 时 resolve 那个值，回 `error` 或超时则 reject。
   */
  request(method: string, params: unknown): Promise<unknown>
  /**
   * 冲干净 stdout 再退 0。
   *
   * `process.exit()` 会砍掉还排在管道里的写，而 shutdown 的响应正好是「写完马上退」，
   * 所以先排一次空写：它的回调在已排队的数据都写完之后才触发。下游把 stdout 关掉时
   * 回调可能永远不来，因此另压一个 unref 的兜底定时器，保证不挂死。
   */
  shutdownWhenFlushed(): void
  /** 摘掉 stdin 监听、撤掉待定的退出；插件热停用或进程收尾时调。 */
  dispose(): void
}

/**
 * 把客户端回的 `error` 拼成一句人话（JSON-RPC 2.0 允许对象或字符串）。
 *
 * @param error - 响应帧里的 `error` 字段。
 * @returns 带 code 的描述；形状不认识时退回 JSON.stringify 或 String。
 */
function describeError(error: unknown): string {
  if (error === null || typeof error !== 'object') return String(error)
  const record = error as Record<string, unknown>
  const code = typeof record.code === 'number' ? `code=${String(record.code)} ` : ''
  const message = typeof record.message === 'string' ? record.message : JSON.stringify(error)
  return `${code}${message}`
}

/**
 * 建一个传输层，并当场接管 stdin。
 *
 * @param options - 请求回调、退出前收尾与可替换的输入/输出流。
 * @returns 发帧、回响应、发反向请求、退出与清理。
 */
export function createTransport(options: TransportOptions): Transport {
  const input = options.stdin ?? process.stdin
  const output = options.stdout ?? process.stdout

  /** 半行缓冲：一行可能被切成几块，也可能几行挤在同一块里。 */
  let buffer = ''

  /** 已经收摊（shutdown 或 EOF）：之后的帧不再处理，避免退出途中又往 stdout 写。 */
  let stopped = false

  /** 已请求退出（stdout 还没排空）。dispose 据此撤销这次退出。 */
  let exitRequested = false

  /** 退出兜底定时器：清理时必须撤掉，否则插件热停用 200ms 后进程自己退出。 */
  let exitTimer: NodeJS.Timeout | null = null

  const send = (frame: unknown): void => {
    output.write(`${JSON.stringify(frame)}\n`)
  }

  const replyResult = (id: unknown, result: unknown): void => {
    send({ jsonrpc: JSONRPC_VERSION, id, result })
  }

  const replyError = (id: unknown, code: number, message: string): void => {
    send({ jsonrpc: JSONRPC_VERSION, id, error: { code, message } })
  }

  /** 一条还等着客户端回应的反向请求。 */
  interface PendingRequest {
    resolve(value: unknown): void
    reject(reason: Error): void
    /** 超时兜底；settle 与 dispose 都要撤掉它。 */
    timer: NodeJS.Timeout
  }

  /** 发出去还没回来的反向请求，按本层自己发的 id 索引。 */
  const pending = new Map<number, PendingRequest>()

  /** 下一个反向请求 id。只增不减：响应回来时能一眼看出这是本层的号段。 */
  let nextRequestId = REQUEST_ID_BASE

  /** 退出途中被撤掉（dispose）别再发新请求，发了也没人答。 */
  let disposed = false

  /**
   * 把一条还挂着的反向请求以错误收掉。
   *
   * 退出 / 卸载时必须做：调用方（审批卡、提问卡）的 Promise 不能永挂。
   */
  const rejectPending = (reason: string): void => {
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`${reason}（id=${String(id)}）`))
    }
    pending.clear()
  }

  /**
   * 发一条反向请求并等同 id 的响应。
   *
   * 帧形状与客户端发来的一样（`jsonrpc` + `id` + `method` + `params`），只是 id 来自
   * 本层的号段。响应到达时由 `handleFrame` 按 id 找到这里挂的 waiter。
   */
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (disposed || stopped) {
      return Promise.reject(new Error(`bridge 正在退出，反向请求 ${method} 发不出去`))
    }
    const id = nextRequestId
    nextRequestId += 1
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`反向请求 ${method} 超时：${String(REQUEST_TIMEOUT_MS / 60_000)} 分钟内客户端没回应（id=${String(id)}）`))
      }, REQUEST_TIMEOUT_MS)
      // 不让一个没人答的卡把进程钉住 5 分钟；真正等答案的是 agent 那一边的句柄。
      timer.unref()
      pending.set(id, { resolve, reject, timer })
      try {
        send({ jsonrpc: JSONRPC_VERSION, id, method, params })
      } catch (error) {
        clearTimeout(timer)
        pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /**
   * 一帧没有 method 的帧：如果 id 是本层发出去的，就当成响应把 waiter 结算掉。
   *
   * 为什么必须按 id 找而不是「收到就算答完」：客户端可能同时挂多张卡，或者先回
   * 一张再回另一张；按 id 对账才不会把答案记到错的请求上。
   */
  const settleResponse = (frame: Record<string, unknown>): void => {
    const id = frame.id
    if (typeof id !== 'number') return
    const waiter = pending.get(id)
    if (waiter === undefined) return
    pending.delete(id)
    clearTimeout(waiter.timer)
    const error = frame.error
    if (error !== undefined && error !== null) {
      waiter.reject(new Error(`客户端回了错误：${describeError(error)}`))
      return
    }
    waiter.resolve(frame.result)
  }

  const shutdownWhenFlushed = (): void => {
    if (exitRequested) return
    exitRequested = true
    stopped = true

    /** 真正冲 stdout 再退；beforeExit 里被 dispose 撤销时这里什么也不做。 */
    const flushAndExit = (): void => {
      if (!exitRequested) return
      const done = (): void => {
        // dispose 可能已经撤掉这次退出（插件热停用），那就不许真退。
        if (!exitRequested) return
        process.exit(0)
      }
      try {
        output.write('', done)
      } catch {
        done()
      }
      exitTimer = setTimeout(done, EXIT_FLUSH_TIMEOUT_MS)
      exitTimer.unref()
    }

    const beforeExit = options.beforeExit
    if (beforeExit === undefined) {
      flushAndExit()
      return
    }
    // 收尾失败不能变成「不退」：异常吞掉、写一行 stderr，照常冲 stdout。
    try {
      const outcome = beforeExit()
      if (outcome !== undefined) {
        void Promise.resolve(outcome)
          .catch((error: unknown) => {
            process.stderr.write(`[dsh-sdk-bridge] beforeExit 失败（照退）：${describeError(error)}\n`)
          })
          .then(flushAndExit)
        return
      }
    } catch (error) {
      process.stderr.write(`[dsh-sdk-bridge] beforeExit 抛错（照退）：${describeError(error)}\n`)
    }
    flushAndExit()
  }

  /** 处理一帧：先认响应（没有 method 但有本层发的 id），再认请求；通知不回复。 */
  const handleFrame = (frame: unknown): void => {
    if (stopped) return
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) return
    const request = frame as Record<string, unknown>
    const method = request.method
    // 没有 method 的帧在 JSON-RPC 2.0 里是**响应**：id 对上本层发出去的请求才结算，
    // 对不上（陌生 id、垃圾帧）一律丢弃——客户端不该在我们没问的时候「回答」什么。
    if (typeof method !== 'string') {
      settleResponse(request)
      return
    }
    const id = request.id
    // 通知（JSON-RPC 2.0 §4）：没有 id 就不许回复。
    if (id === undefined || id === null) return
    options.onRequest({ method, id, params: request.params })
  }

  /** 解析并处理一行（行尾的 \r 由 trim 去掉）；空行与坏 JSON 都忽略，不崩。 */
  const handleLine = (line: string): void => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let frame: unknown
    try {
      frame = JSON.parse(trimmed)
    } catch {
      return // 非 JSON 的行容忍忽略（stdout 那头可能混进半行日志）
    }
    handleFrame(frame)
  }

  /** 攒块切行。 */
  const onStdinData = (chunk: string | Buffer): void => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      handleLine(line)
    }
  }

  /**
   * stdin 关了：上游没人了，收尾后退 0。
   *
   * 先把残行当完整帧处理掉（最后一行常常没有换行符），再交给 `shutdownWhenFlushed`
   * ——它会先跑 `beforeExit`（`ctx.agent.interrupt()`，让进行中的回合以 aborted 落地、
   * 日志写完），再冲 stdout 退出。
   */
  const onStdinEnd = (): void => {
    if (stopped) return
    const rest = buffer
    buffer = ''
    if (rest !== '') handleLine(rest)
    shutdownWhenFlushed()
  }

  input.setEncoding('utf8')
  input.on('data', onStdinData)
  input.on('end', onStdinEnd)
  input.on('close', onStdinEnd)

  const dispose = (): void => {
    // 退出已经请求过一次就别再动 stdout；撤掉待定的退出，免得热停用后进程自己消失。
    disposed = true
    exitRequested = false
    stopped = true
    if (exitTimer !== null) {
      clearTimeout(exitTimer)
      exitTimer = null
    }
    // 还挂着的反向请求全部以错误收掉：调用方不能挂死在一个已经不属于它的 stdout 上。
    rejectPending('bridge 已卸载，反向请求作废')
    input.removeListener('data', onStdinData)
    input.removeListener('end', onStdinEnd)
    input.removeListener('close', onStdinEnd)
    input.pause()
  }

  return { send, replyResult, replyError, request, shutdownWhenFlushed, dispose }
}
