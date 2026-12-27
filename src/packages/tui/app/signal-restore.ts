/**
 * 信号兜底恢复终端状态：Node 的 `'exit'` 事件不会因 SIGTERM / Ctrl+Break（Windows 上是
 * SIGBREAK）/ 信号中断而触发，备用屏、鼠标跟踪、raw mode 会留在坏状态。这里注册同步
 * 信号处理器：先同步恢复终端，再移除监听并重新投递原信号（恢复默认终止语义）。
 *
 * 纯依赖注入（process 形状可替换），便于单测不真发信号。
 *
 * @module dsc-tui/app/signal-restore
 */

export type RestoredSignal = 'SIGTERM' | 'SIGINT' | 'SIGHUP' | 'SIGBREAK'

export interface SignalProcessLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
  kill?: (pid: number, signal?: string | number) => boolean
  exit?: (code?: number) => unknown
  pid?: number
}

const SIGNAL_EXIT_CODE: Record<RestoredSignal, number> = {
  SIGTERM: 143,
  SIGINT: 130,
  SIGHUP: 129,
  SIGBREAK: 149,
}

/** 安装信号恢复器；返回卸载函数（正常 teardown 时摘掉，避免进程内残留监听）。 */
export function installTerminalSignalRestore(
  target: SignalProcessLike,
  restore: () => void,
  platform: string = process.platform,
): () => void {
  const signals: RestoredSignal[] =
    platform.toLowerCase() === 'win32'
      ? ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGBREAK']
      : ['SIGTERM', 'SIGINT', 'SIGHUP']
  const handlers = new Map<RestoredSignal, (...args: unknown[]) => void>()
  let fired = false

  const dispose = (): void => {
    for (const [signal, handler] of handlers) {
      try {
        target.removeListener(signal, handler)
      } catch {
        // 伪造 target 不支持也无所谓
      }
    }
    handlers.clear()
  }

  for (const signal of signals) {
    const handler = (): void => {
      if (fired) return
      fired = true
      try {
        restore()
      } catch {
        // 恢复失败也不能卡住进程退出
      }
      dispose()
      let delivered = false
      try {
        if (typeof target.kill === 'function' && typeof target.pid === 'number' && target.pid > 0) {
          target.kill(target.pid, signal)
          delivered = true
        }
      } catch {
        delivered = false
      }
      if (!delivered) {
        try {
          target.exit?.(SIGNAL_EXIT_CODE[signal])
        } catch {
          // ignore
        }
      }
    }
    handlers.set(signal, handler)
    target.on(signal, handler)
  }

  return dispose
}
