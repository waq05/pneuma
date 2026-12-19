/**
 * webserver 插件：宿主常驻的本机界面服务（插件版界面的入口）。
 *
 * 三条设计约束：
 *
 * 1. **默认不占端口**。挂载本身是零成本的（只是 provide 一个服务），
 *    真正监听要有人要：桌面主进程经宿主协议拿地址、`DSC_UI_SERVER=1` 自检、
 *    或者插件配置里写 `enabled: true`。终端里跑 `numa` 的人不该平白多出一个监听端口。
 *
 * 2. **地址只打印一次，且是带一次性令牌的那条**。用户复制到浏览器换 Cookie；
 *    桌面主进程从服务上拿同一个地址（不解析 stdout）。
 *
 * 3. **配置与实现分家**：服务本体在 `core/ui-server.ts`，不依赖 cordis，
 *    单元测试可以直接起一个真服务来验（不必装配整个内核）。
 *
 * 4. **伺服哪份界面由配置说了算**（`assetsDir` 或 `DSC_UI_ASSETS`）：
 *    迁移期桌面窗口伺服的是桌面渲染层自己的产物（`desktop/out/renderer`），
 *    插件版壳的产物默认在 `lib/ui/assets`——两者用同一个服务，靠这两个开关区分。
 *
 * @module dsc/plugins/webserver
 */
import type { Plugin } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { bootNoticeOnce } from '@pneuma/runtime/core/boot-notices.js'
// 界面语言：与插件中心读清单译本同一个来源（`config.yaml` 的 `language:`）。
// 只读一个字段、不碰 readConfig()（它会顺带做凭据注入与 dsh 迁移，挂个界面服务不值得）。
import { languageOfConfigFile } from '@pneuma/runtime/core/plugin-locale.js'
import { activeConfigFile } from '@pneuma/runtime/core/config-store.js'
import { attachmentStore, sanitizeFileRefs } from '@pneuma/runtime/core/attachments.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { createUiEvents, type UiEventsHandle } from '@pneuma/runtime/core/ui-events.js'
import { createUiHmr, type UiHmrFrame, type UiHmrHandle } from '@pneuma/runtime/core/ui-hmr.js'
import { createUiGraphFrames, graphFrameOf } from '@pneuma/runtime/core/ui-graph-frames.js'
import type { UiBootGraph } from '@pneuma/runtime/core/ui-manifest.js'
import { UI_PLUGIN_MANIFEST, uiPluginsDir } from '@pneuma/runtime/core/ui-bundles.js'
import { isUiMethod, UI_METHODS, validateUiArgs } from '@pneuma/runtime/core/ui-methods.js'
import { createUiServer, type UiServerHandle } from '@pneuma/runtime/core/ui-server.js'
import { DSC_VERSION } from '@pneuma/runtime/core/version.js'
import type { WebServerService } from '@pneuma/runtime/services/types.js'
import { nonEmptyString } from '@pneuma/runtime/core/strings.js'
import { UI_EVENTS_PROTOCOL_VERSION } from '@pneuma/runtime/contract/remote.js'

/** 配置键（`~/.dsc/plugins.json` 里 file 等于这个名字的那一项）。 */
const CONFIG_KEY = 'webserver'

/**
 * 数据通道的协议版本：加字段不涨，改字段含义/删字段才涨（界面壳按它决定认不认这份宿主）。
 * 1 = SSE 推帧（全量/增量）+ POST invoke，另含 `event: plugins` 启动图热更帧——
 * 新增事件名不进版本号：旧壳对没监听的事件名直接忽略，向前兼容。
 *
 * 常量本体在 contract（remote 插件也要用），这里转出保持旧引用可用。
 */
export { UI_EVENTS_PROTOCOL_VERSION }

/** 这个插件最终要用的四样配置。 */
export interface UiServerConfig {
  /** 挂载时就起来（环境变量或配置里点了头）。 */
  enabled: boolean
  /** 监听端口，0 = 让系统分配。 */
  port: number
  /** 伺服哪份界面；缺省用 `lib/ui/assets`。 */
  assetsDir: string | undefined
  /** 插件 bundle 热更（轮询产物 + SSE 推帧）。 */
  hmr: { enabled: boolean; pollIntervalMs: number }
}

/** 端口取值：环境变量优先，其次配置；非法或越界一律回落到 0（系统分配）。 */
function pickPort(value: unknown): number {
  const port = Number(value)
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0
}

/** 轮询间隔（毫秒）：环境变量优先于配置；非法值回落到 500。 */
function pickHmrInterval(value: unknown): number {
  const ms = Number(value)
  return Number.isInteger(ms) && ms >= 50 && ms <= 60_000 ? ms : 500
}

/**
 * 热更开不开：`DSC_UI_HMR` 环境变量优先（`1` 强开 / `0` 强关，多探针并行时互不打扰），
 * 插件配置写 `hmr: false` 也能关；其余情况**默认开**。
 *
 * 为什么默认开（2026-11-05 改，对齐 dsh）：dsh 的 Web 组合自带 `client-hmr`
 * （`packages/bundle/web-app/cordis.patch.yml:222`），它对已挂载的客户端产物做 500ms
 * stat 轮询（`packages/client/hmr/src/index.ts:149`）——也就是说**升级一个装好的包、
 * 它的界面半边文件被换掉时，页面当场换装**，不需要人刷新；只有关掉 HMR 的载体
 * （`sdk-app`）才报 restart-required。我们原来是「打包态默认关」，代价是这种
 * 「原地升级」要手动刷新页面。轮询成本是 500ms 一次 stat（本机 21 个产物 + 清单），
 * 换来的是与 dsh 同一条语义，值。
 *
 * 打包态 `lib/ui/plugins` 是 extraResources 里的只读产物，轮询只会空转——但空转的代价
 * 就是那几次 stat；真正会变的是 profile 里装的包。
 */
function pickHmr(raw: Record<string, unknown>): { enabled: boolean; pollIntervalMs: number } {
  const env = process.env['DSC_UI_HMR']
  const enabled = env === '1' || env === 'true'
    ? true
    : env === '0' || env === 'false'
      ? false
      : raw.hmr !== false
  return { enabled, pollIntervalMs: pickHmrInterval(process.env['DSC_UI_HMR_POLL_MS'] ?? raw.hmrPollIntervalMs) }
}

/**
 * 读配置：环境变量（自检与桌面调试用，不必改用户配置文件）优先于插件配置。
 * @param passed - 装配时传进来的第二参数（`apply(ctx, passed)`）
 */
export function readUiServerConfig(passed: unknown): UiServerConfig {
  const raw = resolvePluginConfig(CONFIG_KEY, passed)
  return {
    enabled: raw.enabled === true || process.env['DSC_UI_SERVER'] === '1',
    port: pickPort(process.env['DSC_UI_PORT'] ?? raw.port),
    assetsDir: nonEmptyString(process.env['DSC_UI_ASSETS']) ?? nonEmptyString(raw.assetsDir),
    hmr: pickHmr(raw),
  }
}

export const webserverPlugin: Plugin.Object = {
  name: 'webserver',
  provide: 'webServer',
  // transcript 是给「装载问题进会话流」那段用的（下面 start 里的 problems 循环）——
  // 少了它，只要界面上有任何一条问题（比如一个没信任的第三方插件目录），
  // `ctx.transcript.system` 就会抛「cannot get property "transcript" without inject」，
  // ensure() 整个 reject：桌面壳收不到界面地址，**静默回落旧渲染层**（真踩过）。
  inject: ['ui', 'transcript'],
  apply(ctx, passed) {
    const config = readUiServerConfig(passed)
    const runtime = ctx.ui
    let handle: UiServerHandle | null = null
    let events: UiEventsHandle | null = null
    let hmr: UiHmrHandle | null = null
    /** 界面半边启停的订阅（与 hmr 一起在卸载时退订）。 */
    let offToggle: (() => void) | null = null
    /** 「盘上的插件集合变了」的订阅（重算组合包、确认第三方界面插件时有人发）。 */
    let offGraphDirty: (() => void) | null = null
    let starting: Promise<UiServerHandle> | null = null

    const start = async (): Promise<UiServerHandle> => {
      /**
       * 启动图帧的当前值 + 订阅者。通道先建、轮询器后建，中间用这个盒子接上：
       * 连接建立时先发 `current ?? 现取一份图`，之后轮询器推一帧就广播一帧。
       */
      // 当前值 + 订阅者放在 core 的共用盒子里：手机壳（remote）从那侧喂同一套帧。
      const graphFrames = createUiGraphFrames()
      /**
       * 旁问增量帧的扇出（2026-10-25）。
       *
       * 为什么经 cordis 事件转一道而不是让 runtime 直接拿通道：runtime 是界面方法层，
       * 它不该认识 SSE；谁转发（webserver / 将来的遥控端）谁订阅。
       */
      const askChunks: { listeners: Set<(chunk: unknown) => void> } = { listeners: new Set() }
      const offAskChunk = ctx.on('dsc/side-ask-chunk', (payload) => {
        for (const listener of [...askChunks.listeners]) {
          try {
            listener(payload)
          } catch {
            // 一个订阅者炸了不该拖垮别的（与其他 fan-out 同一条纪律）
          }
        }
      })
      /**
       * 实时语音识别事件的扇出（`dsc/voice-event` → SSE `event: voice`）。
       * 与 ask 同一条纪律：插件发事件，webserver 负责订阅与转发，runtime 不认识 SSE。
       */
      const voiceEvents: { listeners: Set<(event: unknown) => void> } = { listeners: new Set() }
      const offVoiceEvent = ctx.on('dsc/voice-event', (payload) => {
        for (const listener of [...voiceEvents.listeners]) {
          try {
            listener(payload)
          } catch {
            // 同上：一个订阅者炸了不拖垮别的
          }
        }
      })
      /**
       * 实时看屏事件的扇出（`dsc/live-event` → SSE `event: live`）。
       * 与 voice / ask 同一条纪律：插件发事件，webserver 负责订阅与转发。
       */
      const liveEvents: { listeners: Set<(event: unknown) => void> } = { listeners: new Set() }
      const offLiveEvent = ctx.on('dsc/live-event', (payload) => {
        for (const listener of [...liveEvents.listeners]) {
          try {
            listener(payload)
          } catch {
            // 同上：一个订阅者炸了不拖垮别的
          }
        }
      })
      const pushPlugins = (frame: UiHmrFrame): void => {
        graphFrames.push(frame)
      }
      const currentGraph = (): { rev: string; graph: unknown } => {
        const graph = handle?.boot()
        if (graph === undefined) return { rev: '', graph: null }
        return { rev: graph.rev, graph }
      }

      // 数据通道：帧的产生与缓冲复用遥控端那一套（core/remote/frames.ts）。
      // 白名单**不是**整张 INVOKABLE_METHODS：页面里跑着第三方插件 bundle，与壳同源，
      // 任一插件被投毒就等于拿到 Cookie；所以只放界面真正要用的子集，凭据类 / 破坏性 /
      // 任意命令执行 / 策略写入一律排除，理由逐条写在 core/ui-methods.ts 的文件头。
      // 实参也不再原样铺开：先过 validateUiArgs 的个数 / 类型 / 长度 / 枚举校验。
      const channel = createUiEvents({
        // 帧的形状与遥控端同一份契约：已定稿条目（正 id）与直播尾（负 id）分开放，
        // sessionId 从状态里取（会话切换时 hub 据此立刻发全量）。
        snapshot: () => {
          const base = runtime.getSnapshot()
          return {
            ...base,
            sessionId: base.status.sessionId ?? '',
            entries: base.entries.filter((entry) => entry.id > 0),
            liveEntries: base.entries.filter((entry) => entry.id < 0),
          }
        },
        invoke: async (method, args) => {
          if (!isUiMethod(method)) throw new Error(`界面通道不允许调用的方法：${method}`)
          const checked = validateUiArgs(method, args)
          if (!checked.ok) throw new Error(checked.error)
          // 文件引用只认仓库按 sha 算出的路径：页面编的 path 一律丢掉（见 sanitizeFileRefs）。
          const finalArgs = [...checked.args]
          if (method === 'submit' && finalArgs.length > 2) {
            finalArgs[2] = sanitizeFileRefs(finalArgs[2])
          }
          // 方法名已经收窄成 DscRuntime 的键（与 host-stdio 同一处惯例）。
          return (await Reflect.apply(runtime[method], runtime, finalArgs)) ?? null
        },
        methods: UI_METHODS,
        hello: () => ({
          protocolVersion: UI_EVENTS_PROTOCOL_VERSION,
          methods: [...UI_METHODS],
          host: { name: 'Pneuma', version: DSC_VERSION },
        }),
        subscribe: (onChange) => runtime.subscribe(onChange),
        // 启动图热更帧：`event: plugins`（不进 frame 帧的 seq/补帧语义）。
        plugins: {
          initial: () => {
            const { rev, graph } = currentGraph()
            return { rev, changed: [], removed: [], graph }
          },
          subscribe: (listener) => graphFrames.listen(listener),
        },
        // 旁问增量：`event: ask`（同样不进帧 hub——丢一段没关系，最终答案由 invoke 补齐）。
        ask: {
          subscribe: (listener) => {
            askChunks.listeners.add(listener)
            return () => {
              askChunks.listeners.delete(listener)
            }
          },
        },
        // 实时语音识别：`event: voice`（瞬时事件，不补帧——见 core/ui-events.ts 的注释）。
        voice: {
          subscribe: (listener) => {
            voiceEvents.listeners.add(listener)
            return () => {
              voiceEvents.listeners.delete(listener)
            }
          },
        },
        // 实时看屏：`event: live`（瞬时事件，不补帧）。
        live: {
          subscribe: (listener) => {
            liveEvents.listeners.add(listener)
            return () => {
              liveEvents.listeners.delete(listener)
            }
          },
        },
        // 通道自己的异常（对端不读、造帧失败、连接数超限）走宿主 logger：
        // 不接的话只写 stderr，进不了统一日志，线上排查看不到。
        log: (line) => {
          ctx.logger.warn(line)
        },
      })
      /**
       * 启动图的成员变了：换一份图、推一帧（与产物热更同一条通道、同一种帧）。
       *
       * 两个入口共用这一份动作，因为要做的事完全相同：翻开关是「某一条的启停变了」，
       * 装/卸组合包与确认第三方界面插件是「盘上的集合变了」——对页面来说都是「照这张新图
       * 对账」。分成两条事件只是为了发的人说得清自己在发什么，不是为了收的人写两遍。
       *
       * 为什么由这里转发而不是 runtime / 加载器自己推：通道是 webserver 的，它们不该认识
       * SSE——它们只发事件，谁有通道谁订阅。
       *
       * 帧里的 `changed`/`removed` 只作说明用（壳的核对以 `graph` 为准，见 ui-boot 的 hmr）。
       */
      const pushGraphFrame = (): void => {
        if (handle === null) return
        /**
         * 换图之后**一定推一帧**，不拿「图变没变」当下推条件。
         *
         * 为什么：换图不只有这里——页面任何一个请求都会走到 `source.graph()`，它自己就会
         * 把这一刻的图算出来。等这条事件到的时候，宿主这份图可能**已经是新的**了，于是
         * 「前后一比对没变化」→ 不推 → 页面永远停在旧图（实测：停用界面插件后宿主已经少
         * 一条，页面还挂着它）。页面那边的核对本来就是幂等的（同 rev 跳过、按图卸载），
         * 多推一帧的代价只有一次空对账。
         */
        handle.refresh()
        const graph = currentGraph().graph as UiBootGraph | null
        if (graph === null) return
        // removed 由「上一帧 vs 这一帧」的 id 差算，与手机壳走同一个函数（core/ui-graph-frames）。
        pushPlugins(graphFrameOf(graph, graphFrames.current))
      }
      offToggle = ctx.on('dsc/ui-plugins-changed', () => {
        pushGraphFrame()
      })
      // 装/卸组合包、确认第三方界面插件：盘上的集合变了，页面得知道——不然得靠人按 F5。
      offGraphDirty = ctx.on('dsc/ui-graph-dirty', () => {
        pushGraphFrame()
      })
      const server = await createUiServer({
        // 语言随宿主身份进启动图：界面在首帧之前就要用它选文案，不能等一次异步回读。
        host: { name: 'Pneuma', version: DSC_VERSION, language: languageOfConfigFile(activeConfigFile()) },
        port: config.port,
        events: channel,
        attachments: attachmentStore(),
        ...(config.assetsDir === undefined ? {} : { assetsDir: config.assetsDir }),
      })
      handle = server
      events = channel
      // 开发态热更：轮询插件产物 → 换代 → 推 `plugins` 帧。默认只在开发态开（见 pickHmr）。
      if (config.hmr.enabled) {
        hmr = createUiHmr({
          watches: () => [
            ...server.watchRows().map((row) => ({ id: row.id, path: row.path })),
            // 「谁是插件」2.0 起由目录自己说：新增/删掉一个插件只体现在**产物目录**上
            // （成员文件的 stat 不会变，根清单也不列插件了）。目录的 mtime 在增删条目时变。
            { id: 'plugins-dir', path: uiPluginsDir() },
            // 根清单仍是一等信号：壳契约版本（apiVersion）变了要重判门禁。
            { id: 'manifest', path: join(uiPluginsDir(), UI_PLUGIN_MANIFEST) },
          ],
          graph: () => server.boot(),
          refresh: () => {
            server.refresh()
          },
          onFrame: pushPlugins,
          pollIntervalMs: config.hmr.pollIntervalMs,
          log: (line) => {
            ctx.logger.warn(line)
          },
        })
        ctx.logger.info(
          `webserver: 插件 bundle 热更已开（轮询 ${String(config.hmr.pollIntervalMs)}ms；DSC_UI_HMR=0 可关）`,
        )
      }
      // 插件装载的问题（第三方没信任、api 不匹配、bundle 缺失…）进会话流：
      // 「插件怎么不见了」不能只写在日志里。bootNoticeOnce 按文本去重——
      // 同一句话（重启后重新发现也一样）只报一次。
      for (const problem of server.problems()) {
        if (bootNoticeOnce(`ui-server.problem:${problem}`, problem)) ctx.transcript.system(problem)
      }
      // 这条打印是「界面可以访问了」的就绪信号：用户拿它进浏览器。
      // 桌面主进程不走这条（它从服务上取地址），这样 stdout 是否被 TUI 接管都无所谓。
      console.log(`Pneuma 界面： ${server.url}`)
      return server
    }

    const service: WebServerService = {
      async ensure() {
        if (handle !== null) return { url: handle.url, origin: handle.origin, port: handle.port }
        starting ??= start()
        const server = await starting
        return { url: server.url, origin: server.origin, port: server.port }
      },
      get running() {
        return handle
      },
    }

    ctx.provide('webServer', service)

    // 插件卸载时把服务关掉：端口不该留在已经卸掉的插件手里。
    // 数据通道先停（它订阅着宿主变化），再关服务。
    ctx.effect(() => () => {
      const channel = events
      const server = handle
      const watcher = hmr
      const unsubscribeToggle = offToggle
      const unsubscribeGraph = offGraphDirty
      handle = null
      events = null
      hmr = null
      offToggle = null
      offGraphDirty = null
      starting = null
      if (unsubscribeToggle !== null) unsubscribeToggle()
      if (unsubscribeGraph !== null) unsubscribeGraph()
      if (watcher !== null) watcher.stop()
      if (channel !== null) channel.stop()
      if (server !== null) void server.close()
    }, 'webserver: 关闭界面服务')

    if (config.enabled) {
      void service.ensure().catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`webserver: 起不来（${reason}）`)
      })
    }
  },
}
