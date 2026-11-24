# dsh-sdk-bridge（DSH SDK 协议桥）

一句话：这一行把 numa 变成能被 DeepSeek Harness SDK 驱动的 harness（SDK 客户端 `spawn` 进程 + stdio 上的 JSON-RPC）。**现在能完整跑一轮对话**：握手、发消息、等回合结束、收状态与事件、应答审批与提问、退出前收尾，都通了。

## Model Experience（模型体验）

- 不注册任何工具：只登记 `interactive`、往会话流写一条 system 通知，不碰工具表、不碰提示词。
- 提示词贡献为零：没有 `ctx.prompt` 调用，模型看不到这个插件的存在。
- 对模型的间接影响：登记 `interactive` 之后，审批插件会认为「有人能答卡」，于是照常弹卡等人答；不登记它会按「无人应答」立刻拒（`src/packages/approval/index.ts:838-840`）。bridge 自己接住这张卡再转发给 SDK 客户端，所以模型侧看到的是「这条链真的有人答」。
- 停用之后，模型侧少掉：一条「bridge 已挂载」的 system 通知，没有别的影响。

## 已知限制

- **三条命令没实现**：`session/query` 只认 `/compact`；`/permission`、`/plan`、`/goal` 一律回 `-32601`，不假装成功。
- **工作目录只读**：`session/working-directory/set` 一律回 `-32602`——numa 的工作目录写在会话 meta 里，恢复后不能改。
- **`initialize` 只记录不校验**：cwd / provider / model 原样存下，不判断 provider 是否存在、model 是否可用。配错了不会在握手时报，要等真正发消息才暴露。
- **`session.event` 是近似**：numa 只有 80ms 节流的全量快照、没有 delta（`src/packages/host-stdio/README.md:19`），所以事件只能到消息级；载荷形状由 bridge 自己定（`{sessionId, event:{type:'transcript', entryKind, entryId, ts, text?}}`），**不是** DSH 原生的 `SessionEvent`。文本截断 2000 字符，图片只报数量。
- **resume 后重放会重发**：恢复会话时历史条目的 id 从 1 重来，按 id 差分认不出「这是重放」，会当新事件再发一遍。
- **审批卡只发一次**：反向请求超时后不会重发同一张卡（`handlers.ts` 里保留 `approvalCardId` 的取舍），此后再要回答只能回宿主界面。
- **一进程一会话**：审批卡只对当前查看的会话可见（`src/packages/approval/index.ts:1460-1480`），换第二个 `sessionId` 会回 `-32600`。演进路径见 `docs/dsh-sdk-bridge-design.md` §12。

## 行与开关

- 行 id `dsh-sdk-bridge`，包名 `@pneuma/dsh-sdk-bridge`，order 9030（host-stdio 9010、remote 9020 之后，连接类排最后）。
- resolution 是 overridable，与 host-stdio / remote 一致；`pneuma.toggleable` 为 true，插件中心可以单独停用。
- 默认开：`cordis.patch.yml` 里只有一条 `insert`，没有 `disabled`。
- **只有 `sdk` 形态挂它**：`ApplicationSurface` 有 `'tui' | 'headless' | 'none' | 'sdk'` 四个值，前三种的 `SURFACE_ROW_SKIPS` 都跳过这一行，只有 `sdk` 会挂（`src/core/plugin-loader.ts:1335-1349`）。入口是 `bin/numa-sdk.cjs` → `src/dsh-sdk.ts` → `launch('sdk', ...)`。
- inject 七项：`ui`、`agent`、`session`、`approval`、`ask`、`transcript`、`compact`；运行时另外 `ctx.provide('interactive', { kind: 'host', reachable: () => true })`，卸载时撤销。
- 四个文件分工：`protocol.ts`（传输与请求/响应配对）、`session-map.ts`（会话标识映射）、`handlers.ts`（方法分发与三条订阅）、`index.ts`（装配）。

## 测试

| 文件 | 断言数 | 覆盖 |
|---|---|---|
| `tests/protocol.test.mjs` | 26 | 握手、未知方法、坏帧、EOF、stdout 纯净 |
| `tests/reverse.test.mjs` | 50 | 审批与提问的双向桥、能力开关、去重、回填、协议层响应结算 |
| `tests/notifications.test.mjs` | 35 | 状态映射、事件差分、等待判定、回合完成 |
| `scripts/dsh-sdk-bridge-test.mjs` | 22 | 仓库级探针（真进程），已进 `check:p0` 门禁 |

反向与通知两套用假 deps 注入 `createHandlers`，不起进程、不需要真模型；跑之前要先 `pnpm run build`（它们测的是编译产物 `lib/`）。
