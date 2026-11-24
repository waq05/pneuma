/**
 * dsh-sdk-bridge 插件：把 numa 变成「能被 DeepSeek Harness SDK 驱动」的一个 harness。
 *
 * 目标形态：进程启动时不挂 host-stdio，改挂这一行，于是 DSH 的 Python / TypeScript
 * SDK 能 `spawn` 这个进程、按 JSON-RPC 收发（设计见 `docs/dsh-sdk-bridge-design.md`）。
 *
 * **本批只做插件装配**：登记 `interactive`、建传输层（`protocol.ts`）、建方法分发
 * （`handlers.ts`）、返回清理函数。协议行为全在另外三个文件里：
 *
 *   - `protocol.ts`：stdin 分行、stdout 发帧、退出前冲干净；不认方法名；
 *   - `handlers.ts`：`initialize` / `shutdown` / `session/query` / `session/prompt` /
 *     `session/resume` / `session/wait` / 工作目录只读、未知方法的 `-32601`，以及
 *     `session.status` / `session.event` / `session.query.completed` 三条通知；
 *   - `session-map.ts`：DSH `sessionId` → 会话 jsonl 路径与 messageId 的映射。
 *
 * 为什么先登记 `interactive` 而不是留到协议写完：审批插件在挂载时就要判这一位
 * （`src/packages/approval/index.ts:838-840`），骨架阶段不登记，装配出来就是一个
 * 「所有需要审批的工具都被静默拒掉」的进程，冒烟测试会先撞这个坑。
 *
 * 仍未实现（设计 §4.1 的后半）：`session/event` 的 delta 语义（现在是快照近似）。
 *
 * @module pneuma/dsh-sdk-bridge
 */
import type { Context } from '@deepseek-ai/cordis'

import { createHandlers } from './handlers.js'
import { createTransport } from './protocol.js'
import { createSessionMap } from './session-map.js'

/** 行身份：与 `cordis.patch.yml` 的 `id`、`package.json` 的包名三处一致。 */
export const name = 'dsh-sdk-bridge'

/**
 * 一句话用途。加载器读模块级 `description` 作为插件中心文案的兜底
 * （`src/core/plugin-loader.ts:494-495`）。
 */
export const description = '把 numa 变成能被 DeepSeek Harness SDK 驱动的 harness：已能握手（initialize / shutdown），会话类协议待补'

/**
 * 依赖的宿主服务。七项都是协议实现要用的，本批用到四项：`transcript`（挂载提示）、
 * `agent`（投递）、`session`（新建 / 恢复 / 读 cwd）、`compact`（/compact）；
 * `ui` 与 `approval` / `ask` 是后续批次的权利面，提前声明让装错环境的场景当场
 * 暴露成「等不到服务」，而不是跑到一半报错。
 *
 * `compact` 必须在这里点名：cordis 的 `ctx.compact` 在没 inject 时**取值就抛**
 * （`cannot get property "compact" without inject`），而且异常发生在 apply 里、
 * 传输层已经接管 stdin 之后——症状是「进程能起、EOF 能退、但任何请求都不回」。
 */
export const inject = ['ui', 'agent', 'session', 'approval', 'ask', 'transcript', 'compact']

/**
 * 挂载：登记 `interactive`，装配传输层与方法分发。
 *
 * @param ctx - 宿主上下文
 * @returns 清理函数：退订事件、摘掉 stdin 监听、撤销退出定时器、撤销 `interactive` 登记
 */
export function apply(ctx: Context): () => void {
  // 有人在看：审批插件据此决定「弹卡等人答」还是「立刻按拒」，不白等一次超时
  // （`src/services/types.ts:1593-1598` 的 InteractiveService，shape 与 tui / host-stdio 一致）。
  // kind 用 'host'：bridge 的上游是 SDK 客户端进程，语义上更接近桌面宿主而不是终端界面。
  const offInteractive = ctx.provide('interactive', { kind: 'host' as const, reachable: () => true })

  // 一行通知：让用户在会话流里看得见这一行挂上了，也知道哪些协议还没实现。
  ctx.transcript.system(
    'dsh-sdk-bridge 已挂载：SDK 协议支持 initialize / shutdown / session/query / session/prompt / session/resume / session/wait，并推送 session.status / session.event / session.query.completed；审批与提问的反向请求在客户端声明能力后接管（approval/request / user-question/ask）。',
  )

  /** 会话映射表：一进程一份。 */
  const sessions = createSessionMap()

  // transport 的 onRequest 要引用 handlers，而 handlers 又要用 transport 的回复动作——
  // 用一个后填的引用打破这个环；为了顺序把两者合成一个文件，就退回原来那个 800 行的形状了。
  let handlers: ReturnType<typeof createHandlers> | null = null

  // 传输层在构造时就接管 stdin：`data` / `end` / `close` 三个监听与分行逻辑都在
  // `protocol.ts` 里，本文件不再碰 `process.stdin`。
  const transport = createTransport({
    onRequest: (frame) => {
      handlers?.handle(frame.method, frame.params, frame.id)
    },
    // 退出前先把在跑的回合停掉：`interrupt()` 是同步的（`types.ts:879`），不会拖慢退出；
    // 它让这一轮以 aborted 落地、日志写完，再冲 stdout。抛错也不能因此不退——
    // `protocol.ts` 会吞掉异常并写一行 stderr。
    beforeExit: () => {
      process.stderr.write('[dsh-sdk-bridge] 退出前收尾：ctx.agent.interrupt()\n')
      ctx.agent.interrupt()
    },
  })

  handlers = createHandlers({
    agent: ctx.agent,
    session: ctx.session,
    compact: ctx.compact,
    transcript: ctx.transcript,
    // 审批与提问的反向桥：读挂起的卡、回填答案（设计 §4.3 / §5.3）。
    approval: ctx.approval,
    ask: ctx.ask,
    sessions,
    // 事件不是服务，不进 inject：按用得着的三个事件名各包一层，handler 那边只认识
    // 「一轮结束」「状态变了」「快照变了」这三件事，订阅细节（cordis 的 on 返回 disposer）留在本文件。
    events: {
      onTurnEnd: (listener) => ctx.on('dsc/turn-end', listener),
      onAgentStatus: (listener) => ctx.on('dsc/agent-status', listener),
      onChanged: (listener) => ctx.on('dsc/changed', listener),
    },
    replyResult: transport.replyResult,
    replyError: transport.replyError,
    // 通知帧的形状只在这里决定：handler 层只说「要发哪个 method、带什么 params」。
    notify: (method, params) => {
      transport.send({ jsonrpc: '2.0', method, params })
    },
    // 反向请求的帧形状与 id 号段由传输层决定（`protocol.ts` 的 `request`）。
    request: (method, params) => transport.request(method, params),
    shutdown: transport.shutdownWhenFlushed,
  })

  return () => {
    // 先退订事件再交回 stdin：反过来的话，卸载途中还能再往 stdout 写一条通知。
    handlers?.dispose()
    transport.dispose()
    offInteractive()
  }
}
