# @pneuma/cli

`numa config`、`numa plugin` 与 `numa update` 三个子命令的实现（`bin/dsc.js` 在内核起来之前直接 spawn 它们）。

## 更新命令

```text
numa update           检查 npm 上的最新版并安装
numa update --check   只查不装
```

流程对齐 `dsh-tui update`：查 registry 的 `latest` → 与本地版本比 → 装 `@waq666/pneuma@<该版本>`
→ 读回安装目录的版本并要求它等于目标（npm 报成功不算数）。

- 检查用你 npm 配置的那份 registry（`NPM_CONFIG_REGISTRY` → `~/.npmrc` → 官方源），
  顺带查一次官方源：镜像滞后时提示「你的源只到 X，官方已有 Y」，但装的是自己源能给的那一版。
- 三条「不装」：从 npx 临时缓存跑的、当前 numa 是目录联接 / 软链（指向本地源码，装下去会断开
  开发预览）、安装位置不在 `npm prefix -g` 下（pnpm / yarn 装的）。三种都打印该敲的命令并退出 1。
- 10 分钟超时、npm 起不来、退出码非 0、装完版本没前进，一律退出 1。
- 装完不重启：`bin` 是另一个进程，重新敲 `numa` 就是新版。

## 插件命令

```text
numa plugin add <包名|tarball|本地路径> [--profile 名字]
numa plugin remove <包名> [--profile 名字]
numa plugin list [--profile 名字]
numa plugin version-exemptions [--profile 名字]
numa plugin allow-version <包名@版本> --dsh-version <运行时版本> [--accept-risk]
numa plugin revoke-version <包名@版本> --dsh-version <运行时版本>
```

后三条读写 profile 目录里的 `compatibility.json`。版本闸（包的 `engines` 对不上当前运行时）
不满足的包，启动时会被跳过；登记一条豁免是让它重新挂上的唯一入口。

- `version-exemptions`：列出账本——包名、登记的包版本、登记的运行时，以及每条对不对得上
  当前运行时（`DSH_CONTRACT_VERSION`）。老记录只写了包名（手改的），单独标出来。
- `allow-version`：登记「这个包的这一个版本 × 这一个运行时」。**不给 `--accept-risk` 一律拒绝
  写盘**，并打印风险原文：不兼容插件可能崩溃或丢数据，这条授权只对这一个版本组合有效。
  `--dsh-version` 必须等于当前运行时版本，写别的版本会被拒绝。
- `revoke-version`：删掉那一条授权。老记录（只写了包名、没有运行时）在撤销同一包同一版本时
  一并删掉——它本来就不是一次精确授权。

写进去的形状：

```json
{ "exemptions": [{ "package": "@acme/foo", "version": "1.2.3", "dshVersion": "0.2.1" }] }
```

**版本闸读这份文件时只认 `package`**（见 `src/core/plugin-bundle.ts` 的 `readProfile`），所以一条
记录实际放行的是这个包的全部版本；`version` 与 `dshVersion` 是给核对和撤销用的账本，不参与判定。
这条限制写在命令的输出里，别让用户以为它精确到了版本。

## Model Experience

用户在终端敲 `numa plugin add <包>` 时，模型这一轮不会被启动：这条命令在宿主起来之前就结束了。
所以这里的失败文案必须自己说清下一步（没装 pnpm、装不上、包里没有 `pneuma.bundle.patch`），
不能指望界面上再补一句。装完的包在下次启动时进启动图，模型这边看到的是新增的行。

版本闸不过的包也一样：`add` 装得上，但启动时那一行会被跳过，模型这边看到的是「少了一个工具」。
要放行得由用户自己跑 `allow-version ... --accept-risk`——那是知情授权，模型不能代答。

`numa update` 同理：它在内核起来之前跑完就退出，**不会**替用户重启 TUI，也不会碰 `~/.dsc` 里的会话。

## Known Limitations

- 它是库包，没有装配行，也不出现在插件中心的开关列表里。
- 三个入口脚本都在顶层读 `process.argv` 并 `process.exit`，不能当函数 import（`index.ts` 只导出入口表）；
  `update` 的判定逻辑单独拆在 `update-flow.ts`（IO 注入，分支可在测试里跑），入口只负责装配。
- 只覆盖 `config`（migrate / show）、`plugin`（add / remove / list / version-exemptions /
  allow-version / revoke-version）与 `update`；其余子命令仍归 `bin/dsc.js`。
- 豁免按包名放行，不是按「包 + 版本」放行；精确到版本要改 `core/plugin-bundle.ts` 的读取口径，
  这一轮没做。
