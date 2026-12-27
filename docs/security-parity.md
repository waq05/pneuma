# 沙箱 / 审批 / 安全对标 codex（P0–P7 落地说明）

这条线把 numa 的安全模型从「三旋钮 + 低完整性/ACL」升级到 codex 同口径的两轴模型，并补齐自动复核、受管网络代理、平台后端与受管策略。契约在 `src/contract/security.ts`，纯核心在 `src/core/security/`（不依赖 cordis / UI），插件接线在 `src/packages/{approval,sandbox,permission-presets,hooks}`。

## 0. 两轴模型与兼容

- **权限轴** `PermissionProfile`：`managed`（文件系统条目 `read/write/deny` + 网络 `restricted/enabled`）、`disabled`、`external`；内置 `:read-only` / `:workspace` / `:danger-full-access`。旧 `SandboxMode` 通过 `permissionProfileFromLegacySandbox` / `legacySandboxFromPermissionProfile` 双向投影。
- **审批轴** `AskForApproval`（`untrusted/on-request/granular/never`）+ `ApprovalReviewer`（`user/auto-review`）+ `GranularApprovalConfig`；旧三旋钮投影见 `src/core/security/approval.ts`。
- **配置**：`$DSC_HOME/security.json`（`trustLevel` / `defaultPermissions` / `profiles` / `approvalPolicy` / `approvalReviewer` / `granular`），读写与校验在 `src/core/security/config.ts`。旧三旋钮与旧 `policy.rules` 继续兼容读取。

## 1. P0：移除 Low 完整性降级与 ACL 清理

- `src/packages/sandbox/win/token.ts` 不再调用 `SetTokenInformation(TokenIntegrityLevel)`；只保留 `CreateRestrictedToken` + 默认 DACL 补丁。Git Bash 仍因 `WRITE_RESTRICTED` 限制 SID 列表里没有用户 SID 而起不来，终端选择保留 PowerShell 兜底（`src/core/terminal-env.ts`）。
- `src/packages/sandbox/win/acl.ts` 改为两件套：能力 SID Allow（OI|CI）+ Everyone `FILE_DELETE_CHILD` Deny（CI）；不再写 Low 标签。
- `src/packages/sandbox/win/acl-cleanup.ts` + `scripts/sandbox-win-acl-cleanup.mjs`：可备份（JSONL）可恢复、幂等清理旧 `S-1-4-*` ACE、配套 Deny 与 Low 标签。

## 2. P1/P2：纯核心与 `.rules`

- `permissions.ts`：档案构造、交集、增量权限、受保护元数据路径、信任档默认值。
- `approval.ts`：canonical ↔ 旧旋钮双向投影、granular 类别开关、应答/裁决转换。
- `rules.ts` / `rules-store.ts`：codex Starlark 子集解析（`prefix_rule` / `network_rule` / `host_executable`）、加载期 `match/not_match` 校验、最严决定、`canonical_matching`、目录加载、旧 JSON 迁移与 `.rules` 格式化。
- 已接入：`src/packages/sandbox/execpolicy.ts`（`ExecOptions.rulesDocument`）、`src/core/command-policy.ts`（默认规则集同时合并 `$DSC_HOME/rules/*.rules`）、sandbox 插件守卫。
- 迁移 CLI：`node scripts/security-migrate.mjs [--home <DSC_HOME>] [--dry-run]`（旧文件保留、目标追加）。

## 3. P3：审批编排接线

- `orchestrator.ts`：工具调用 → canonical `ApprovalAction`（exec / apply-patch / write-stdin / mcp-tool-call / network-access / request-permissions）、类别路由、`ApprovalCache`（按会话/turn 清理、TTL）、`request_permissions` 参数校验。
- `grants.ts`：turn/session 增量权限仓库（同路径取更严，deny 不被洗白）。
- approval 插件：`request_permissions` 工具注册（强制人工卡、获批后记授权并缓存给工具 run，不再二次弹卡；缓存键只含规范化 permissions+scope，不含自由文本 reason）；`dsc/turn-start` 换 turn 槽并清短期缓存、`dsc/turn-end` 清 turn 级授权/缓存、`dsc/exit` 全清；`granular` 类别门控在任何 AI 复核/自动审批之前求值（显式配置 `granular` 或 `approvalPolicy` 才启用），类别按真实触发原因路由（request-permissions / mcp-elicitations / skill-approval / sandbox-approval / rules）；`sandbox_permissions` 兼容 canonical 取值 `with-additional-permissions` / `require-escalated` / `use-default`。
- sandbox 插件：`snapshot()` 合并 `approval.grantsFor(sessionId)`（网络 + 额外可写根/只读路径）；`PermissionRequest` 生命周期钩子接进 approval 决策（block→拒、ask→人工卡、note→卡片理由+审计），`LIFECYCLE_CAPABILITIES.PermissionRequest` 标为 wired 且支持工具名 matcher；钩子载荷用请求归属会话的 `session_id`/`permission_mode`；钩子执行失败/配置损坏按失败即人工确认处理。
- 网络审批：sandbox 插件提供 `networkProxy` 服务，策略 miss 时走 `approval.decide('network_access', …)`（参数用 `requestPath`，不参与文件目标推断）；归因 `callId` 必须绑定真实发起会话（`ensure({sessionId})` / `proxyUrlForCall(url, callId, sessionId)` / `bindCallSession`），无归因映射不会回落当前查看会话；`allow-session` 按真实会话缓存 30 分钟，`allow-always` 追加 `network_rule`（显式 allow 优先于用户白名单，仍受受管约束）。

## 4. P4：平台后端与受管要求

- `src/core/security/native-helper.ts`：原生 helper / bwrap / sandbox-exec 路径发现（只查 `DSC_SANDBOX_HELPER`、`$DSC_HOME/bin` 与安装目录，**不搜索工作区 cwd**；注入式探测，自检不碰真机）。
- Linux：`src/packages/sandbox/platform/linux.ts`（bwrap 命名空间 + 网络/PID/只读根 + 受保护路径 `--ro-bind`；有 `dsc-sandbox-helper` 时走 helper 协议补 Landlock/seccomp 外层）。
- macOS：`platform/macos.ts`（Seatbelt profile：deny default / 可写根 / 受保护元数据与 dsc 控制文件 deny / 网络策略）。
- Windows：`platform/windows-mxc.ts`（只走 `dsc-windows-sandbox-helper.exe` MXC 原生 helper，**无 AppContainer 兜底**；helper 缺失时启动探测按 `onUnavailable` degrade/fail-closed，运行期缺失直接抛错拒绝执行，绝不落回宿主直跑）。
- `SANDBOX_BACKENDS` 新增 `linux-bubblewrap` / `macos-seatbelt` / `windows-mxc`，设置页可选；平台 runner 按每次命令所属会话解析真实档位/可写根/只读子路径/网络与 `tmpDir`（含 session 档、`security.json`、grants），不是只读全局 `plugins.json` 默认档；显式 `danger-full-access` 会话才跳过 OS 沙箱。
- 受管要求 `managed-security.json`（`$DSC_HOME/managed-security.json` 或 `DSC_MANAGED_SECURITY_FILE`）：`src/core/security/managed.ts` 解析与合规检查；sandbox 守卫（含读操作）、切档/网络开关/白名单保存、approval 裁决/切策略/切审阅者（使用合并后的 effective canonical approval + 沙箱上下文）、permission-presets 均 fail-closed 执行；配置损坏按违规处理，网络代理/Windows 代理同样 fail-closed 拒绝出网。
- 控制文件保护：`security.json` / `managed-security.json` / `lifecycle-hooks.json` / `rules/*.rules` 纳入 `path-policy` 与 sandbox 的受保护名单；`managed-security.json` 对模型是写硬拒，其余控制文件写必问；sandbox 策略在任何档位（含 danger-full-access）拒写 dsc 控制文件。

## 5. 自主模式与自动审查（对标 ZCode guarded / dsh auto-review）

### 5.1 自主模式（`ApprovalPolicy = 'guarded'`，默认预设「工作区可写」改名「自主模式」）

- 预设：`sandbox: danger-full-access`、`policy: guarded`、`reviewer: user`（不保留工作区沙箱；普通调用按 YOLO 基础放行）。
- 危险命令匹配：`src/core/guarded/` 移植 ZCode `guarded` 有限文法（`rm` / `git` / `rsync` / `find` / CMD 删除 / Robocopy）并补 PowerShell 有限解析；`guardedHit()` 合并 numa 既有 `builtinDangerHit` 为一个入口。
- 命中后审批层强制人工卡：`scopes: ['once']`、`suggestedRule: null`，跳过会话授权、规则、白名单、权限自动放行与 AI 复核；拒绝/取消不执行，允许只执行一次。
- 迁移：旧会话三元组 `(workspace-write, auto-edit, user)` 与旧 `defaultPermissionPreset=workspace` 偏好自动升级为 `(danger-full-access, guarded, user)`；沙箱默认档改为 `danger-full-access`。
- 文件：`src/contract/mode.ts`、`src/packages/permission-core/permission-presets.ts`、`src/packages/approval/index.ts`、`src/core/guarded/*`。

### 5.2 自动审查（dsh auto-review 对齐）

- 纯核心 `src/core/security/auto-review.ts`：固定 `REVIEW_POLICY`（dsh 原文）、严格闭集协议（六种合法 JSON 形状；prose/重复字段/allow 带 reason/low+deny/high+allow 全部失败）、历史条目形状（user-message / tool-call / tool-schema，五档角色）。
- 审批插件：每次受支持调用（含读工具、PTC inner；外层 `run_code` 与自主模式危险命中除外）先审一次；使用当前会话 provider/model，`temperature: 0`、无 `maxTokens`/无思考覆盖/无工具、`sessionId` + `purpose: 'auto-review'`、`retryAttempts: 1`；**无预算/无配额/无限流/无判决缓存/无截断/无压缩**；判官 allow 为最终授权（硬地板、说明书文件、沙箱越界、钩子强制确认与只读档仍优先），deny 落一次性人工卡（子代理最终拒绝），协议错/provider 错误直接拒绝且不询问用户。
- 历史完整保留（不裁剪、不截断）；`ShownSchemas` 同款工具 schema 记忆；PTC inner 调用记入 `Session.ptcCalls` 旁路（被拒绝的调用不记，summary/rewind 随消息截断重映射）；项目规则首次快照为 constraint；`<team-message>` / `<message>` / `<skill_content>` 与 context 消息按 fact 降权；子代理优先按 `Session.meta.origin=subagent` 识别。
- 移除 `guardian.ts` / `GuardianBudget` / shadow/off/templates/模型覆盖/超时包装/`failClosed`；旧 `guardian.*` 配置键忽略。AI 复核禁止设为全局默认预设（只能按会话启用）；集成卸载时当前会话迁移到完全访问。

## 6. P6：受管网络代理

- `src/core/security/network-policy.ts`：总开关 → 受管配置/规则问题 fail-closed → 受管域名黑/白名单（空白名单=全拒，通配与 sandbox policy 统一为单层子域）→ `.rules` `network_rule`（最严）→ 请求级 header/path 规则（方法/路径前缀/头正则）→ 配置白名单/预授权；请求头遮罩（含鉴权/令牌/Key/Cookie 等模式与 broker 注入头）、凭据代理（匹配主机摘自带敏感头并注入托管凭据）、调用归因解析；传给 `onDecision` 的 facts 头也会遮罩。
- `src/packages/sandbox/mitm-ca.ts`：纯 `node:crypto` 生成 ECDSA P-256 CA 与按主机叶证书（SAN DNS/IPv4/IPv6），落盘 `$DSC_HOME/sandbox/ca/`（私钥 0600，复用前校验 EC P-256/CA/有效期并收紧权限、损坏重建），导出 `NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE`/`REQUESTS_CA_BUNDLE`/`CURL_CA_BUNDLE`/`GIT_SSL_CAINFO` 等信任环境；叶证书按当前时间签发并带过期缓存。
- `src/packages/sandbox/net-mitm.ts`：HTTP 代理 + CONNECT MITM（叶证书终止客户端 TLS、上游保持证书校验）；严格校验解密请求的 Host/绝对 URI 与 CONNECT 目标一致、重写上游 Host、路径先去百分号编码+点段归一化再判规则；支持 `ask` 审批、`onRequest` 改头/删除/拒绝、`broker`、每次请求现读配置（热更新）、`Proxy-Authorization: Basic call:<id>` / `x-dsc-call-id` 归因进日志与回调；日志头始终遮罩；上游错误按失败记录并通知，响应/请求异常清理上游连接。
- `net-proxy`（Windows 受限令牌后端出网代理）复用同一 `evaluateNetworkAccess` 判定，接入受管域名、`.rules network_rule` 与解析问题 fail-closed。
- sandbox 插件 `ctx.provide('networkProxy', …)`：`ensure()` 惰性启动并返回 `{url, caCertPem, trustEnv, env}`；`configure({broker, httpRules, onRequest, callIdOf, onDecision})` 注入策略钩子（已启动会重建）；`proxyUrlForCall`/`bindCallSession` 绑定调用归因；`close()` 收尾。**注意：当前没有把代理环境自动注入 bash/所有命令子进程**；调用方需显式 `ensure()` 并使用返回的 `env`（或配置命令执行器接入），详见 §8。

## 7. P7：配置 / 预设 / UI 投影 / 迁移 / 文档

- `permission-presets` 的视图新增 canonical 字段 `approval` / `permissionProfileId` / `managedRestricted`（旧界面可忽略），应用/设默认前过受管合规检查；`security.json` 的 `approvalPolicy`/`approvalReviewer`/`granular` 作为 approval 默认，`defaultPermissions`/`trustLevel` 作为 sandbox 默认（untrusted 强制只读）；损坏的 `security.json` 在 approval 侧同样 fail-closed。
- `.rules` 解析遇到未知/重复参数、非法 decision、坏自检例子整条丢弃并记 problems；沙箱命令围栏与网络代理遇到规则 problems fail-closed；目录加载按 mtime/size 缓存；旧 JSON 迁移把末尾 `*` 转成前缀语义，中间 `*` 报错跳过。
- 迁移：`security-migrate.mjs`；文档：本文件。

## 8. 明确边界（不夸大）

- 仓库不内嵌原生 helper 二进制：Linux 缺 helper 时仍可用 bwrap 的命名空间隔离，但 Landlock/seccomp 外层只有装上 `dsc-sandbox-helper` 才生效；Windows `windows-mxc` 必须安装 `dsc-windows-sandbox-helper.exe` 才能启用（不做 AppContainer 假兜底）。运行期 helper/bwrap/sandbox-exec 失效会直接拒绝执行，不会悄悄退回宿主直跑。
- 域名白/黑名单与 `.rules network_rule` 只在**代理层**（`network-mitm` / Windows token 账号分支的 `net-proxy`）执行；平台 bwrap/Seatbelt/MXC 打开网络时是直连网络（不经代理、不执行域名清单），需要域名级管控时请选择代理后端或保持 `networkAccess=false`。
- MITM 代理只解 HTTP/1.1（ALPN 写 http/1.1）；上游证书校验默认开启，仅测试可显式关闭；网络代理的调用归因要求调用方把 callId 绑定到真实 sessionId，未绑定时网络审批会 fail-closed 拒绝。
- 平台 OS 层受保护路径扫描基于可写根顶层目录（`.git/.ssh/.env*/凭据文件`）与 `$DSC_HOME` 控制文件/规则/CA；可写根深层嵌套的 `.env` 等需依靠策略围栏层拦截工具调用目标，不保证命令内部任意脚本都看不见/写不到。
- 自动审查是模型判断，不是确定性安全边界；硬地板、沙箱、保护文件与人工卡仍优先。
- 凭据代理配置通过 `networkProxy.configure({ broker, httpRules, onRequest, ... })` 传入（尚无设置页表单）；网络代理环境也尚未自动注入所有命令子进程（当前需调用方 `ensure()` 后显式使用返回 env，Windows token 账号分支仍走 `net-proxy` 白名单代理）。
- `security.json` 的自定义 `defaultPermissions` 档案会把可写条目映射为可写根、其余条目映射为只读/禁写子路径（legacy 策略层没有单独「禁读」条目）；`request_permissions` 的 special 路径只接受 `:workspace_roots` / `:project-roots`，其余显式拒绝而不是假成功。
- ACL 清理 CLI 必须显式指定路径（不再默认递归当前目录），且只匹配 CI 形态的配套 Deny ACE；恢复前校验备份字段类型。
- 验收测试集中在：`src/core/security/*.spec.ts`、`src/core/command-policy-rules.spec.ts`、`src/core/path-policy.spec.ts`、`src/packages/sandbox/tests/{platform,execpolicy-rules,net-mitm,net-proxy,plugin-wiring}.spec.ts`、`src/packages/approval/tests/wiring.spec.ts`（含审查回归用例）。
