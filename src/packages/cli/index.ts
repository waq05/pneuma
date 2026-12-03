/**
 * `@pneuma/cli`：`numa config`、`numa plugin` 与 `numa update` 三个子命令的实现。
 *
 * 为什么是**库包**而不是装配行：这几个命令在**内核起来之前**跑（`bin/dsc.js` 直接 spawn
 * 编译产物）。给它们一行装配，得到的是一个「开不开都一样」的开关——那不是能力，是假象。
 * 库包的身份是诚实的：它有一份可被 `bin` 指到的入口，但不进启动图。
 *
 * 为什么不做成函数以便测试：三个脚本都在顶层读 `process.argv` 并 `process.exit`，那是
 * 命令行程序的本分；`update` 的判定逻辑另拆了一份 `update-flow.ts`（注入 IO、可测全部分支），
 * `plugin` 的 435 行控制流不值得为了「能在测试里调一下」重排。这里保留一张**入口表**，
 * 把「哪个子命令在哪个文件」钉成数据，包级测试比着它查文件在不在。
 *
 * @module @pneuma/cli
 */

/** 子命令 → 产物文件名（`bin/dsc.js` 按它拼 `lib/packages/cli/<file>`）。 */
export const CLI_ENTRIES = {
  config: 'config-cli.js',
  plugin: 'plugin-cli.js',
  update: 'update-cli.js',
} as const

/** 子命令名（`bin/dsc.js` 认这几个词，其余参数透传给 boot）。 */
export type CliSubcommand = keyof typeof CLI_ENTRIES
