/**
 * 内置插件：输入区（对照旧桌面界面 `Composer.tsx` + `queue-dock.tsx`）。
 *
 * 一个插件注册两个条目，因为旧界面里它们本来就是兄弟节点、只是上下相邻：
 *   - `composer.queue`（order 45）：排队消息条，排在输入框**上面**（用户 2026-11-06 指定：
 *     排队是「还没发出去的草稿」，要贴着输入框、在它上沿，不能压到下面去）；
 *   - `composer.box`（order 50）：输入框 + 底栏旋钮 + 发送/打断。
 * 壳把槽条目渲染成 `display:contents`，所以这两块在布局上就是 `.composer-zone` 的直接子节点。
 * 但那一层对**选择器**不透明：`.composer-zone > *` 那条「与正文同宽」（`legacy/views.css:2165`）
 * 打在槽条目上，`max-width` 与 `margin: auto` 都不生效——同一条规则由壳在 `styles.css` 里
 * 按「槽条目里面的元素」补了一遍。改输入区宽度要改那里。
 *
 * 三处与旧界面不同的地方，都是「宿主侧没有这条路」而不是「样式没对上」：
 *
 *   1. **权限预设旋钮的写路径走原生桥**：宿主刻意没把 `usePermissionPreset`（连同
 *      `setReviewer` / `setDefaultPermissionPreset`）放进界面通道白名单
 *      （见 `src/core/ui-methods.ts` 的 `UI_EXCLUDED`：沙箱 + 权限模式 + 审阅者是安全闸门
 *      本身），但旧界面输入框里本来就有这根能切的旋钮，壳不能比旧界面少一样东西——所以写口
 *      开在原生桥（`NATIVE_OPS.usePermissionPreset`，与 `saveProvider` 那三件同一先例：
 *      只对装了 preload 的桌面窗口开放）。桥不在（浏览器页签 / 远程页面）时点选项给一句
 *      明确的话，不静默。
 *   2. **`/` 指令当场拦下**：`runCommand` 同样不在白名单里。旧界面把 `/` 开头的文本
 *      交给命令注册表，壳这边交不了——照旧发出去会变成一条「以斜杠开头」的用户消息
 *      喂给模型，那比明确拒绝更糟。
 *   3. **附件改走字节通道**：贴图 / 拖文件不再给「不支持」那句话——图片先在浏览器里缩到
 *      2048、压到 4MiB 以内，再 POST 到宿主的 `/api/attachments` 拿同源引用；视频与通用
 *      文件同样上传，`submit` 时分别走 `images` 与 `files` 两列。视频另外在本机抽 6 帧当
 *      图片带给模型（不支持视频输入的模型也能看见关键画面）。上限与压缩规则见
 *      `./attachments.ts`。
 *
 * 三根旋钮的清单**一律从快照的 `surfaces` 读**（`surfaces.permissionPresets` /
 * `surfaces.preset` / `listModels`），不在壳里抄一份档位表——旧界面 `Composer.tsx` 也是这么
 * 接 `props.policy` 与 `props.preset` 的（:74-76）。
 *
 * 权限那一颗从「模式」改成了「预设」（`surfaces.permissionPresets`）：沙箱 + 权限模式 +
 * 审阅者捆成一颗，分开选会出现「完全访问 + 沙箱仍工作区可写」这种自相矛盾的组合。
 *
 * **模型与思考强度是同一颗 chip + 一张两行卡**（2026-11-06 用户指定，照 dsh 的 composer）。
 * 0.6.71 那一版是两颗各自弹浮层（对照 ZCode 的 `V4ComposerToolbar`）；再往前是一颗带合并浮层，
 * 上半排档位按钮、下半模型平铺清单——用户报「看不出来当前选的是哪个模型、哪一档」，底下压着
 * 三处真错（档位漏了「默认」那档、打勾拿 `value === 裸模型名` 判、清单只在挂载时取一次），
 * 逐条记在 `./model-picker.ts` 的模块注释里。合并之后 chip 读两个读数（`模型名  档位 ⌄`），
 * 点开是两行卡：点「模型」进两级菜单、点「推理等级」进档位滑杆——二级一个没少，底栏只占一格。
 * **所有判定都在那个纯模块里**，这里只画：探针读不了 `.tsx`，读得了那份零依赖的 `.ts`。
 *
 * 样式与 class 名照抄旧版（`src/packages/ui-renderer/ui/styles/legacy/views.css`，行号同旧 `styles.css`）：
 * `.composer` 2225、`.composer-bar` 2259、`.bar-left/.bar-right` 2266/2301、`.model-anchor`
 * 2309、`.model-btn` 2314、`.model-pop` 2347、`.model-list/.pop-item` 2410-2464、
 * `.send-btn` 2468、`.queue-dock` 2519 起。合并 chip、两行卡与两级菜单的新样式在壳的 `styles.css`
 * 里（`styles.css` 打的是 `.composer-model-chip` / `.model-sheet` / `.model-picker` /
 * `.model-providers` / `.model-flyout` … 那几个新类名；**别复用已经退役的 `.model-chip`**——那是
 * 模型设置页上一版端点卡里的东西，`scripts/ui-models-page-test.mjs` 有一条闸不许它回来）。
 *
 * @module dsc-ui-shell/plugins/composer
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { IconArrowUp, IconCheck, IconChevronDown, IconClock, IconClose, IconFile, IconImage, IconLayers, IconMic, IconNewChat, IconPackage, IconPaperclip, IconPlan, IconShield, IconSpark, IconStop, IconTarget, IconWorkflow, classifyCapture, classifyGetUserMediaError, voiceWaveLevel } from '@dsc/ui'
import type { SessionSummary, UiCommandView } from '@dsc/ui'
import {
  createT,
  defineUiPlugin,
  getHostNative,
  toastErr,
  toastOk,
  useHostChannel,
  useHostSelector,
} from '@dsc/ui'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
// 构建时 JSON 直接内联进 `client.js`，运行期不需要宿主下发文件。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'
import { formatBytes, ImageLightbox, Presence, readTurnState, sameGitSurface as sameGit } from '@dsc/ui-primitives'
import { listWorkspaceFiles, useMention } from './mention'
import { applyAddRow, buildAddSections, flattenAddRows, type AddRow, type AddSkill, type AddTool } from './add-menu'
import { useCommandMenu } from './command-menu'
import { blockedNow, commandQuery } from './commands'
import { commandGlyph } from './command-face'
import { carryDraft, draftScopeOf, type ComposerDraft } from './draft'
import { flushComposerDrafts, loadComposerDrafts, mergeHostComposerDrafts, scheduleComposerDraftsSave, setComposerDraftsHostSaver } from './draft-persist'
import {
  composeSubmit,
  displayNameOf,
  extractVideoFrames,
  kindOf,
  MAX_IMAGES,
  newAttachmentId,
  normalizeImage,
  uploadFile,
  type AttachmentKind,
  type DraftAttachment,
} from './attachments'
import { BranchMenu } from './branch-menu'
import { useModelControls } from './model-controls'
import { NoticeStrip } from './notice-strip'
import { QueueDock } from './queue-dock'
import { Starfield } from './starfield'
import { readAcceptsInput, readCwdMissing, readDraftCwd, readGit, readHasApproval, readInboxCount, readModeCurrent, readPermissionPresets, readPresetSurface, readSessionId, readSessionPath, readSessionUnsaved, readSessions, readSessionsLoading, readVoice, readWorktree, samePermissionPresets, samePresetSurface, sameVoice, sameWorktree } from './surfaces'
import { insertAtCaret, bytesToBase64, startVoiceCapture, uploadPcm, VoiceCaptureError, type VoiceCapture } from './voice'
import { applyVoiceText, beginVoiceText, removeVoiceText, settleVoiceText, type VoiceTextRegion } from './voice-text'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/**
 * 宿主说「这个界面方法不在放行表里」时用的原话。
 *
 * 这是**数据比对**，不是界面文案：宿主发的是中文原文，与界面语言无关，所以两种写法都认
 * （英文界面下 `t()` 给的是译文，对不上宿主那一句）。
 */
const PROTOCOL_DENIED_MARKS: readonly string[] = [t('error.protocolDenied'), zh['error.protocolDenied']]

/** 输入框自动增高的上限（旧界面同一个值：200px）。 */
const MAX_INPUT_HEIGHT = 200
/** 本机历史输入留多少条（旧界面用会话历史；壳这边先本地记一份）。 */
const HISTORY_LIMIT = 50
/**
 * 建树 RPC 的客户端超时（F-29）：后端 `git worktree add` 预算 10 分钟（之后还有拷贝
 * 被忽略文件与开会话），默认 30 秒会先报超时而后端仍在建树 / 发首条消息。
 */
const WORKTREE_CREATE_TIMEOUT_MS = 15 * 60_000

/**
 * 「往输入框写一段话」的对外口子：首屏四张能力卡（transcript 插件）经服务表调它。
 *
 * 为什么用模块级变量转一道：服务必须在 apply 阶段 `provide`，而 `setText` 住在
 * `ComposerBox` 里。组件挂载时把真正会写字的函数挂上来，卸载时摘掉——服务在、函数
 * 可能在（首屏渲染时组件已在），服务缺席时能力卡自己置灰。
 */
let insertDraft: ((text: string) => void) | null = null

/**
 * 进程内的草稿存档 + localStorage 持久化（规则见 `./draft`、`./draft-persist`），组件
 * 卸载时也留得住；刷新 / 重启界面壳后从 localStorage 恢复正文、历史与已上传附件。
 *
 * 为什么放模块级而不是组件的 `useRef`：输入区会随页面切换被卸载重挂（点侧栏的「技能」
 * 「插件」再回来就是一次），而正文、历史、待发附件都只活在组件 state 里——一卸载就没了。
 * 用户报障「新会话里打了一半的话，去别的页面看一眼回来就空了」就是这条路。
 *
 * 持久化只保存可恢复的部分（正文 / 历史 / 已完成上传的附件），不保存上传中的 blob 地址；
 * 存不进（隐私模式 / 配额满）时静默降级回进程内存档。
 */
const DRAFT_STORE = loadComposerDrafts()

export default defineUiPlugin({
  name: t('plugin.name'),
  apply(ui) {
    // 首屏能力卡的落点：只做「写字 + 聚焦」，不发送——发不发送仍由用户按回车决定。
    ui.provide('composerDraft', {
      insert: (text: string): void => {
        insertDraft?.(text)
      },
    })
    // 一条带从下往上排：输入框（50）在最底，排队条（45）紧贴它上沿，待投递通知条（40）再往上；
    // 审批/提问/计划三张卡（10-40）在最上面。排队条必须在输入框上面（用户 2026-11-06 指定），
    // 否则「还没发出去的草稿」被压到输入框下方，看着像已经发出去了。
    ui.slots.register('shell.composer', { id: 'composer.notices', order: 40 }, NoticeStrip)
    ui.slots.register('shell.composer', { id: 'composer.queue', order: 45 }, QueueDock)
    ui.slots.register('shell.composer', { id: 'composer.box', order: 50 }, ComposerBox)
    // 模式（预设）那颗 2026-11-06 从输入区底栏搬到**会话标题旁**（用户指定）：底栏让给「输入」
    // 这件事本身。order 10——排在「智能体团队」钮（同槽 order 20）前面：标题旁从左到右读作
    // 「新会话 · 标准模式 · 智能体团队」，模式贴着会话名，团队靠着右缘（用户 2026-11-06 指定）。
    ui.slots.register('shell.header.lead', { id: 'composer.preset', order: 10 }, PresetChip)
  },
})

/**
 * 创建进度卡片上那一行：git 输出的**最后一条非空行**，压到 120 字。
 *
 * 为什么只给一行：卡片是单行的（`composer-readonly-body`），整段 git 输出（大仓库能上百行）
 * 只能给「它还在动」这一个信息。要看全文就去面板里翻——创建结束后会话首条记录里也有。
 */
function lastOutputLine(output: string): string {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const last = lines.at(-1) ?? ''
  return last.length > 120 ? `${last.slice(0, 120)}…` : last
}

/**
 * 采集侧那几个错误码的中文（**字面量取词**）。
 *
 * 为什么不用一张「码 → 键」的表再 `t(表[码])`：界面文案闸门（`ui-locale-test`）只认源码里
 * 字面的 `t('...')`，动态拼出来的键在它眼里就是「没人用的键」，会当场红。
 *
 * 只列界面真会遇到的八类；其余（网络、限流、密钥…）由宿主直接回一句能读的话，界面原样显示。
 */
function voiceFaultText(code: string): string {
  switch (code) {
    case 'audio_too_short':
      return t('voice.error.tooShort')
    case 'silent':
      return t('voice.error.silent')
    case 'quiet':
      return t('voice.error.quiet')
    case 'audio_too_long':
      return t('voice.error.tooLong')
    case 'permission_denied':
      return t('voice.error.permissionDenied')
    case 'device_missing':
      return t('voice.error.deviceMissing')
    case 'device_busy':
      return t('voice.error.deviceBusy')
    // 四类「换个通道才管用」的失败：重试没有意义，文案直接说该改哪里。
    case 'endpoint_missing':
      return t('voice.error.endpointMissing')
    case 'quota_exceeded':
      return t('voice.error.quotaExceeded')
    case 'invalid_audio':
      return t('voice.error.invalidAudio')
    case 'timeout':
      return t('voice.error.timeout')
    default:
      return t('voice.error.failed')
  }
}

/** 系统设置里与麦克风有关的那一页（原生桥 `openOsSettings` 的两个枚举值）。 */
type VoiceSettingsTarget = 'sound' | 'privacy-microphone'

/**
 * 这条失败该把用户送去哪个系统设置页。
 *
 * 分工照着 ZCode 的规格（`docs/chat/composer-voice-input.md` 的失败表）：
 *   - 没有设备 / 打不开：声音输入页（换设备、看有没有被别的程序独占）；
 *   - 没权限 / 收到全零采样：麦克风隐私页（Windows 那两个开关就在这里）。
 *
 * `silent` 归到隐私页是有讲究的：整段采样全为 0 十有八九是系统没放行，而不是麦克风坏了。
 * 其余失败（网络、密钥、端点）与设备无关，不给按钮——把人送去系统设置只会更糊涂。
 */
function voiceSettingsTarget(code: string): VoiceSettingsTarget | null {
  switch (code) {
    case 'device_missing':
    case 'device_busy':
      return 'sound'
    case 'permission_denied':
    case 'silent':
      return 'privacy-microphone'
    default:
      return null
  }
}

/** `+` 菜单每行左侧图标（按条目类别取；图标住在壳的基元库里，与宿主数据分开）。 */
function addIconOf(kind: AddRow['kind']): (props: { size?: number }) => ReactNode {
  switch (kind) {
    case 'attach':
      return IconPaperclip
    case 'goal':
      return IconTarget
    case 'workflow':
      return IconWorkflow
    case 'plan':
      return IconPlan
    case 'draw':
      return IconImage
    case 'skill':
      return IconSpark
    case 'file':
      return IconFile
    case 'session':
      return IconNewChat
  }
}

function ComposerBox(): ReactNode {
  const channel = useHostChannel()
  const turnState = useHostSelector(readTurnState)
  const blocked = useHostSelector(readHasApproval)
  const queuedCount = useHostSelector(readInboxCount)
  const permissionPresets = useHostSelector(readPermissionPresets, samePermissionPresets)
  const git = useHostSelector(readGit, sameGit)
  const draftKey = useHostSelector(readSessionPath)
  /**
   * 这条会话有没有能接住输入的一方（2026-11-19）：收工的队友、一次性的子智能体没有。
   * 读到 false 时整张输入卡片换成一行说明（下面 render 里那条早返回）——不给一个
   * 「敲完发现被吞」的输入框。
   */
  const acceptsInput = useHostSelector(readAcceptsInput)
  /**
   * 这条会话的工作目录还在不在（2026-12-05）：工作树被删之后，会话仍能打开、历史仍能看，
   * 但发出去的话没有地方落。为真时整张输入卡换成一行说明。
   */
  const cwdMissing = useHostSelector(readCwdMissing)
  /** 工作树的创建进度（宿主 `surfaces.worktree`）；插件没开 / 老宿主时是 undefined。 */
  const worktreeSurface = useHostSelector(readWorktree, sameWorktree)
  /** 语音输入那片：配没配、单次上限多少。缺席 = 插件没开，麦克风钮不画。 */
  const voice = useHostSelector(readVoice, sameVoice)
  /** `+` 菜单的「会话」分组：快照里的会话清单与刷新状态。 */
  const sessions = useHostSelector(readSessions)
  const sessionsLoading = useHostSelector(readSessionsLoading)
  /** 当前协作模式（空串 = 宿主没有模式投影）：`+` 菜单据此决定计划模式那一行。 */
  const modeCurrent = useHostSelector(readModeCurrent)
  /**
   * 「这次发送要不要新建一条独立工作树」。
   *
   * 只属于这一份草稿、不记住上次的选择：这是「这一条要隔离」的一次性决定，记住它会让人
   * 在某天莫名发现自己在工作树里改了一整天。
   */
  const [worktreeOn, setWorktreeOn] = useState(false)
  /** 工作树的检出起点（null = 当前 HEAD）；只在 worktreeOn 时有意义。 */
  const [worktreeRef, setWorktreeRef] = useState<string | null>(null)
  /** 正在创建的那一条（同一时刻最多一条：一次发送只建一条树）。 */
  const creating = worktreeSurface?.creations[0] ?? null

  const [text, setText] = useState('')
  const [fault, setFault] = useState<string | null>(null)
  /**
   * 这条错误能不能一键跳去系统设置（`null` = 与设备无关，不给按钮）。
   *
   * 与 `fault` 并排声明，是因为两者必须一起看：那颗「打开系统设置」只属于麦克风那几条
   * 错误（见 `showFault`）。放在语音那一段声明，会让「新错误要不要撤掉旧按钮」变成一条
   * 跨半屏的暗约定——2026-12-14 现场就是它挂了整整一轮，工作树报错旁边还站着声音设置入口。
   */
  const [voiceFaultTarget, setVoiceFaultTarget] = useState<VoiceSettingsTarget | null>(null)
  /** 这次失败值不值得给一颗「重试」：与设备无关且可能重试的失败才给（F-31）。 */
  const [voiceRetryable, setVoiceRetryable] = useState(false)
  /**
   * 报错行唯一的口子：除了麦克风自己那几条，任何新报错都先把上一颗「打开系统设置」与
   * 「重试」撤掉（F-31）。
   *
   * 麦克风的三条失败路径直接调 `setFault` 并同时设置 `voiceFaultTarget` / `voiceRetryable`
   * （它们才该有那两颗钮），顺序在 setFault 之后写回。
   */
  const showFault = useCallback((message: string | null) => {
    setVoiceFaultTarget(null)
    setVoiceRetryable(false)
    setFault(message)
  }, [])
  const [sending, setSending] = useState(false)
  /** 待发附件（上传中带进度，上传完带宿主引用；会话切换时随草稿一起搬运）。 */
  const [attachments, setAttachments] = useState<readonly DraftAttachment[]>([])
  /** 有文件悬在 `.composer` 上方（拖拽高亮走 `data-drag`，样式由壳统一写）。 */
  const [dragOver, setDragOver] = useState(false)
  /**
   * 正在放大查看的那张贴图。贴图是 dataURL，浏览器不许顶层跳 `data:`，
   * 所以只能自己开浮层——组件在 `ui-primitives/image-lightbox`。
   */
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null)
  // 权限预设这根旋钮的浮层：与模型/档位合体的那一张、分支菜单互斥（开一根把其余的收掉，旧界面同款）。
  const [permOpen, setPermOpen] = useState(false)
  // 分支菜单（输入框上方那一行那颗钮）：与上面两根旋钮的浮层互斥，同一时刻只开一个。
  const [branchOpen, setBranchOpen] = useState(false)
  /**
   * `+`「添加」菜单（对照 ZCode 的加号菜单）：一次打开拉齐命令目录、技能、工具目录、
   * 工作区文件；会话清单从快照读（`refreshSessions` 触发刷新）。互斥规则与其它浮层一致：
   * 开这一张就把权限 / 分支 / 模型浮层与 `/`、`@` 面板都收掉。
   */
  const [addOpen, setAddOpen] = useState(false)
  /**
   * 当前高亮的行 key（不是下标）：命令 / 工具 / 技能等分组异步到达、行集合变短变长后，
   * 存下标会让高亮漂到别的行上（F-10）。渲染与键盘都用 key 找回当前下标。
   */
  const [addAtKey, setAddAtKey] = useState<string | null>(null)
  const addPopRef = useRef<HTMLDivElement | null>(null)
  const [addCommands, setAddCommands] = useState<readonly UiCommandView[] | null>(null)
  const [addSkills, setAddSkills] = useState<readonly AddSkill[] | null>(null)
  const [addSkillsLoading, setAddSkillsLoading] = useState(false)
  const [addSkillsError, setAddSkillsError] = useState<string | null>(null)
  const [addTools, setAddTools] = useState<readonly AddTool[] | null>(null)
  const [addFileList, setAddFileList] = useState<readonly string[] | null>(null)
  const [addFilesLoading, setAddFilesLoading] = useState(false)
  const [addFilesError, setAddFilesError] = useState<string | null>(null)
  /** 打开菜单那一刻输入框的选区：点击按钮会抢焦点，选中后按它把内容插回原位。 */
  const addSelection = useRef<{ start: number; end: number }>({ start: 0, end: 0 })
  /** 本机文件选择器：菜单「附件」行点它（与粘贴 / 拖拽共用 addFiles 管线）。 */
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  /** 打开批次号：关掉菜单 / 再打开后，旧请求的迟到回包不写进新菜单。 */
  const addRequest = useRef(0)

  // 模型 / 思考档位（一颗合并 chip + 三层浮层）：状态仍住在这个组件里，代码在 model-controls.tsx。
  const controls = useModelControls({
    channel,
    onFault: showFault,
    onTakeOver: () => {
      setPermOpen(false)
      setBranchOpen(false)
      setAddOpen(false)
    },
  })

  /**
   * 顶栏那颗模式（预设）钮不在这个组件里：它打开时要收掉输入区这几张浮层——「同一时刻只开
   * 一张」这条口径跨了组件，只能走窗口事件（与 `shell.settings.open` 同一条先例）。
   *
   * 监听只挂一次，回调经 ref 取最新一版（首帧的闭包会把当时的 state 钉死）。
   */
  const closePops = useRef<() => void>(() => undefined)
  useEffect(() => {
    closePops.current = (): void => {
      setPermOpen(false)
      setBranchOpen(false)
      setAddOpen(false)
      controls.close()
    }
  })
  useEffect(() => {
    const onPresetOpen = (): void => {
      closePops.current()
    }
    window.addEventListener('shell.preset.open', onPresetOpen)
    return () => {
      window.removeEventListener('shell.preset.open', onPresetOpen)
    }
  }, [])

  const area = useRef<HTMLTextAreaElement | null>(null)
  // 把「写字 + 聚焦」挂到模块级口子上（服务表在 apply 阶段已经提供出去，见文件头）。
  useEffect(() => {
    insertDraft = (value: string): void => {
      setText(value)
      const node = area.current
      if (node === null) return
      node.focus()
      node.setSelectionRange(value.length, value.length)
    }
    return () => {
      insertDraft = null
    }
  }, [])
  const history = useRef<string[]>([])
  const [historyAt, setHistoryAt] = useState<number | null>(null)
  /** 每会话一份草稿（正文 + 本机历史），切会话时整份换入换出；归属规则见 draft.ts。 */
  const drafts = useRef(DRAFT_STORE)
  /**
   * 宿主镜像是否已经完成首次合并（getUiPrefs 回来，或读失败/旧宿主降级）。
   * 水合完成前不能把空正文写进 DRAFT_STORE / 宿主镜像，否则会把 settings.json 里的
   * 当前会话草稿当成「本地已存在」而跳过，甚至用空表把它覆盖掉。
   */
  const [hydrated, setHydrated] = useState(false)
  const hydratedRef = useRef(false)
  const draftSessionId = useHostSelector(readSessionId)
  const draftCwd = useHostSelector(readDraftCwd)
  const draftUnsaved = useHostSelector(readSessionUnsaved)
  const draftScope = draftScopeOf({
    sessionPath: draftKey,
    sessionId: draftSessionId,
    cwd: draftCwd,
    unsaved: draftUnsaved,
  })
  const draftScopeRef = useRef(draftScope)

  /**
   * 把一条附件的变化写回**所有**草稿存档。
   *
   * 为什么不是只改当前 state：上传是异步的，用户完全可能在上传途中切到别的会话；那时
   * 当前 state 已经是另一份草稿，只有存档里那一份需要被补上「传完了 / 抽到几帧」。
   * 切回来才能看到正确结果。
   *
   * @param id 附件 id
   * @param patch 要合并的字段；`null` = 从存档里摘掉（手动移除 / 上传失败）
   */
  const patchDraftsAttachment = (id: string, patch: Partial<DraftAttachment> | null): void => {
    for (const [key, draft] of drafts.current) {
      const list = draft.attachments
      if (list === undefined || !list.some((item) => item.id === id)) continue
      const next =
        patch === null
          ? list.filter((item) => item.id !== id)
          : list.map((item) => (item.id === id ? { ...item, ...patch } : item))
      drafts.current.set(key, { ...draft, attachments: next })
    }
    scheduleComposerDraftsSave(drafts.current)
  }

  /** 当前 state 与所有草稿存档一起改（上传进度、元数据回填都走它）。 */
  const updateAttachment = (id: string, patch: Partial<DraftAttachment>): void => {
    setAttachments((list) => list.map((item) => (item.id === id ? { ...item, ...patch } : item)))
    patchDraftsAttachment(id, patch)
  }

  /** 手动移除一条附件：先释放还在上传时创建的本机预览地址，再从界面与存档里摘掉。 */
  const removeAttachment = (id: string): void => {
    const target = attachments.find((item) => item.id === id)
    if (target?.localUrl !== undefined) URL.revokeObjectURL(target.localUrl)
    setAttachments((list) => list.filter((item) => item.id !== id))
    patchDraftsAttachment(id, null)
  }

  /** 提交成功后把当前会话草稿里的附件清空（正文由 `setText('')` 负责）。 */
  const clearDraftAttachments = (): void => {
    for (const item of attachments) {
      if (item.localUrl !== undefined) URL.revokeObjectURL(item.localUrl)
    }
    setAttachments([])
    const key = draftScopeRef.current.key
    const saved = drafts.current.get(key)
    if (saved !== undefined) drafts.current.set(key, { ...saved, attachments: [] })
    scheduleComposerDraftsSave(drafts.current)
  }

  const working = turnState !== 'idle'
  /**
   * 工作树那颗钮什么时候出现：宿主有这一片（插件装着）+ 当前目录确实是 git 仓库 + 这一轮没在跑。
   *
   * 三个条件缺一不可：非 git 项目建不出树；正在跑的时候建树会把当前回合和新建的会话搅在
   * 一起（首条消息不知道该进哪条）。写在 `working` 之后是必须的——它要用这个值。
   */
  const worktreeVisible = worktreeSurface !== undefined && git.repo && !working
  /**
   * 钮画出来、但点不动：这个仓库一个提交都没有（`git.headMissing`）。
   *
   * 工作树要先解析起点（默认 HEAD）才建得出来。`git init` 之后还没提交，或者 clone / fetch
   * 半途失败（HEAD 停在 `refs/heads/.invalid`）的仓库，点发送只会换来一句「解析不到起点：
   * HEAD」。钮藏起来会让人以为功能被砍了，能点又必然失败——所以照画、置灰、tooltip 说清原因。
   */
  const worktreeBlocked = git.headMissing === true

  // 换了工作区 / 仓库没了 / 这一轮开跑：工作树开关与起点选择一起撤掉，别留一个看不见的勾选态。
  useEffect(() => {
    if (!worktreeVisible && worktreeOn) {
      setWorktreeOn(false)
      setWorktreeRef(null)
    }
  }, [worktreeVisible, worktreeOn])

  // 仓库没有 HEAD（或换到了这种仓库）：置灰的勾选态点不掉，一并撤掉（F-28）。
  useEffect(() => {
    if (worktreeBlocked && (worktreeOn || worktreeRef !== null)) {
      setWorktreeOn(false)
      setWorktreeRef(null)
    }
  }, [worktreeBlocked, worktreeOn, worktreeRef])

  /**
   * 挂回来时先捡回进程存档里那一份（只捡一次）。
   *
   * 与下面那条「随打随存」配对：卸载时 state 没了，存档还在；重挂时用存档还原正文、
   * 历史与待发附件。之后一律以输入框为准，不再回读——否则用户删掉的字符会被存档拽回来。
   */
  const restored = useRef(false)
  useEffect(() => {
    if (restored.current) return
    restored.current = true
    const key = draftScopeRef.current.key
    if (key === '') return
    const saved = DRAFT_STORE.get(key)
    if (saved === undefined) return
    setText(saved.value)
    history.current = [...saved.history]
    setAttachments([...(saved.attachments ?? [])])
    // 只在这一个组件实例的第一次提交后跑：draftScope / setText 都是稳定引用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 关页/失焦/卸载时把防抖里的草稿立即写掉，避免最后 300ms 的输入丢在内存里。
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const flush = (): void => flushComposerDrafts()
    window.addEventListener('pagehide', flush)
    window.addEventListener('blur', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('blur', flush)
      flush()
    }
  }, [])

  // 宿主镜像：桌面壳每次启动换随机端口，localStorage 按源隔离；启动时把 settings.json
  // 里那份合并回来（只补本地没有的 key），写入时同步镜像一份给宿主。
  useEffect(() => {
    let lastSent = ''
    setComposerDraftsHostSaver((drafts) => {
      // 水合完成前不写宿主：空表/空占位会把 settings.json 里的草稿清掉。
      if (!hydratedRef.current) return
      const payload = JSON.stringify(drafts)
      if (payload === lastSent) return
      lastSent = payload
      void channel.invoke('setUiPrefs', [{ composerDrafts: drafts }]).catch(() => undefined)
    })
    let disposed = false
    void channel
      .invoke<{ composerDrafts?: Record<string, unknown> }>('getUiPrefs')
      .then((prefs) => {
        if (disposed) return
        const added = mergeHostComposerDrafts(DRAFT_STORE, prefs?.composerDrafts)
        hydratedRef.current = true
        setHydrated(true)
        if (added === 0) return
        const key = draftScopeRef.current.key
        const saved = key === '' ? undefined : DRAFT_STORE.get(key)
        if (saved === undefined) return
        // 只有用户还没开始打字/加附件时才把宿主镜像填进来，避免覆盖正在输入的内容。
        setText((current) => (current === '' ? saved.value : current))
        if (history.current.length === 0) history.current = [...saved.history]
        setAttachments((current) => (current.length === 0 ? [...(saved.attachments ?? [])] : current))
      })
      .catch(() => {
        if (disposed) return
        // 旧宿主/通道失败也视为水合完成：本地存档照常工作，不能永远不落盘。
        hydratedRef.current = true
        setHydrated(true)
      })
    return () => {
      disposed = true
      setComposerDraftsHostSaver(null)
    }
  }, [channel])

  /**
   * 随打随存：每次正文或附件变化都往进程存档写一份。
   *
   * 必须在「换会话」那段**之前**声明——effect 按声明顺序跑，换会话那一拍要先按**旧**归属
   * 存下旧草稿（`draftScopeRef.current` 还没更新），再让 carryDraft 搬运。顺序反过来，
   * 旧正文会先被写进新会话那一格。
   */
  useEffect(() => {
    if (!hydrated) return
    const key = draftScopeRef.current.key
    if (key === '') return
    // 先删再插：Map 保序，正在编辑的草稿排到表尾，超 50 份时淘汰的是最久没动的那条。
    DRAFT_STORE.delete(key)
    DRAFT_STORE.set(key, { value: text, history: history.current, attachments })
    scheduleComposerDraftsSave(DRAFT_STORE)
  }, [text, attachments, hydrated])

  /**
   * 换会话时换草稿（对照旧界面 `Composer.tsx` 的 `draftsRef`）。
   *
   * 为什么必须有：组件不随会话重挂，`text` 是单个 state。不换的话，在会话 A 里打了一半的
   * 话会跟着你进会话 B，回车就发错了会话——这是会真丢事的错，不只是显示问题。
   *
   * 归属按 {@link draftScopeOf} 算：**还没发过消息的会话草稿记在工作区名下**，所以
   * 「新会话里写了半截话 → 切走 → 再点新会话」能把话捡回来（0.6.70 报障）。搬运规则
   * （含「同一条会话刚落盘就把工作区那一格清掉」）在 `carryDraft` 里，由探针逐条钉住。
   *
   * 游标一律归零：换了一份历史，上下键从头开始。
   */
  useEffect(() => {
    if (draftScopeRef.current.key === draftScope.key) return
    const next = carryDraft(drafts.current, draftScopeRef.current, draftScope, {
      value: text,
      history: history.current,
      attachments,
    })
    draftScopeRef.current = draftScope
    if (hydratedRef.current) scheduleComposerDraftsSave(drafts.current)
    setText(next.value)
    history.current = [...next.history]
    setAttachments([...(next.attachments ?? [])])
    setHistoryAt(null)
  }, [draftScope.key, draftScope.sessionId, draftScope.unsaved, text, attachments])

  /**
   * 工作树开关与起点按会话隔离（F-28）：换到另一条会话时撤掉，别把仓库 A 的勾选 /
   * 起点带到仓库 B。同一条未落盘会话刚发出第一条消息（key 从 `new:<cwd>` 变 sessionPath）
   * 不算换会话——判据与 carryDraft 的 sameSessionSettled 一致。
   */
  const worktreeScopeRef = useRef(draftScope)
  useEffect(() => {
    const previous = worktreeScopeRef.current
    if (previous.key === draftScope.key) return
    worktreeScopeRef.current = draftScope
    const sameSessionSettled =
      previous.unsaved &&
      !draftScope.unsaved &&
      previous.sessionId !== '' &&
      previous.sessionId === draftScope.sessionId
    if (sameSessionSettled) return
    setWorktreeOn(false)
    setWorktreeRef(null)
  }, [draftScope.key, draftScope.sessionId, draftScope.unsaved])

  // 输入框跟着内容长高，封顶 200px（超出在框内滚）。
  useEffect(() => {
    const node = area.current
    if (node === null) return
    node.style.height = 'auto'
    node.style.height = `${String(Math.min(node.scrollHeight, MAX_INPUT_HEIGHT))}px`
  }, [text])


  /**
   * 提交一条消息。
   *
   * 插话（Ctrl+Enter）分两步，照旧界面 `App.tsx:553` 的口径：先把消息按普通路径提交，
   * 再让宿主把「队尾那一条」提到队首并打断当前回合。下标按提交那一刻队列的长度算——
   * 新的一条必然排在队尾，而队伍只会从尾巴长出来，所以这个下标在两步之间不会漂。
   */
  const send = (steer: boolean): void => {
    // 菜单开着、而且已经在打名字：Enter 采纳高亮项再执行（与 TUI 的 panelOpen 分支同口径，
    // `↑↓` 换一条再回车就是跑那条）。只打了一个 `/` 时不采纳——那会把「看一眼清单」
    // 变成「跑第一条」（第一条是 /new，凭空多一个会话），原文交给宿主落到 /help，
    // 与 TUI 的裸 `/` 行为也一致。
    const typed = text.trim()
    const picked = command.open && typed !== '/' ? (command.insertText()?.trim() ?? null) : null
    const value = picked ?? typed
    if (blocked || sending) return
    // 实时语音还在录 / 识别中：先收尾，等最终文本写进输入框后再按最新内容发（ZCode 的
    // settle('submit') 同口径）。等待由 voiceState 变回 idle 的 effect 接着走。
    if (voiceState !== 'idle' && voiceStreamingRef.current) {
      pendingSendRef.current = { steer }
      if (voiceState === 'recording') void stopVoice()
      return
    }
    // 正文为空但有附件也算能发（只发一张图不写字是常见用法）。
    if (value === '' && attachments.length === 0) return
    // 正在识别（批量）：这时候发出去的是「还没收到识别结果」的那一版，等它回来再说。
    // （按钮同时是禁用的；这里再拦一道是因为回车与快捷键也会走到这条路径。）
    if (voiceState === 'transcribing') return
    // 要收输入的命令（`/review`）：回车只把 `/<名字> ` 补进输入框并给一行提示，**不执行**。
    // 用户接着写要求，再按一次回车才带着要求跑。带附件时不走这条路：命令没有图可带，
    // 用户贴了图就是在发内容（与下面那条规矩一致）。
    const claim = attachments.length === 0 ? command.claim(value) : null
    if (claim !== null) {
      showFault(null)
      command.adopt(claim.insert)
      return
    }
    // 带附件时不走命令：命令没有图可带，用户贴了图就是在发内容（与旧界面 App.tsx 同一条规矩）。
    if (value.startsWith('/') && attachments.length === 0) {
      // 回车就是「我要跑这一条」：候选面板当场收起。以前只清文本、不收面板，于是
      // 命令已经执行了、面板还挂在输入框上方等下一句（2026-10-27 报障第一条）。
      command.hide()
      // 命令走界面通道的受限派发 `runUiCommand`：能跑的名字钉在宿主那份 `shell: true`
      // 清单上（见宿主 packages/commands-core/commands-completion.ts），清单外的名字由宿主明确报错。
      // 输出（/status、/diff、/usage…）是宿主写进会话的系统条目，与 TUI 同一份。
      const target = value
      showFault(null)
      void channel
        .invoke<boolean>('runUiCommand', [target])
        .then(() => {
          history.current = [...history.current.filter((item) => item !== target), target].slice(-HISTORY_LIMIT)
          setHistoryAt(null)
          setText('')
        })
        .catch((reason: unknown) => {
          const message = reason instanceof Error ? reason.message : String(reason)
          showFault(
            PROTOCOL_DENIED_MARKS.some((mark) => message.includes(mark))
              ? t('error.commandUnsupported')
              : message,
          )
        })
      return
    }
    // 还有附件在传：这一刻发出去只能发个半成品，明确拦下。
    if (attachments.some((item) => item.uploading !== null)) {
      showFault(t('error.uploading'))
      return
    }
    // 独立工作树：这次发送先建树、在树里开会话、再把首条消息发出去（宿主一步做完）。
    // 为什么不走 submit 再补建：会话已经切过去了才建树，等于把首条消息发在旧目录里。
    if (worktreeOn) {
      // 勾上之后仓库才变坏（换了工作区、仓库被重置）：当场说清楚，别去建一棵必失败的树。
      if (worktreeBlocked) {
        showFault(t('worktree.noHead'))
        return
      }
      if (value.startsWith('/')) {
        // 首条消息是 slash 命令时宿主没法在树里跑它（命令要读的配置属于项目主目录）。
        showFault(t('worktree.noCommand'))
        return
      }
      const payload = composeSubmit(attachments)
      setSending(true)
      showFault(null)
      void (async () => {
        try {
          await channel.invoke(
            'createWorktreeSession',
            [
              {
                repo: draftCwd,
                ...(worktreeRef === null ? {} : { ref: worktreeRef }),
                text: value,
                ...(payload.images.length > 0 ? { images: payload.images } : {}),
                ...(payload.files.length > 0 ? { files: payload.files } : {}),
              },
            ],
            { timeoutMs: WORKTREE_CREATE_TIMEOUT_MS },
          )
          // 首条消息已经跟着建树一起发出去了：这里只清输入框，会话由宿主切过去。
          if (value !== '') {
            history.current = [...history.current.filter((item) => item !== value), value].slice(-HISTORY_LIMIT)
          }
          setHistoryAt(null)
          setText('')
          clearDraftAttachments()
          // 开关是一次性的：下一次发送回到「在当前目录」，不偷偷延续上一次的选择。
          setWorktreeOn(false)
          setWorktreeRef(null)
          void channel.invoke('refreshSessions').catch(() => undefined)
        } catch (reason) {
          showFault(reason instanceof Error ? reason.message : String(reason))
        } finally {
          setSending(false)
        }
      })()
      return
    }
    const payload = composeSubmit(attachments)
    const steerIndex = steer && working ? queuedCount : null
    setSending(true)
    showFault(null)
    void (async () => {
      try {
        // 没有附件时保持老调用形状（只传正文）；有图没文件就省掉第三参。
        if (payload.files.length > 0) {
          await channel.invoke('submit', [value, payload.images, payload.files])
        } else if (payload.images.length > 0) {
          await channel.invoke('submit', [value, payload.images])
        } else {
          await channel.invoke('submit', [value])
        }
        // 只发图不写字时不往输入历史里塞一个空串（上下键翻到空行很怪）。
        if (value !== '') {
          history.current = [...history.current.filter((item) => item !== value), value].slice(-HISTORY_LIMIT)
        }
        setHistoryAt(null)
        // 新会话要等首条消息落盘才会出现在侧栏里：提交回来自会已经写盘，这时刷一次才有效。
        void channel.invoke('refreshSessions').catch(() => undefined)
        if (steerIndex !== null) {
          const done = await channel.invoke<boolean>('steerQueued', [steerIndex])
          if (done !== true) showFault(t('error.steerMissed'))
        }
        setText('')
        clearDraftAttachments()
        if (payload.dropped > 0) {
          showFault(t('error.imageLimit', { max: MAX_IMAGES, dropped: payload.dropped }))
        }
      } catch (reason) {
        showFault(reason instanceof Error ? reason.message : String(reason))
      } finally {
        setSending(false)
      }
    })()
  }

  // 待发语音的 effect 调的是最新一版 send（闭包里有最新的 text / attachments / 状态）。
  useEffect(() => {
    sendRef.current = send
  })

  const interrupt = (): void => {
    showFault(null)
    void channel.invoke('interrupt').catch((reason: unknown) => {
      showFault(reason instanceof Error ? reason.message : String(reason))
    })
  }

  /**
   * 切权限预设：写口在原生桥（界面通道刻意排除 `usePermissionPreset`，见 `UI_EXCLUDED`），
   * 与 `saveProvider` 那三件同一先例——一次换掉沙箱 + 权限模式 + 审阅者三件事，任一件都是
   * 安全闸门本身。桥不在时（浏览器页签 / 远程壳）给一句明确的话：那颗旋钮照旧画出来，
   * 只是点下去会说清为什么这一档改不了。
   */
  const choosePermissionPreset = (name: string, label: string): void => {
    setPermOpen(false)
    showFault(null)
    const native = getHostNative()
    if (!native.available) {
      showFault(t('error.presetNativeOnly'))
      return
    }
    void native
      .invoke('usePermissionPreset', [name])
      .then(() => {
        toastOk(t('toast.presetSwitched', { label }))
      })
      .catch((reason: unknown) => {
        showFault(t('error.presetFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
      })
  }

  /**
   * 切模式（预设）：走界面通道的 `usePreset`（它在放行面里——切模式不碰安全闸门，
   * 只换提示词与工具白名单）。**2026-11-06 起这段搬进顶栏那颗 `PresetChip`**：
   * 钮已经不在这个组件里，浮层与写口跟着它走（同一个写口、同一句回执）。
   */


  /** 上下键翻本机历史；翻到底回到草稿。 */
  /** @ 文件提及补全：track 跟输入走，pick 把候选替换进文本并落光标。 */
  const mention = useMention({
    channel,
    area,
    apply: (next, caret) => {
      setText(next)
      // 光标落位要等 React 把新值刷进 DOM：requestAnimationFrame 一拍后设。
      window.requestAnimationFrame(() => {
        area.current?.setSelectionRange(caret, caret)
      })
    },
  })

  /** `/` 命令菜单：候选表来自宿主的 `listUiCommands`（标了 `shell: true` 那批命令）。 */
  const command = useCommandMenu({
    channel,
    apply: (next, caret) => {
      setText(next)
      window.requestAnimationFrame(() => {
        area.current?.setSelectionRange(caret, caret)
      })
    },
    onUnavailable: () => {
      // 宿主没接这条路（老版本 / 远程档没放行）：说一句，别让「打了 / 什么都没发生」。
      showFault(t('error.commandChannel'))
    },
  })

  /**
   * `+` 添加菜单的状态与动作（对照 ZCode 的 ChatPromptActionMenu）：打开一次把
   * 命令目录 / 技能 / 工具目录 / 工作区文件都问一遍；会话走快照并在后台刷新。
   * 选中普通条目后把 `value` 插回打开时的选区，焦点与光标落回输入框。
   */
  const addSections = addOpen
    ? buildAddSections({
        text,
        commands: addCommands,
        skills: addSkills,
        skillsLoading: addSkillsLoading,
        skillsError: addSkillsError,
        tools: addTools,
        files: addFileList,
        filesLoading: addFilesLoading,
        filesError: addFilesError,
        sessions,
        sessionsLoading,
        currentSessionPath: draftKey,
        mode: modeCurrent,
      })
    : []
  const addRows = flattenAddRows(addSections)
  /** 当前高亮行的下标：按 key 找回，分组异步到达 / 行重排后不会漂到别的行（F-10）。 */
  const addAtFound = addAtKey === null ? -1 : addRows.findIndex((row) => row.key === addAtKey)
  const addAt = addAtFound >= 0 ? addAtFound : addRows.length > 0 ? 0 : -1

  /** 收起添加菜单并把焦点还给输入框（F-10：遮罩 / Esc / + 钮 / 选中行都走这里）。 */
  const closeAddMenu = useCallback((): void => {
    setAddOpen(false)
    area.current?.focus()
  }, [])

  // 高亮行始终滚进可视区：键盘上下移动、异步分组到达让高亮行下标变化时都触发（F-10）。
  useEffect(() => {
    if (!addOpen) return
    const node = addPopRef.current?.querySelector<HTMLElement>('.add-item.on')
    if (node === null || node === undefined) return
    const scrollable = node as HTMLElement & { scrollIntoView?: (options?: ScrollIntoViewOptions) => void }
    scrollable.scrollIntoView?.({ block: 'nearest' })
  }, [addOpen, addAt, addAtKey])

  const openAddMenu = (): void => {
    const node = area.current
    const start = node?.selectionStart ?? text.length
    const end = node?.selectionEnd ?? start
    addSelection.current = { start, end }
    setPermOpen(false)
    setBranchOpen(false)
    controls.close()
    command.hide()
    mention.close()
    setAddAtKey(null)
    setAddOpen(true)
    const request = ++addRequest.current
    setAddCommands(null)
    setAddSkills(null)
    setAddSkillsLoading(true)
    setAddSkillsError(null)
    setAddTools(null)
    setAddFileList(null)
    setAddFilesLoading(true)
    setAddFilesError(null)
    void channel
      .invoke<UiCommandView[]>('listUiCommands')
      .then((list) => {
        if (request !== addRequest.current) return
        setAddCommands(Array.isArray(list) ? list : [])
      })
      .catch(() => {
        if (request === addRequest.current) setAddCommands([])
      })
    void channel
      .invoke<AddSkill[]>('listSkills')
      .then((list) => {
        if (request !== addRequest.current) return
        setAddSkills(Array.isArray(list) ? list : [])
        setAddSkillsLoading(false)
      })
      .catch((reason: unknown) => {
        if (request !== addRequest.current) return
        setAddSkills([])
        setAddSkillsLoading(false)
        setAddSkillsError(reason instanceof Error ? reason.message : String(reason))
      })
    void channel
      .invoke<AddTool[]>('listTools')
      .then((list) => {
        if (request === addRequest.current) setAddTools(Array.isArray(list) ? list : [])
      })
      .catch(() => {
        if (request === addRequest.current) setAddTools([])
      })
    void listWorkspaceFiles(channel)
      .then((files) => {
        if (request !== addRequest.current) return
        setAddFileList(files)
        setAddFilesLoading(false)
      })
      .catch((reason: unknown) => {
        if (request !== addRequest.current) return
        setAddFileList([])
        setAddFilesLoading(false)
        setAddFilesError(reason instanceof Error ? reason.message : String(reason))
      })
    void channel.invoke('refreshSessions').catch(() => undefined)
    window.requestAnimationFrame(() => {
      const target = area.current
      if (target === null) return
      target.focus()
      target.setSelectionRange(start, end)
    })
  }

  const moveAddMenu = (delta: number): void => {
    if (addRows.length === 0 || addAt < 0) return
    let next = addAt
    for (let step = 0; step < addRows.length; step += 1) {
      next = (next + delta + addRows.length) % addRows.length
      const row = addRows[next]
      if (row !== undefined && row.disabled !== true) {
        setAddAtKey(row.key)
        return
      }
    }
  }

  const runAddRow = (row: AddRow): void => {
    if (row.disabled === true) return
    if (row.kind === 'attach') {
      closeAddMenu()
      fileInputRef.current?.click()
      return
    }
    if (row.kind === 'plan') {
      closeAddMenu()
      void channel.invoke('setMode', [row.value]).catch((reason: unknown) => {
        showFault(t('add.error.mode', { message: reason instanceof Error ? reason.message : String(reason) }))
      })
      window.requestAnimationFrame(() => {
        area.current?.focus()
      })
      return
    }
    const applied = applyAddRow(row, text, addSelection.current)
    closeAddMenu()
    setHistoryAt(null)
    setText(applied.value)
    window.requestAnimationFrame(() => {
      const target = area.current
      if (target === null) return
      target.focus()
      target.setSelectionRange(applied.caret, applied.caret)
    })
  }

  // Esc 在任何焦点下都能收起添加菜单（点开按钮后焦点可能在别处）；输入框里那条分支会先拦。
  useEffect(() => {
    if (!addOpen) return undefined
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      event.preventDefault()
      closeAddMenu()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [addOpen, closeAddMenu])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // `+` 添加菜单开着时，↑↓/Tab/Enter/Space/Esc 先归它（不进历史、不发送、不插空格）。
    if (addOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        moveAddMenu(event.key === 'ArrowDown' ? 1 : -1)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab' || event.key === ' ') {
        event.preventDefault()
        event.stopPropagation()
        const row = addRows[addAt]
        if (row !== undefined) runAddRow(row)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeAddMenu()
        return
      }
    }
    // 命令位（行首一个 /）里 @ 提及不会亮，两者同时开的情况只有 `/review @x` 这种
    // 参数阶段的提及——那时菜单自己已经关了。
    if (command.open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        command.move(event.key === 'ArrowDown' ? 1 : -1)
        return
      }
      if (event.key === 'Tab') {
        event.preventDefault()
        event.stopPropagation()
        command.pick()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        command.close()
        return
      }
    }
    // @ 文件补全面板开着时，↑↓/Tab/Enter/Esc 先归它（不进历史、不发送）。
    if (mention.open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        mention.move(event.key === 'ArrowDown' ? 1 : -1)
        return
      }
      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        mention.pick()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        mention.close()
        return
      }
    }
    if (event.key === 'Backspace' && text === '' && attachments.length > 0) {
      // 输入框空着时退格 = 摘掉最后一条附件（与聊天软件的常用手感一致）。
      event.preventDefault()
      const last = attachments[attachments.length - 1]
      if (last !== undefined) removeAttachment(last.id)
      return
    }
    if (event.key === 'Enter') {
      if (event.shiftKey || event.nativeEvent.isComposing) return
      event.preventDefault()
      send(event.ctrlKey || event.metaKey)
      return
    }
    if (event.key === 'ArrowUp' && (text === '' || historyAt !== null) && history.current.length > 0) {
      event.preventDefault()
      const next = historyAt === null ? history.current.length - 1 : Math.max(0, historyAt - 1)
      setHistoryAt(next)
      setText(history.current[next] ?? '')
      return
    }
    if (event.key === 'ArrowDown' && historyAt !== null) {
      event.preventDefault()
      const next = historyAt + 1
      if (next >= history.current.length) {
        setHistoryAt(null)
        setText('')
      } else {
        setHistoryAt(next)
        setText(history.current[next] ?? '')
      }
    }
  }

  /**
   * 输入框每次变化都问两句：光标处是 `/` 命令名（菜单亮出来）还是 `@` 文件提及。
   * 命令位里不提文件：`/review 关注点` 的参数阶段才有 @，那时菜单自己已经关了。
   */
  const onTextChange = (value: string, caret: number): void => {
    // 用户开始打字就收尾（与宿主那边的「单写者」口径一致：编辑器只有一个人能写）。
    // 实时模式还要标记「用户接管」：之后的临时结果不再写回；最终结果只替换未被动过的语音文字。
    if (voiceState === 'recording' || voiceState === 'transcribing') {
      voiceUserTookOverRef.current = true
      if (voiceState === 'recording') void stopVoice()
    }
    textRef.current = value
    setText(value)
    setHistoryAt(null)
    if (addOpen) closeAddMenu()
    command.track(value, caret)
    if (commandQuery(value, caret) === null) mention.track(value, caret)
    else mention.close()
  }

  const sendable = text.trim() !== '' || attachments.length > 0
  // ── 语音输入（2026-12-05；2026-12-19 加实时流式）────────────────────────────
  // 三档状态（idle / recording / transcribing），两条路：
  //   - 实时通道（surfaces.voice.realtime）：宿主把 partial 经 `event: voice` 推回来，
  //     用 `voice-text.ts` 的受管区间整段替换；final 收尾，用户打字接管 / 发送 / Escape 照 ZCode；
  //   - 批量通道：录完整段一次 voiceTranscribe，结果用 insertAtCaret 插一次（设计稿 §4.1）。
  const [voiceState, setVoiceState] = useState<'idle' | 'recording' | 'transcribing'>('idle')
  const voiceCaptureRef = useRef<VoiceCapture | null>(null)
  const voiceAttemptRef = useRef<string>('')
  /** 识别结果插在哪：按下麦克风那一刻的光标（说话期间光标或内容都可能被别人挪走）。 */
  const voiceCaretRef = useRef<number>(0)
  /** 插入之后要把光标放回哪里：受控 textarea 写入后光标会跳到末尾，靠它拉回来。 */
  const pendingCaretRef = useRef<number | null>(null)
  const voiceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 「上次选的麦克风不在」这类中性告知：与错误分开，免得用户以为录音坏了。 */
  const [voiceHint, setVoiceHint] = useState('')
  const voiceHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * 录音电平的订阅者（波形组件自己订阅、只在自己组件内 setState）。
   *
   * 为什么不用一个数组 ref + 整个输入区重渲染：录音时每 100ms 进一格，塞进 ComposerBox 的
   * state 会让浮层、附件、历史记录跟着重画；照 ZCode 的做法把订阅放到波形组件内部。
   */
  const voiceLevelListenersRef = useRef(new Set<(peak: number) => void>())
  const subscribeVoiceLevel = useCallback((listener: (peak: number) => void) => {
    voiceLevelListenersRef.current.add(listener)
    return () => {
      voiceLevelListenersRef.current.delete(listener)
    }
  }, [])
  /** 语音是否配好（`surfaces.voice.configured`）：没配好不画麦克风钮。 */
  const voiceAvailable = voice?.configured === true
  /** 实时流式识别可用吗（宿主 `surfaces.voice.realtime`）：true 走流式，false 走批量。 */
  const voiceRealtime = voice?.realtime === true
  /** 当前这次录音走的是实时还是批量（在 startVoice 那一刻定死，录音中配置变了不影响）。 */
  const voiceStreamingRef = useRef(false)
  /** 实时识别的受管文字区间；null = 不是流式或已收尾。逻辑在 `./voice-text.ts`。 */
  const voiceRegionRef = useRef<VoiceTextRegion | null>(null)
  /** 用户已经开始打字：之后的临时结果不写回，最终结果只替换未被动过的语音文字。 */
  const voiceUserTookOverRef = useRef(false)
  /** 音频块必须按顺序到宿主：串行链保证后一块的 invoke 不会先到。 */
  const voiceSendChainRef = useRef<Promise<void>>(Promise.resolve())
  /** 录音 / 识别中点了发送：等最终文本写入后再发（ZCode 的 `settle('submit')` 同口径）。 */
  const pendingSendRef = useRef<{ steer: boolean } | null>(null)
  /** 最新一版 send 的引用（待发 effect 里调用，避免拿旧闭包）。 */
  const sendRef = useRef<(steer: boolean) => void>(() => undefined)
  /** 当前文本的同步读本：语音事件异步到达时，setText 的更新未必已渲染。 */
  const textRef = useRef(text)
  textRef.current = text
  /** 渲染期同步一份 voiceState：事件订阅只注册一次，闭包里要读最新状态。 */
  const voiceStateRef = useRef(voiceState)
  voiceStateRef.current = voiceState
  /** 改状态的同时同步 ref：语音事件可能在 React 下一次渲染前就到达。 */
  const setVoicePhase = useCallback((next: 'idle' | 'recording' | 'transcribing') => {
    voiceStateRef.current = next
    setVoiceState(next)
  }, [])

  const clearVoiceTimer = (): void => {
    if (voiceTimerRef.current !== null) {
      clearTimeout(voiceTimerRef.current)
      voiceTimerRef.current = null
    }
  }

  /** 写入一条实时中间结果：整段替换受管文字（`./voice-text.ts` 的规则）。 */
  const writeVoicePartial = useCallback((next: string): void => {
    const region = voiceRegionRef.current
    if (region === null) return
    const applied = applyVoiceText(textRef.current, region, next)
    if (applied.caret === null || applied.value === textRef.current) return
    textRef.current = applied.value
    voiceRegionRef.current = applied.region
    pendingCaretRef.current = applied.caret
    setText(applied.value)
  }, [])

  /** 用最终文本收尾（空串 = 删掉临时文字）；用户接管过就不移动光标。 */
  const commitVoiceText = useCallback((finalText: string): void => {
    const region = voiceRegionRef.current
    if (region === null) return
    voiceRegionRef.current = null
    const settled = settleVoiceText(textRef.current, region, finalText, {
      userTookOver: voiceUserTookOverRef.current,
    })
    if (settled.value !== textRef.current) {
      textRef.current = settled.value
      setText(settled.value)
      if (settled.caret !== null) pendingCaretRef.current = settled.caret
    }
  }, [])

  /** Escape / 取消：删掉语音文字并保留用户后缀（用户改过语音文字中间就不冒险删）。 */
  const dropVoiceText = useCallback((): void => {
    const region = voiceRegionRef.current
    voiceRegionRef.current = null
    if (region === null) return
    const removed = removeVoiceText(textRef.current, region)
    if (removed.value !== textRef.current) {
      textRef.current = removed.value
      setText(removed.value)
      if (removed.caret !== null) pendingCaretRef.current = removed.caret
    }
  }, [])

  /**
   * 实时语音事件（宿主经 SSE `event: voice` 推过来）：按 requestId 只认当前这次录音。
   *
   * `partial` 是完整快照；`final` 收尾；`error` 保留已写入的临时文字（变成普通文本）并报错。
   * 用户已接管输入后，临时结果一律丢弃（只等 final 替换未被动过的语音文字）。
   */
  useEffect(() => {
    const off = channel.onVoice?.((event) => {
      const requestId = voiceAttemptRef.current
      if (requestId === '' || event.requestId !== requestId) return
      if (event.type === 'started') return
      if (event.type === 'partial') {
        if (voiceUserTookOverRef.current || voiceStateRef.current !== 'recording') return
        writeVoicePartial(event.text)
        return
      }
      if (event.type === 'final') {
        commitVoiceText(event.text)
        voiceAttemptRef.current = ''
        voiceUserTookOverRef.current = false
        voiceStreamingRef.current = false
        setVoicePhase('idle')
        return
      }
      // error：已写入的临时文字保留为普通文本；清掉受管区间但不动文字。
      // 录音中收到错误（连接失败 / 服务端拒绝）：顺手把还在采的麦克风关掉。
      const live = voiceCaptureRef.current
      voiceCaptureRef.current = null
      live?.abort()
      if (voiceTimerRef.current !== null) {
        clearTimeout(voiceTimerRef.current)
        voiceTimerRef.current = null
      }
      voiceRegionRef.current = null
      voiceAttemptRef.current = ''
      voiceUserTookOverRef.current = false
      voiceStreamingRef.current = false
      setVoicePhase('idle')
      showFault(event.message)
      setVoiceRetryable(true)
    })
    return () => {
      off?.()
    }
  }, [channel, commitVoiceText, writeVoicePartial, showFault])

  /** 实时模式下点了发送：等最终文本落进输入框后，再走正常发送（含排队 / 工作树逻辑）。 */
  useEffect(() => {
    if (voiceState !== 'idle') return
    const pending = pendingSendRef.current
    if (pending === null) return
    pendingSendRef.current = null
    sendRef.current(pending.steer)
  }, [voiceState, text])

  /**
   * 显示一句中性告知，8 秒后自己消失。
   *
   * 为什么不用 `setFault`：那句红字是「出错了」，而「你选的麦克风不在线、我用了系统默认」
   * 是一次正常回落——红色会把人引去修一个没坏的东西。空串 = 立刻收起。
   */
  const showVoiceHint = (hint: string): void => {
    if (voiceHintTimerRef.current !== null) {
      clearTimeout(voiceHintTimerRef.current)
      voiceHintTimerRef.current = null
    }
    setVoiceHint(hint)
    if (hint === '') return
    voiceHintTimerRef.current = setTimeout(() => {
      setVoiceHint('')
      voiceHintTimerRef.current = null
    }, 8000)
  }

  // 组件卸载时收掉定时器与还在跑的采集 / 宿主会话（页面走了不该留一个悬着的 WebSocket）。
  useEffect(
    () => () => {
      if (voiceHintTimerRef.current !== null) {
        clearTimeout(voiceHintTimerRef.current)
        voiceHintTimerRef.current = null
      }
      if (voiceTimerRef.current !== null) {
        clearTimeout(voiceTimerRef.current)
        voiceTimerRef.current = null
      }
      const capture = voiceCaptureRef.current
      voiceCaptureRef.current = null
      capture?.abort()
      const requestId = voiceAttemptRef.current
      voiceAttemptRef.current = ''
      if (requestId !== '') void channel.invoke('voiceCancel', [requestId]).catch(() => undefined)
    },
    [channel],
  )

  /** 结束录音并转写：点停止、开始打字、到时长上限三条路都走这里。 */
  const stopVoice = async (): Promise<void> => {
    const capture = voiceCaptureRef.current
    if (capture === null) return
    voiceCaptureRef.current = null
    clearVoiceTimer()
    setVoicePhase('transcribing')
    const streaming = voiceStreamingRef.current
    const requestId = voiceAttemptRef.current
    try {
      const { pcm, stats } = await capture.stop()
      if (streaming) {
        // 尾块已由 onChunk 进发送队列；先等队列全部落地再发 finish，保证音频顺序。
        await voiceSendChainRef.current
        if (voiceAttemptRef.current !== requestId) return
        // 与批量同一套采集判定（太短 / 全静音 / 太轻）：不合格就撤掉宿主会话。
        const failure = classifyCapture(stats)
        if (failure !== null) {
          voiceRegionRef.current = null
          voiceAttemptRef.current = ''
          voiceStreamingRef.current = false
          setVoicePhase('idle')
          setFault(voiceFaultText(failure))
          setVoiceFaultTarget(voiceSettingsTarget(failure))
          setVoiceRetryable(true)
          void channel.invoke('voiceCancel', [requestId]).catch(() => undefined)
          return
        }
        // 不在这里回 idle：等宿主 voice 事件的 final / error 收尾（超时由宿主报 error）。
        await channel.invoke('voiceFinish', [requestId])
        return
      }
      // 「太短 / 全静音 / 太轻」的阈值与宿主共用同一份（core/voice.ts）：界面先挡一道，
      // 省一次上传与一次必然失败的请求。
      const failure = classifyCapture(stats)
      if (failure !== null) {
        // 麦克风自己的失败：红字 + 「打开系统设置」一起给（下面那行设 target）。
        setFault(voiceFaultText(failure))
        setVoiceFaultTarget(voiceSettingsTarget(failure))
        setVoiceRetryable(true)
        return
      }
      const audioRef = await uploadPcm(pcm)
      const result = await channel.invoke<{ text: string }>('voiceTranscribe', [
        { audioRef, requestId: voiceAttemptRef.current, format: { sampleRate: 16000, channels: 1 } },
      ])
      const caret = voiceCaretRef.current
      setText((current) => {
        const inserted = insertAtCaret(current, result.text, caret)
        pendingCaretRef.current = inserted.caret
        return inserted.value
      })
    } catch (reason) {
      // 识别失败与麦克风无关：走 `showFault`（顺带撤掉上一颗「打开系统设置」）。
      showFault(reason instanceof Error ? reason.message : String(reason))
      setVoiceRetryable(true)
      if (streaming) {
        // 失败时已写入的临时文字保留为普通文本。
        voiceRegionRef.current = null
        voiceAttemptRef.current = ''
        voiceStreamingRef.current = false
        setVoicePhase('idle')
      }
    } finally {
      // 批量模式在这里收尾；实时模式等 final / error 事件（或上面的失败分支）才回 idle。
      if (!streaming) {
        voiceAttemptRef.current = ''
        setVoicePhase('idle')
      }
    }
  }

  /** 放弃这次录音：不放结果、通知宿主撤掉可能在跑的转写 / 实时会话。 */
  const cancelVoice = (): void => {
    const capture = voiceCaptureRef.current
    voiceCaptureRef.current = null
    clearVoiceTimer()
    capture?.abort()
    const requestId = voiceAttemptRef.current
    if (requestId !== '') {
      void channel.invoke('voiceCancel', [requestId]).catch(() => undefined)
    }
    voiceAttemptRef.current = ''
    pendingSendRef.current = null
    voiceUserTookOverRef.current = false
    // 实时通道：Escape 要删掉语音文字（用户后缀保留）；批量通道没有受管区间。
    if (voiceRegionRef.current !== null) dropVoiceText()
    voiceStreamingRef.current = false
    setVoicePhase('idle')
  }

  /**
   * 打开系统设置里与麦克风有关的那一页。
   *
   * 只有桌面窗口有原生桥；浏览器页签与手机页上没有，这时退成一句「去系统设置里手动开」，
   * 不摆一颗按下去只会报错的按钮。桥报「这个平台没有对应页」（Linux）同样如实说。
   */
  const openVoiceSettings = (): void => {
    const target = voiceFaultTarget
    if (target === null) return
    const native = getHostNative()
    if (!native.available) {
      setFault(t('voice.settingsNoBridge'))
      return
    }
    void native
      .invoke<boolean>('openOsSettings', [target])
      .then((opened) => {
        if (!opened) setFault(t('voice.settingsNoPage'))
      })
      .catch(() => undefined)
  }

  const startVoice = async (): Promise<void> => {
    showFault(null)
    setVoiceFaultTarget(null)
    setVoiceRetryable(false)
    // 新的一次录音从一条空基线开始：上一轮的波形不该延续过来（VoiceWave 重新挂载即归零）。
    const attempt = crypto.randomUUID()
    const streaming = voiceRealtime
    voiceAttemptRef.current = attempt
    voiceStreamingRef.current = streaming
    voiceUserTookOverRef.current = false
    voiceSendChainRef.current = Promise.resolve()
    pendingSendRef.current = null
    const caret = area.current?.selectionStart ?? text.length
    voiceCaretRef.current = caret
    // 实时通道：在光标处开一块受管区间，中间结果（partial）整段替换它。
    voiceRegionRef.current = streaming ? beginVoiceText(textRef.current, caret) : null
    setVoicePhase('recording')
    try {
      if (streaming) {
        // 先让宿主连实时服务（握手前的音频块由宿主排队），同时开始采集。
        void channel.invoke('voiceStart', [{ requestId: attempt }]).catch((reason: unknown) => {
          if (voiceAttemptRef.current !== attempt) return
          const live = voiceCaptureRef.current
          voiceCaptureRef.current = null
          live?.abort()
          clearVoiceTimer()
          voiceAttemptRef.current = ''
          voiceStreamingRef.current = false
          voiceRegionRef.current = null
          setVoicePhase('idle')
          showFault(reason instanceof Error ? reason.message : String(reason))
          setVoiceRetryable(true)
        })
      }
      const capture = await startVoiceCapture(
        (peak) => {
          // 每 100ms 一格：把峰值发给波形组件（订阅者在组件内部更新自己的 state）。
          for (const listener of voiceLevelListenersRef.current) listener(peak)
        },
        () => {
          // 录音中设备被拔掉：按「正常结束」收尾，让宿主去说「没识别到」。
          void stopVoice()
        },
        // 设置里选的麦克风；空串 = 系统默认。名字找不到时 startVoiceCapture 会回落。
        voice?.device ?? '',
        streaming
          ? (bytes) => {
              if (voiceAttemptRef.current !== attempt) return
              const chunk = bytesToBase64(bytes)
              // 串行发送：后一块的 invoke 必须等前一块到达宿主，否则音频顺序会乱。
              voiceSendChainRef.current = voiceSendChainRef.current
                .then(() => channel.invoke<void>('voiceAudio', [{ requestId: attempt, chunk }]))
                .catch(() => undefined)
            }
          : undefined,
      )
      // 等权限的这段时间里用户可能已经按了 Esc：那个 attempt 已经不是当前的了。
      if (voiceAttemptRef.current !== attempt) {
        capture.abort()
        return
      }
      showVoiceHint(
        capture.fellBack ? t('voice.fallbackDevice', { device: voice?.device ?? '' }) : '',
      )
      voiceCaptureRef.current = capture
      voiceTimerRef.current = setTimeout(() => {
        void stopVoice()
      }, voice?.maxSeconds === undefined ? 120_000 : voice.maxSeconds * 1000)
    } catch (error) {
      // 管线自身的失败（worklet 没加载、节点建不起来）与设备无关：说清楚断在哪一步，
      // 不把它翻译成「麦克风被占用」——上一版就是这么误导的。
      if (error instanceof VoiceCaptureError) {
        setFault(t('voice.error.capture', { message: error.message }))
        setVoiceFaultTarget(null)
      } else {
        // 打不开麦克风：红字 + 「打开系统设置」一起给（下面那行设 target）。
        const name = error instanceof DOMException ? error.name : 'UnknownError'
        const code = classifyGetUserMediaError(name)
        setFault(voiceFaultText(code))
        setVoiceFaultTarget(voiceSettingsTarget(code))
      }
      if (streaming) {
        // 采集没起来：把可能已经建立的宿主会话撤掉，受管区间清掉（还没写入任何字）。
        void channel.invoke('voiceCancel', [attempt]).catch(() => undefined)
        voiceRegionRef.current = null
        voiceStreamingRef.current = false
      }
      voiceAttemptRef.current = ''
      setVoicePhase('idle')
      setVoiceRetryable(true)
    }
  }

  // 切换会话时把还在录 / 识别的语音收掉：临时文字随旧草稿留下，不能把 A 的语音写进 B。
  // 这里只清状态与宿主会话，不动输入框文本（文本已由上面的换草稿逻辑换成新会话的）。
  const voiceDraftKeyRef = useRef(draftScope.key)
  useEffect(() => {
    if (voiceDraftKeyRef.current === draftScope.key) return
    voiceDraftKeyRef.current = draftScope.key
    if (voiceStateRef.current === 'idle') return
    const capture = voiceCaptureRef.current
    voiceCaptureRef.current = null
    capture?.abort()
    if (voiceTimerRef.current !== null) {
      clearTimeout(voiceTimerRef.current)
      voiceTimerRef.current = null
    }
    const requestId = voiceAttemptRef.current
    voiceAttemptRef.current = ''
    voiceRegionRef.current = null
    voiceStreamingRef.current = false
    voiceUserTookOverRef.current = false
    pendingSendRef.current = null
    if (requestId !== '') void channel.invoke('voiceCancel', [requestId]).catch(() => undefined)
    setVoicePhase('idle')
    // 依赖只认草稿归属键：其余都是 ref / setState，不需要重挂监听。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftScope.key, channel])

  // 录音或识别中按 Escape 只取消语音，不触发「停止生成」那一类 Escape 行为。
  // 捕获阶段注册：外层还有别的 Escape 监听，抢在它们前面。
  useEffect(() => {
    if (voiceState === 'idle') return undefined
    const onEscape = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      cancelVoice()
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
    // cancelVoice 每次渲染都是新的，但它只读 ref 与 setState——用 voiceState 当依赖就够。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voiceState])

  // 把光标放回识别结果之后：受控 textarea 一 setText，浏览器就把光标弹到末尾。
  useLayoutEffect(() => {
    if (pendingCaretRef.current === null) return
    const caret = pendingCaretRef.current
    pendingCaretRef.current = null
    const node = area.current
    if (node === null) return
    node.focus()
    node.setSelectionRange(caret, caret)
  }, [text])
  /**
   * 输入框下方的「这条命令要收一段输入」提示：只有当前输入正好是这种命令、且还没写参数
   * 时才有（宿主给的 `hint`，壳不自己编文案）。
   */
  const inputHint = command.claim(text)?.hint ?? null
  const queueing = working && sendable
  /** 当前预设那一项（拿它的 label / description）；`custom`（旋钮拼不出任何预设）或清单缺了时为 undefined。 */
  const permOption = permissionPresets.options.find((item) => item.name === permissionPresets.current)


  /**
   * 加一个文件：先插上传占位（带进度），再异步规范化 / 上传；视频传完再抽帧并上传。
   *
   * 失败路径统一收口：摘掉占位、释放本机预览地址、把原因写进 fault——不留一个永远转圈的
   * 条目。抽帧失败不算失败（`extractVideoFrames` 自己吞错、返回已拿到的帧）。
   */
  const addOneFile = async (file: File, kind: AttachmentKind): Promise<void> => {
    const id = newAttachmentId()
    const name = displayNameOf(file, kind)
    const localUrl = URL.createObjectURL(file)
    const placeholder: DraftAttachment = {
      id,
      kind,
      name,
      mime: file.type,
      bytes: file.size,
      meta: null,
      previewUrl: localUrl,
      localUrl,
      frames: [],
      uploading: 0,
      error: null,
    }
    setAttachments((list) => [...list, placeholder])
    try {
      const payload = kind === 'image' ? await normalizeImage(file) : file
      const meta = await uploadFile(payload, name, (ratio) => {
        updateAttachment(id, { uploading: ratio })
      })
      updateAttachment(id, { meta, previewUrl: meta.url, uploading: null, localUrl: undefined })
      URL.revokeObjectURL(localUrl)
      if (kind !== 'video') return
      const frames = await extractVideoFrames(meta.url, 6)
      const base = name.replace(/\.[^.]+$/, '')
      const urls: string[] = []
      for (const [index, frame] of frames.entries()) {
        try {
          const frameMeta = await uploadFile(frame, t('attach.frameName', { base, index: index + 1 }))
          urls.push(frameMeta.url)
          updateAttachment(id, { frames: [...urls] })
        } catch {
          // 单帧失败不挡消息：视频本体与已经抽到的帧照常带出去。
        }
      }
    } catch (reason) {
      URL.revokeObjectURL(localUrl)
      setAttachments((list) => list.filter((item) => item.id !== id))
      patchDraftsAttachment(id, null)
      showFault(t('error.uploadFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
    }
  }

  /**
   * 接一批文件（粘贴的截图、拖进来的文件都走这里）：图片 / 视频 / 其余各归各的，
   * 按当前模型的能力门先挡一道，再逐个进 {@link addOneFile}。
   */
  const addFiles = (files: readonly File[]): void => {
    if (files.length === 0) return
    showFault(null)
    let rejected = false
    for (const file of files) {
      const kind = kindOf(file)
      if (kind !== 'file' && !controls.allowImage) {
        rejected = true
        continue
      }
      void addOneFile(file, kind)
    }
    if (rejected) showFault(t('error.imageUnsupported'))
  }

  const placeholder =
    voiceState === 'recording'
      ? t('voice.recording')
      : voiceState === 'transcribing'
        ? t('voice.transcribing')
        : blocked
          ? t('placeholder.blocked')
          : working
            ? t('placeholder.working')
            : t('placeholder.idle')

  // 工作目录没了（工作树被删 / 目录被挪走）：不给输入框。发出去也只会得到一串 ENOENT，
  // 而历史还能看、还能归档改名——所以只换掉输入位，不整块藏起来。
  if (cwdMissing) {
    return (
      <div className="composer-stack" style={{ marginTop: 10 }}>
        <div className="composer-shell">
          <div className="composer composer-readonly" role="note" data-composer-cwd-missing="">
            <span className="composer-readonly-title">{t('cwdMissing.title')}</span>
            <span className="composer-readonly-body">{t('cwdMissing.body', { path: draftCwd })}</span>
          </div>
        </div>
      </div>
    )
  }

  // 没有接话人的会话（收工的队友 / 一次性子智能体）：输入卡片整块换成一行说明。
  // 照 dsh 的 SubagentReadOnlyComposer——那边也是把输入位换成一句解释，不给输入框。
  // 放在所有 hook 之后：换会话时它随快照重算，不需要额外的卸载 / 重置逻辑。
  if (!acceptsInput) {
    return (
      <div className="composer-stack" style={{ marginTop: 10 }}>
        <div className="composer-shell">
          <div className="composer composer-readonly" role="note" data-composer-readonly="">
            <span className="composer-readonly-title">{t('readonly.title')}</span>
            <span className="composer-readonly-body">{t('readonly.body')}</span>
          </div>
        </div>
      </div>
    )
  }

  return (
    // 这一层是「输入框外面那一列」：分支行在上、输入框在下，各占一行、各带自己的边。
    // 为什么不让分支行长在 `.composer` 里（原来就是）：`.composer` 是带描边和圆角的
    // 输入框本体，住在里面的东西会被同一个外框一起圈住，分支钮看着就成了输入框的一部分
    // （用户报「git 管理按钮，需要与输入框作出区分」）。参考实现里这一行也在输入框上方的
    // 框外。`.composer-zone` 的「与正文列同宽」打在插件根节点上，所以这一层要接住它。
    <div className="composer-stack" style={{ marginTop: 10 }}>
      {/* 正在创建工作树：这一块是创建期间唯一的数据源（会话那时还不存在）。
          git 的输出实时滚在下面那一行，用户看得见它在动，而不是点完发送没反应。 */}
      {creating === null ? null : (
        <div className="composer-shell">
          <div className="composer composer-readonly" role="status" data-worktree-creating="">
            <span className="composer-readonly-title">{t('worktree.creating')}</span>
            <span className="composer-readonly-body">
              {lastOutputLine(creating.output) || t('worktree.preparing')}
            </span>
          </div>
        </div>
      )}
      {/* 输入外壳：分支行、录音条与输入框本体同住一张外层玻璃卡片，顺序与层级由
          `.composer-shell` 统一管；提示与故障行留在壳外，贴在外层下面。 */}
      <div className="composer-shell">
        {/* 分支控制（输入框上方那一行）：读数 / 开关 / 写口都在 branch-menu.tsx。 */}
        <BranchMenu
          open={branchOpen}
          onOpenChange={(open) => {
            setBranchOpen(open)
            if (!open) return
            // 浮层互斥：开这一张就把输入区里别的收掉（旧界面同款）。
            setPermOpen(false)
            setAddOpen(false)
            controls.close()
          }}
          git={git}
          channel={channel}
          onFault={showFault}
          // 勾上独立工作树后，分支钮变成「从哪个起点检出」：只改工作树起点，不切当前分支。
          worktree={worktreeOn ? { ref: worktreeRef, onChange: setWorktreeRef } : undefined}
          // 工作树开关与分支钮同排：两者都在回答「这次发送落在哪」。
          // 只在「宿主有这一片 + 当前目录是 git 仓库 + 没在跑」时出现；不记住上次的选择。
          // 仓库里一个提交都没有时照画但置灰：那颗钮要的是 HEAD，这种仓库没有可检出的起点。
          trailing={
            worktreeVisible ? (
              <button
                type="button"
                className={`worktree-check${worktreeOn ? ' on' : ''}${worktreeBlocked ? ' blocked' : ''}`}
                aria-pressed={worktreeOn}
                aria-label={t('worktree.aria')}
                data-tip={worktreeBlocked ? t('worktree.noHead') : t('worktree.tip')}
                disabled={worktreeBlocked}
                onClick={() => {
                  const next = !worktreeOn
                  setWorktreeOn(next)
                  if (!next) setWorktreeRef(null)
                  setBranchOpen(false)
                }}
              >
                <span className="worktree-check-name">worktree</span>
                <span className="worktree-check-box" aria-hidden="true">
                  {worktreeOn ? <IconCheck size={10} /> : null}
                </span>
              </button>
            ) : null
          }
        />

        {/* 录音条（输入框上方那一行）：左边取消、中间波形、右边停止。
            位置与形状对着 DSH 的 `conversation.input.activity` 那条 captureRow。 */}
        {voiceState === 'idle' ? null : (
          <VoiceBar
            phase={voiceState}
            subscribeLevel={subscribeVoiceLevel}
            onCancel={cancelVoice}
            onStop={() => {
              void stopVoice()
            }}
          />
        )}

        {/* 输入框本体：这一层的描边 + 圆角说的才是「这里可以打字」。贴图 / 拖文件那三个
            事件挂在它上面（不在外层那一列上）：命中面就是看得见的那个框。 */}
        <div
          className="composer"
          // 点框内那圈内边距、或输入区与底栏之间的缝，也算「点输入框」：文字区上面那条
          // 10px 内边距原来点了什么都不发生，手指会再往旁边那颗钮上摸一次——手机上这就是
          // 误触的来源（2026-10-15 报障）。命中按钮与浮层时不动：它们自己管自己，
          // 抢焦点会把刚点开的菜单收掉。文字区本身不用管（原生就聚焦）。
          onClick={(event) => {
            const target = event.target as HTMLElement | null
            if (target !== null && target.closest('button, textarea, input, .model-pop, .pop-mask') !== null) return
            area.current?.focus()
          }}
          onPaste={(event) => {
            // 截图粘贴就是 `clipboardData.files` 里的一个 PNG；有多张也一并接。
            const files = Array.from(event.clipboardData.files)
            if (files.length === 0) return
            // 有文件时不要再让浏览器把「文件名文本」插进输入框。
            event.preventDefault()
            addFiles(files)
          }}
          onDrop={(event) => {
            const files = Array.from(event.dataTransfer.files)
            setDragOver(false)
            if (files.length === 0) return
            event.preventDefault()
            addFiles(files)
          }}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            setDragOver(true)
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={(event) => {
            // 从输入框移到它内部某个子节点不算离开（否则拖过文字区就会闪一下）。
            const next = event.relatedTarget
            if (next instanceof Node && event.currentTarget.contains(next)) return
            setDragOver(false)
          }}
          data-drag={dragOver ? '1' : undefined}
        >
          {/* 空输入区的星光场（codex 星光特效）：只铺在输入框底色之上、内容之下；
              有草稿/附件时淡出，15s 后自动淡出，受设置与 reduced-motion 管。 */}
          <Starfield active={text === '' && attachments.length === 0 && !blocked && !sending} />
          {/* `+` 菜单「附件」行点开的文件选择器：与粘贴 / 拖拽共用 addFiles 管线。 */}
          <input
            ref={fileInputRef}
            className="composer-file-input"
            type="file"
            multiple
            hidden
            aria-hidden="true"
            tabIndex={-1}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              // 清空 value：连续选同一个文件也能再次触发 change。
              event.target.value = ''
              if (files.length > 0) addFiles(files)
            }}
          />
          {/* 待发附件：贴在 textarea 上方、`/` 与 `@` 浮层下方的一条横向滚动卡片。
              只写结构，尺寸 / 间距 / 圆角归壳的 `styles.css`（主控统一写）。 */}
          {attachments.length === 0 ? null : (
            <div className="composer-attachments" aria-label={t('attach.pending.aria')}>
              {attachments.map((item) => (
                <div
                  className="attach-item"
                  key={item.id}
                  data-kind={item.kind}
                  data-uploading={item.uploading !== null ? '1' : undefined}
                >
                  {item.kind === 'file' ? (
                    <div className="attach-file">
                      <IconPackage size={14} />
                      <span className="attach-name" title={item.name}>
                        {item.name}
                      </span>
                      <span className="attach-bytes">{formatBytes(item.bytes)}</span>
                    </div>
                  ) : (
                    <>
                      <div className="attach-thumb">
                        {/* 图片做成按钮：整块缩略图都是点击面，点开走自己的浮层
                            （贴图是 dataURL，`<a target="_blank">` 打不开）。视频这轮不预览。 */}
                        {item.kind === 'image' ? (
                          <button
                            type="button"
                            className="attach-zoom"
                            data-tip={t('attach.zoom.tip')}
                            aria-label={t('attach.preview.aria', { name: item.name })}
                            onClick={() => {
                              setZoom({ src: item.previewUrl, alt: item.name })
                            }}
                          >
                            <img src={item.previewUrl} alt={item.name} />
                          </button>
                        ) : (
                          <video
                            muted
                            playsInline
                            preload="metadata"
                            src={item.previewUrl}
                            aria-label={item.name}
                          />
                        )}
                      </div>
                      <span className="attach-name" title={item.name}>
                        {item.name}
                      </span>
                      <span className="attach-bytes">{formatBytes(item.bytes)}</span>
                      {item.frames.length === 0 ? null : (
                        <span className="attach-hint">{t('attach.frames', { count: item.frames.length })}</span>
                      )}
                    </>
                  )}
                  {item.uploading === null ? null : (
                    <span className="attach-progress" aria-hidden="true">
                      <span style={{ width: `${String(Math.round(item.uploading * 100))}%` }} />
                    </span>
                  )}
                  <button
                    type="button"
                    className="attach-remove"
                    aria-label={t('attach.remove.aria', { name: item.name })}
                    title={t('attach.remove.aria', { name: item.name })}
                    onClick={() => {
                      removeAttachment(item.id)
                    }}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={area}
            rows={1}
            value={text}
            placeholder={placeholder}
            disabled={blocked}
            aria-label={t('input.aria')}
            onChange={(event) => {
              onTextChange(event.target.value, event.target.selectionStart ?? event.target.value.length)
            }}
            onKeyDown={onKeyDown}
          />

          {/* `/` 命令候选面板：与 @ 提及同一块位置（输入框上方），两者不会同时开。 */}
          <Presence show={command.open}>
            {(leaving) => (
              <div className="slash-pop" data-leaving={leaving ? '1' : undefined} role="listbox" aria-label={t('slash.aria')}>
              {command.loading ? (
                <div className="slash-item" data-loading="1">
                  {t('slash.loading')}
                </div>
              ) : command.rows.length === 0 ? (
                <div className="slash-item" data-empty="1">
                  {t('slash.empty')}
                </div>
              ) : (
                <>
                  {/* 分组标题：壳的菜单只列命令这一类（dsh 那张菜单分「添加 / 指令 / 技能」，
                      我们这边没有另外两类，标题照它留一个，行才不会被当成无主的一串）。 */}
                  <div className="slash-section" role="presentation">
                    {t('slash.section')}
                  </div>
                  {command.rows.map((row, index) => {
                    const off = blockedNow(row, working)
                    const Glyph = commandGlyph(row.name)
                    return (
                      <button
                        type="button"
                        key={row.name}
                        role="option"
                        aria-selected={index === command.at}
                        className={`slash-item${index === command.at ? ' on' : ''}${off ? ' off' : ''}`}
                        title={row.description}
                        onMouseDown={(event) => {
                          // mousedown 而不是 click：抢在 textarea 失焦之前把候选插进去。
                          event.preventDefault()
                          command.pick()
                        }}
                      >
                        {/* 图标格固定 14px：没有图标的命令也占着，中文名才不会一行行错开。 */}
                        <span className="slash-icon" aria-hidden="true">
                          {Glyph === null ? null : <Glyph size={14} />}
                        </span>
                        <span className="slash-label">{row.label ?? `/${row.name}`}</span>
                        {row.label === undefined ? null : <span className="slash-name">{row.name}</span>}
                        {off ? <span className="slash-flag">{t('slash.blocked')}</span> : null}
                        <span className="slash-desc">{row.description}</span>
                      </button>
                    )
                  })}
                </>
              )}
              <div className="slash-hint">{t('slash.hint')}</div>
            </div>
            )}
          </Presence>

          {/* @ 文件提及的候选面板：贴在输入框上方（textarea 是 relative 容器的兄弟）。 */}
          <Presence show={mention.open}>
            {(leaving) => (
              <div className="mention-pop" data-leaving={leaving ? '1' : undefined} role="listbox" aria-label={t('mention.aria')}>
              {mention.loading ? (
                <div className="mention-item" data-loading="1">
                  {t('mention.loading')}
                </div>
              ) : mention.items.length === 0 ? (
                <div className="mention-item" data-empty="1">
                  {t('mention.empty')}
                </div>
              ) : (
                mention.items.map((path, index) => (
                  <button
                    type="button"
                    key={path}
                    role="option"
                    aria-selected={index === mention.at}
                    className={`mention-item${index === mention.at ? ' on' : ''}`}
                    title={path}
                    onMouseDown={(event) => {
                      // mousedown 而不是 click：抢在 textarea 失焦之前把候选插进去。
                      event.preventDefault()
                      mention.pick()
                    }}
                  >
                    {path}
                  </button>
                ))
              )}
              <div className="mention-hint">{t('mention.hint')}</div>
            </div>
            )}
          </Presence>

          {/* `+` 添加菜单：贴着输入框上沿、与输入框同宽的玻璃浮层（对照 ZCode 的加号菜单：
              没有搜索框；分组按「添加 / 技能 / 文件 / 会话」排；↑↓ 跳过禁用行）。 */}
          <Presence show={addOpen}>
            {(leaving) => (
              <>
                <div
                  className="pop-mask"
                  data-leaving={leaving ? '1' : undefined}
                  onClick={() => {
                    closeAddMenu()
                  }}
                />
                <div
                  className="add-pop"
                  ref={addPopRef}
                  data-leaving={leaving ? '1' : undefined}
                  role="menu"
                  aria-label={t('add.menu.aria')}
                >
                  {addSections.map((section) => (
                    <div className="add-group" key={section.id} role="group" aria-label={section.title}>
                      <div className="add-section" role="presentation">
                        {section.title}
                      </div>
                      {section.loading === true ? (
                        <div className="add-item" data-loading="1">
                          {section.loadingText}
                        </div>
                      ) : null}
                      {section.error === undefined ? null : (
                        <div className="add-item" data-error="1">
                          {section.error}
                        </div>
                      )}
                      {section.rows.map((row) => {
                        const index = addRows.indexOf(row)
                        const Glyph = addIconOf(row.kind)
                        return (
                          <button
                            type="button"
                            role="menuitem"
                            key={row.key}
                            data-kind={row.kind}
                            className={`add-item${index === addAt ? ' on' : ''}`}
                            aria-selected={index === addAt}
                            disabled={row.disabled === true}
                            title={row.note ?? row.description}
                            onMouseEnter={() => {
                              if (row.disabled !== true) setAddAtKey(row.key)
                            }}
                            onMouseDown={(event) => {
                              // mousedown 而不是 click：抢在 textarea 失焦之前把内容插回去。
                              event.preventDefault()
                              runAddRow(row)
                            }}
                          >
                            <span className="add-icon" aria-hidden="true">
                              <Glyph size={15} />
                            </span>
                            <span className="add-label">{row.label}</span>
                            {row.description === '' ? null : <span className="add-desc">{row.description}</span>}
                          </button>
                        )
                      })}
                    </div>
                  ))}
                  <div className="add-hint">
                    <span className="add-hint-item">
                      <code>@</code>
                      {t('add.hint.at')}
                    </span>
                    <span className="add-hint-item">
                      <code>/</code>
                      {t('add.hint.slash')}
                    </span>
                    <span className="add-hint-note">{t('add.hint.keys')}</span>
                    <span className="add-hint-note">{t('add.hint.note')}</span>
                  </div>
                </div>
              </>
            )}
          </Presence>

          <div className="composer-bar" ref={controls.barRef}>
            <div className="bar-left">
              {/* 「+」钮：打开添加菜单（对照 ZCode / Codex 的加号菜单；不再只往空框塞一个 /）。 */}
              <button
                type="button"
                className={`icon-btn${addOpen ? ' on' : ''}`}
                data-tip={t('insert.tip')}
                aria-label={t('insert.aria')}
                aria-haspopup="menu"
                aria-expanded={addOpen}
                onClick={() => {
                  if (addOpen) {
                    closeAddMenu()
                    return
                  }
                  openAddMenu()
                }}
              >
                +
              </button>
              {/* 权限预设（旧界面同款：一颗能切的旋钮 + 菜单）。清单来自快照
                  surfaces.permissionPresets，写口走原生桥（见 choosePermissionPreset 的注释）。
                  一颗管三件事（沙箱 + 权限模式 + 审阅者）：分开选会出现「完全访问 + 沙箱仍工作区可写」
                  这种自相矛盾的组合。 */}
              {/* 权限那颗的浮层在手机上是一块**贴住输入卡片**的面板（`model-anchor-sheet`，
                  见 styles.css 的窄屏段）：它原来锚在自己那颗 chip 上（右缘对齐），手机上 chip 排在
                  行中间，300/320px 的面板会探出屏幕左缘、行文字被裁成只剩尾字。合并后的模型 chip
                  不挂这个类——它有自己一套窄面板 + 悬浮飞出。 */}
              <div className="model-anchor model-anchor-sheet">
                <button
                  type="button"
                  className={`model-btn${permOpen ? ' open' : ''}`}
                  data-tip={permOption?.description ?? t('preset.unknown')}
                  aria-haspopup="menu"
                  aria-expanded={permOpen}
                  /* 手机档只画图标（styles.css ≤560 把文字藏掉），所以当前档位读什么要靠这条：
                     文字被 CSS 藏起来之后，读屏与 aria-label 是仅剩的两条解释。 */
                  aria-label={t('preset.aria', { label: permOption?.label ?? t('preset.custom') })}
                  onClick={() => {
                    setPermOpen((open) => !open)
                    setAddOpen(false)
                    controls.close()
                    setBranchOpen(false)
                  }}
                >
                  <IconShield size={13} />
                  <span className="chip-label">{permOption?.label ?? t('preset.custom')}</span>
                  <IconChevronDown size={12} />
                </button>
                <Presence show={permOpen}>
                  {(leaving) => (
                  <>
                    <div
                      className="pop-mask"
                      data-leaving={leaving ? '1' : undefined}
                      onClick={() => {
                        setPermOpen(false)
                      }}
                    />
                    <div
                      className="model-pop policy-pop"
                      data-leaving={leaving ? '1' : undefined}
                      role="menu"
                      aria-label={t('preset.menu.aria')}
                    >
                      <div className="pop-label">
                        {t('preset.label')}
                        <span className="pop-note">{t('preset.note')}</span>
                      </div>
                      {permissionPresets.options.length === 0 ? (
                        <div className="pop-item">
                          <span className="name">{t('list.empty')}</span>
                        </div>
                      ) : (
                        permissionPresets.options.map((item) => (
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={item.name === permissionPresets.current}
                            key={item.name}
                            className={`pop-item${item.name === permissionPresets.current ? ' on' : ''}`}
                            title={item.description}
                            disabled={item.name === permissionPresets.current}
                            onClick={() => {
                              choosePermissionPreset(item.name, item.label)
                            }}
                          >
                            <span className="name">{item.label}</span>
                            {item.name === permissionPresets.current ? <IconCheck size={14} className="check" /> : null}
                          </button>
                        ))
                      )}
                    </div>
                  </>
                  )}
                </Presence>
              </div>
              {/* 独立工作树那颗钮搬到输入框上方的分支行里了（与 git 钮同排，见 BranchMenu 的 trailing）：
                  它管的是「这次发送落在哪」，和分支钮是同一类东西，放底栏反而像附件开关。 */}
            </div>

            <div className="bar-right">
              {/* 语音输入：录完把结果填进输入框（不自动发送）。只在宿主说「配好了」时画；
                  识别中转圈，再点与 Esc 都不放结果。 */}
              {voiceAvailable ? (
                <button
                  type="button"
                  className={`icon-btn voice-btn${voiceState === 'idle' ? '' : ' on'}`}
                  aria-label={voiceState === 'recording' ? t('voice.stop') : t('voice.start')}
                  data-tip={voiceState === 'recording' ? t('voice.stopTip') : t('voice.tip')}
                  disabled={blocked || sending || voiceState === 'transcribing'}
                  onClick={() => {
                    if (voiceState === 'idle') void startVoice()
                    else if (voiceState === 'recording') void stopVoice()
                  }}
                >
                  {voiceState === 'transcribing' ? <IconClock size={14} /> : <IconMic size={14} />}
                </button>
              ) : null}

              {controls.node}

              {working ? (
                <button
                  type="button"
                  className={`send-btn stop${queueing ? ' dim' : ''}`}
                  aria-label={t('stop.aria')}
                  data-tip={t('stop.tip')}
                  onClick={interrupt}
                >
                  <IconStop size={16} />
                </button>
              ) : null}
              {!working || queueing ? (
                <button
                  type="button"
                  className="send-btn"
                  aria-label={working ? t('send.queueAria') : t('send.aria')}
                  disabled={!sendable || blocked || sending || (voiceState === 'transcribing' && !voiceStreamingRef.current)}
                  data-tip={working ? t('send.queueTip') : t('send.tip')}
                  onClick={() => {
                    send(false)
                  }}
                >
                  <IconArrowUp size={16} />
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {inputHint === null ? null : <div className="shell-composer-hint">{inputHint}</div>}
      {fault === null ? null : (
        <div className="shell-composer-fault">
          <span>{fault}</span>
          {voiceFaultTarget === null ? null : (
            <button type="button" className="shell-composer-link" onClick={openVoiceSettings}>
              {t('voice.openSettings')}
            </button>
          )}
          {voiceRetryable ? (
            <button
              type="button"
              className="shell-composer-link"
              onClick={() => {
                void startVoice()
              }}
            >
              {t('voice.retry')}
            </button>
          ) : null}
        </div>
      )}
      {voiceHint === '' ? null : <div className="shell-composer-hint">{voiceHint}</div>}

      {/* 贴图放大：自己 portal 到 body，点遮罩或 Esc 关。 */}
      {zoom === null ? null : (
        <ImageLightbox
          src={zoom.src}
          alt={zoom.alt}
          onClose={() => {
            setZoom(null)
          }}
        />
      )}
    </div>
  )
}

// ── 录音条（输入框上方那一行）────────────────────────────────────────────

/** 波形条数：80 格 × 100ms = 看得到最近 8 秒（DSH 同款长度）。 */
const VOICE_WAVE_BARS = 80

/**
 * 录音条：左边取消、中间波形（或「正在识别」）、右边停止。
 *
 * 与输入框的麦克风钮并存而不是替代它：钮回答「开始 / 停止」，这条回答「现在在干什么」。
 * 识别中也留着这条——把波形换成「正在识别」，用户才知道那几秒不是卡死了。
 */
function VoiceBar(props: {
  phase: 'recording' | 'transcribing'
  subscribeLevel: (listener: (peak: number) => void) => () => void
  onCancel: () => void
  onStop: () => void
}): ReactNode {
  return (
    <div className="voice-bar" data-voice-phase={props.phase}>
      <button
        type="button"
        className="voice-bar-btn"
        aria-label={t('voice.cancelAria')}
        title={t('voice.cancelAria')}
        onClick={props.onCancel}
      >
        <IconClose size={14} />
      </button>
      {props.phase === 'recording' ? (
        <VoiceWave subscribeLevel={props.subscribeLevel} label={t('voice.recordingHint')} />
      ) : (
        <span className="voice-bar-text" role="status">
          <span className="voice-bar-dot" aria-hidden="true" />
          {t('voice.transcribingHint')}
        </span>
      )}
      {props.phase === 'recording' ? (
        <button type="button" className="voice-bar-btn" aria-label={t('voice.stop')} title={t('voice.stopTip')} onClick={props.onStop}>
          <IconStop size={14} />
        </button>
      ) : null}
    </div>
  )
}

/**
 * 波形：80 根圆头竖条，每 100ms 推进一格，新的从右侧进入、旧的向左移。
 *
 * 两条照 ZCode 的做法（`packages/ui/src/voice-input/ui/VoiceInputControls.tsx`）：
 *   - 电平先过 dBFS 映射（`voiceWaveLevel`，-50 ~ -10 dBFS → 0..1），轻声说话也看得出跳动；
 *     线性幅度在 0.005~0.02 的麦克风峰值下几乎是一条直线。
 *   - 订阅在组件内部用 state 更新，不碰父组件：录音时每 100ms 只重画这 80 根竖条。
 *     高度 3px（静音圆点）～ 18px（满格），CSS transition 让相邻两格之间是「滑」而不是「跳」。
 */
function VoiceWave(props: {
  subscribeLevel: (listener: (peak: number) => void) => () => void
  label: string
}): ReactNode {
  const [levels, setLevels] = useState<readonly number[]>(() =>
    Array.from({ length: VOICE_WAVE_BARS }, () => 0),
  )
  useEffect(
    () =>
      props.subscribeLevel((peak) => {
        const level = voiceWaveLevel(peak)
        setLevels((previous) => [...previous.slice(1), level])
      }),
    [props.subscribeLevel],
  )
  return (
    <div className="voice-wave" role="img" aria-label={props.label}>
      {levels.map((level, index) => (
        <span
          key={index}
          className="voice-wave-bar"
          style={{ height: `${String(3 + 15 * level)}px`, opacity: 0.25 + index / 120 }}
        />
      ))}
    </div>
  )
}

/**
 * 模式（预设）那颗胶囊：2026-11-06 从输入区底栏搬到**顶栏标题旁**（槽 `shell.header.lead`，order 20）。
 *
 * 为什么抽成独立组件：它的状态（菜单开合）与写口（`usePreset`）原本住在 `ComposerBox` 里，
 * 钮搬走之后两边就隔了两个槽——再靠 props 穿线要跨整棵树。独立组件自己读快照、自己发写口，
 * 回执（toastOk / toastErr）与降级话术一字未改。
 *
 * 三条与顶栏有关的约束（样式在 `legacy/views.css` 的 `.preset-header` 一节）：
 *   - 顶栏整条是窗口拖拽区，钮自己声明 `no-drag`，否则点下去被当成拖窗口（`.topbar-search` 同款）；
 *   - 与标题旁其他钮同高（24px），`flex: none` 不换行，名字长了省略；
 *   - 面板**向下**开（`.model-pop` 的默认锚法是向上——那是输入区底栏的用法）。
 *
 * 打开时发一条 `shell.preset.open`：输入区那几张浮层收到就收掉（同一时刻只开一张，跨组件只能
 * 走窗口事件）。
 */
function PresetChip(): ReactNode {
  const channel = useHostChannel()
  const preset = useHostSelector(readPresetSurface, samePresetSurface)
  const [open, setOpen] = useState(false)
  /** 当前预设那一项（拿它的 label / description）；清单缺了这项时为 undefined。 */
  const option = preset.options.find((item) => item.name === preset.current)

  // Esc 关（与遮罩点击同效）：这张浮层挂在顶栏，别的浮层各管各的，谁开着归谁。
  useEffect(() => {
    if (!open) return undefined
    // 注意类型：`KeyboardEvent` 这个名字在本文件里指向 React 合成事件（见顶部 import），
    // 而这里是 `window` 上的原生事件，得显式写 DOM 那个类型。
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  /**
   * 切模式：走界面通道的 `usePreset`（它在放行面里——切模式不碰安全闸门，只换提示词与
   * 工具白名单）。宿主回执后立刻刷一次会话性子面跟着变；失败按原样报（浏览器页签里没有
   * 原生桥时也是这条路：宿主不受理就弹 `error.modeFailed`，不静默吞掉）。
   */
  const choose = (name: string, label: string): void => {
    setOpen(false)
    void channel
      .invoke('usePreset', [name])
      .then(() => {
        toastOk(t('toast.modeSwitched', { label }))
      })
      .catch((reason: unknown) => {
        toastErr(t('error.modeFailed', { message: reason instanceof Error ? reason.message : String(reason) }))
      })
  }

  return (
    <div className="model-anchor preset-header">
      <button
        type="button"
        className={`preset-chip${open ? ' open' : ''}`}
        /* 壳里的 `data-tip` 气泡层 0.6.37 起就下线了（见 legacy/primitives.css 的注释），
           悬停说明一律走原生 `title`——搬过来时顺手把它换成真能看见的那一条。 */
        title={option?.problem ?? option?.description ?? t('mode.tip')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('mode.aria', { label: option?.label ?? preset.current })}
        onClick={() => {
          const opening = !open
          setOpen(opening)
          // 开这一刻先让输入区把它的浮层收掉（同一条互斥口径跨了两个槽）。
          if (opening) window.dispatchEvent(new CustomEvent('shell.preset.open'))
        }}
      >
        <IconLayers size={13} />
        <span className="chip-label">{option?.label ?? preset.current}</span>
        <IconChevronDown size={12} />
      </button>
      <Presence show={open}>
        {(leaving) => (
        <>
          <div
            className="pop-mask"
            data-leaving={leaving ? '1' : undefined}
            onClick={() => {
              setOpen(false)
            }}
          />
          <div
            className="model-pop preset-pop"
            data-leaving={leaving ? '1' : undefined}
            role="menu"
            aria-label={t('mode.menu.aria')}
          >
            {/* 这里原来挂着「新建/编辑：设置 → 模式」——一句话把菜单顶行撑满，又让读者以为
                要跳去设置页才改得动。删掉：新建/编辑模式本来就是设置页的事，菜单只回答
                「现在用哪一档」。 */}
            <div className="pop-label">{t('mode.label')}</div>
            {preset.options.length === 0 ? (
              <div className="pop-item">
                <span className="name">{t('list.empty')}</span>
              </div>
            ) : (
              preset.options.map((item) => (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={item.name === preset.current}
                  key={item.name}
                  className={`pop-item${item.name === preset.current ? ' on' : ''}`}
                  title={item.problem ?? item.description}
                  disabled={item.name === preset.current}
                  onClick={() => {
                    choose(item.name, item.label)
                  }}
                >
                  <span className="name">
                    {item.label}
                    {item.name === preset.defaultName && (
                      <span className="pop-badge">{t('preset.defaultBadge')}</span>
                    )}
                    {item.problem !== undefined && <span className="pop-badge warn">{t('preset.problem')}</span>}
                  </span>
                  {item.name === preset.current ? <IconCheck size={14} className="check" /> : null}
                </button>
              ))
            )}
          </div>
        </>
        )}
      </Presence>
    </div>
  )
}
