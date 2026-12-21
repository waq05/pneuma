/**
 * 父进程存活侦测：宿主进程退出时子进程自行退出，别留着孤儿。
 *
 * 宿主的退出路径（`dsc/exit` → `process.exit(0)`）和异常崩溃都会关闭 stdio 管道。
 * 子进程的 stdin 由宿主以 pipe 打开，这里监听 end / close / error，一旦父进程不在了
 * 就立刻退出。为什么不用 `process.ppid` 轮询或信号：跨平台且在管道关闭时立即触发。
 *
 * @module @pneuma/local-asr/parent-watch
 */
import type { Readable } from 'node:stream'

/**
 * 让当前进程在父进程关闭 stdin 管道时退出。
 *
 * @param stdin - 程序的标准输入（默认 `process.stdin`；测试可注入 PassThrough）
 * @param exit - 退出实现（默认 `process.exit`；测试可注入回调）
 * @returns 取消监听函数
 */
export function exitWhenParentGone(
  stdin: Readable = process.stdin,
  exit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let fired = false
  const onGone = (): void => {
    if (fired) return
    fired = true
    exit(0)
  }
  stdin.once('end', onGone)
  stdin.once('close', onGone)
  stdin.once('error', onGone)
  // 没有 data 监听时流处于暂停态，end 不会触发；resume 让它流动（不消费任何内容）。
  stdin.resume()
  return () => {
    stdin.off('end', onGone)
    stdin.off('close', onGone)
    stdin.off('error', onGone)
  }
}
