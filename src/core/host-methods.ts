/**
 * 宿主协议的方法白名单：`DscRuntime` 上哪几个方法允许被宿主进程从协议那头调。
 *
 * 为什么单独落在 core：这份清单原先长在 host-stdio 里，而远程控制（remote 插件）
 * 还要从里面再挑一个更小的子集给浏览端用。两份清单同源，加一个方法时两边都不会
 * 静默漏掉——`INVOKE_COVERAGE` 这一行会在编译期把漏掉的那个方法名报出来。
 *
 * @module dsc/core/host-methods
 */
import type { DscRuntime } from '../contract.js'

/**
 * 只能在宿主进程里成立、不经协议转发的方法：
 * 订阅与快照走 `snapshot` 消息流，退出与清理由宿主动手（进程就是这么关掉的）。
 */
type LocalOnlyMethod = 'subscribe' | 'getSnapshot' | 'exit' | 'dispose'

/** 协议允许调用的方法 = `DscRuntime` 去掉那几个本地方法，不另立一份接口。 */
export type InvokableMethod = Exclude<keyof DscRuntime, LocalOnlyMethod>

/**
 * 这份清单就是协议的全部可调用面：写成 `satisfies` 是为了让编译器逐条核对方法名，
 * 拼错一个字母当场报错，而不是等到运行时才「协议不允许调用」。
 */
export const INVOKABLE_METHODS = [
  'submit',
  'interrupt',
  // 排队输入（0.6.67）：队列条上的编辑 / 删除 / 插话
  'editQueued',
  'removeQueued',
  'steerQueued',
  'openSession',
  'newSessionIn',
  'compact',
  'setModel',
  'setEffort',
  'refreshSessions',
  'listModels',
  'listPlugins',
  'setPluginEnabled',
  'listTeammates',
  // 点开一位队友（2026-11-19）：正文区打开它那条真会话；收工的可续接队友先复活再打开
  'openTeammate',
  // 状态面板「共享任务」分区的只读数据源（任务板按会话各一块，只读不写）
  'listTeamBoard',
  // 队友的界面管理通道（等价于 subagent 工具的 stop / message；远程白名单里没有它们）
  'stopTeammate',
  'messageTeammate',
  'removeTeammate',
  // 状态面板「终端」区的停止：收掉自己起的后台作业 / 终端会话（等价于 job_kill / terminal close 的簿记）
  'stopBackground',
  // 状态面板「终端」区的输出面：只读读一次输出快照（归属校验与 stop 同口径）
  'readBackground',
  'peekTranscript',
  // Super Agent 工单（superagent 插件默认关着；界面通道里只放这几条，见 core/ui-methods.ts）。
  // 停 / 重试 / 清理 / 回答是写类，留在电脑上；看执行会话是只读，远程壳也放行（remote/types.ts）。
  'superagentPublish',
  'superagentStopTicket',
  'superagentRetryTicket',
  // 回答工单当前的那个问题：与「在 GitHub 评论里回一句」同一件事，只是入口在面板上。
  'superagentAnswer',
  'superagentCleanWorktree',
  'superagentPeekSession',
  'runCommand',
  // 壳的 `/` 命令菜单：只读那份 `shell: true` 的元数据 + 只派发同一批（清单与挑选
  // 尺子在 packages/commands-core/commands-completion.ts；界面通道（core/ui-methods.ts）再按同一批放行）
  'listUiCommands',
  'runUiCommand',
  'setPolicy',
  // 权限的两根新轴与打包预设（0.6.68）：审阅者（谁来裁）+ 沙箱/权限/审阅者三合一的预设
  'setReviewer',
  'listPermissionPresets',
  'usePermissionPreset',
  'setDefaultPermissionPreset',
  'dock',
  // 工作树（worktree 插件）：在工作树里开一条新会话、列 / 量 / 删受管工作树。
  // 都是用户自己点的动作，不走审批卡；删除的风险由「有会话 / 终端在用就拒」兜住。
  'createWorktreeSession',
  'listWorktrees',
  'measureWorktree',
  'removeWorktree',
  // 语音：批量一次转写 / 一次取消 + 实时流式（开始 / 送块 / 结束）。
  // 手机远控只放行批量两条（`REMOTE_SHELL_METHODS` 是子集）；实时这套界面要配 SSE 事件。
  'voiceTranscribe',
  'voiceStart',
  'voiceAudio',
  'voiceFinish',
  'voiceCancel',
  // 本地离线语音识别（local-asr 插件）：查状态 / 开始后台下载模型 / 取消准备。
  'localAsrStatus',
  'localAsrPrepare',
  'localAsrCancel',
  // 实时看屏操作（live-computer 插件；默认关着，插件没开时调用会得到一句「没开」）。
  // 只放行到本机界面通道，远程壳不开放（手机上看不到桌面叠加层）。
  'liveStart',
  'liveStop',
  'liveStatus',
  'liveStep',
  'liveConfirm',
  'liveRealtimeStart',
  'liveRealtimeAudio',
  'liveRealtimeImage',
  'liveRealtimeText',
  'liveSetContext',
  'liveSetPlannerHold',
  'liveSetPreference',
  'liveRealtimeStop',
  'liveWakeStart',
  'liveWakeAudio',
  'liveWakeCommit',
  'liveWakeStop',
  'answerApproval',
  // 协作模式、任务清单、计划评审、目标、模型提问
  'setMode',
  // 模式（预设）：人格 + 工具集 + 提示词那根旋钮（设置页「模式」分区与输入框旋钮走这几条）
  'listPresets',
  'readPreset',
  'usePreset',
  'savePreset',
  'removePreset',
  'setDefaultPreset',
  'listTools',
  'clearTodos',
  'goalAction',
  'answerQuestion',
  'answerPlan',
  // 会话库：归档 / 恢复 / 删除 / 改名 / 置顶 / 分叉 / 用量 / 界面偏好
  'archiveSessions',
  'listArchivedSessions',
  'usageStats',
  // 旁问：只读一次性问答（不建会话、不落盘、不带工具），见 core/side-ask.ts
  'sideAsk',
  'sideAskCancel',
  'restoreSessions',
  'purgeSessions',
  'renameSession',
  'setSessionPinned',
  'listUserMessages',
  'forkSession',
  'rewindSession',
  'getUiPrefs',
  'setUiPrefs',
  // 技能中心
  'listSkills',
  'readSkill',
  'setSkillEnabled',
  'browseMarket',
  'installMarketSkill',
  'setMarketSources',
  // 第三方界面插件的信任（信任卡：列状态 + 落信任记录）
  'listUiTrust',
  'setUiTrust',
  // 设置界面
  'getSettingsSections',
  'getSectionValues',
  'setSettingValue',
  'runSettingAction',
  'getModelConfig',
  'saveProvider',
  'discoverModels',
  'testConnection',
  'removeProvider',
  'setProviderKey',
  'setDefaultModel',
  'setConfigFile',
] as const satisfies readonly InvokableMethod[]

/** 这份清单漏了哪个方法（本地那几样之外）：漏一个就报下面那个元组类型，编不过。 */
type UnlistedInvokable = Exclude<InvokableMethod, (typeof INVOKABLE_METHODS)[number]>

/**
 * 编译期兜底：往 `DscRuntime` 加一个方法而这份清单没跟上时，这里报错。
 * 没有这一行，新方法会静静地在协议上不通（渲染器调它得到「不允许调用」），很难查。
 */
const INVOKE_COVERAGE: UnlistedInvokable extends never ? true : ['这些方法还没进协议白名单：', UnlistedInvokable] =
  true
void INVOKE_COVERAGE

/** 查表用的集合（`isInvokableMethod` 拿它把线上来的字符串收窄成方法名）。 */
const INVOKABLE_SET: ReadonlySet<string> = new Set<string>(INVOKABLE_METHODS)

/** 把线上来的方法名收窄成「协议允许调用的方法」。 */
export const isInvokableMethod = (method: string): method is InvokableMethod => INVOKABLE_SET.has(method)
