/**
 * ui-live：「实时看屏」这个界面单元的宿主半，也是这一行在插件清单里的落点。
 *
 * 纯界面插件：真画东西的那半边在 `./ui/ui.tsx`，由界面壳的构建打成
 * `lib/ui/plugins/live/client.js`，页面按启动图装载。这一份宿主半没有服务、没有工具、
 * 不监听任何事件——`apply` 是空的，它存在只为**让这一行进 Loader**，从而在插件中心里
 * 有一个能单独停用的开关：停用 `ui-live` 后，宿主收集内置产物时按
 * `isPluginEnabled('ui-live')` 把它滤掉，这个界面单元随之不进启动图。
 *
 * 会话、模型、koffi 执行与安全在宿主包 `@pneuma/live-computer`（默认关）；本包只负责
 * 连续采集、叠加层绘制与页面交互，两半各自独立启停。宿主包没开时本页显示「未启动」。
 *
 * order 规则：界面单元段 348–369 已被 22 个单元占满（renderer 348 … transcript 368、
 * superagent 369），本包接在段尾之后取 370，避免为了一个号去动别人的包。
 *
 * @module pneuma/ui-live
 */

/** 行身份：与 `cordis.patch.yml` 的 `id`、产物目录名（`ui-` 之外的 `live`）分开写清楚。 */
export const name = 'ui-live'

/**
 * 空实现：这一行的全部行为都在浏览器里。
 *
 * 为什么不是「干脆不写这个包」：没有宿主行就没有身份，插件中心列不出它，
 * 用户也就没有那个开关。
 */
export function apply(): void {}
