/**
 * sandbox 插件：给动手类工具套一层沙箱。**默认开**。
 *
 * 形制照 codex 的 `sandbox_mode` + 执行策略面，而不是 dsh 的 fail-closed：
 *   - 三档：read-only / workspace-write / danger-full-access（出厂默认）；
 *   - 策略面：可写根白名单（工作区 + 沙箱私有临时目录 + 附加根）、
 *     可写根内的只读子路径、受保护元数据名（`.git`、`.ssh`、`.env*`、凭据文件、
 *     `~/.dsc` 自己的控制文件）、网络开关（默认关）；
 *   - 命令前缀策略（codex 的 execpolicy）：逐段判 allow / prompt / forbidden；
 *   - 一次性升权：模型带成对的 `sandbox_permissions` + `justification` 请求放宽，
 *     只对这一次生效，且照常弹审批卡（见 `src/core/tools/sandbox-args.ts`）；
 *   - **降级照 codex，不照 dsh**：强制后端不可用时不 fail-closed，改为
 *     「照常执行 + 审批卡兜底」，并把 `enforcement: partial` 如实报给模型与用户。
 *
 * 职责边界（写在这里免得后来人搞混）：**沙箱管「能不能」，审批管「要不要问」**。
 * 所以本插件只 deny 两件事：越界写、以及「网络被关时还要联网」。
 * read-only 档也**不**拒掉整个 exec（那是权限模式与审批卡的事），
 * 只在命令里出现写目标时拒——两处都拒等于同一件事报两次错，模型会拿着两条理由不知道该改哪条。
 *
 * 挂载点：
 *   - 守卫链 order 8（早于协作模式 10）：越界 deny，范围内 defer 让别人照常判；
 *   - 守卫链 order 25（改动前预览，守卫 id 仍是 `file-review`）：先把 diff 摆进对话流，
 *     审批卡（30）随后才问——这一位永远 defer，从不拦（0.9.0 从 `@pneuma/file-review` 并进来）；
 *   - 命令执行器缝（`src/core/tools/command-runner.ts`）：只有「容器后端」用它；
 *   - `ctx.provide('sandbox', …)` 对外给查询与路径判定；
 *   - `ctx.prompt.register` 把当前档位与强制执行等级写进系统提示（降级必须可见）；
 *   - 设置分区 id 'sandbox'（预览的几项在同一分区里，归「改动预览」组）与 `/sandbox`、`/file-review` 命令。
 *
 * 支撑模块（本插件独占，别的插件不碰）：`src/packages/sandbox/{policy,execpolicy,backends,review}.ts`
 *
 * @module dsc/plugins/sandbox
 */
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import { clockText } from '@pneuma/runtime/core/clock.js'
import { errText } from '@pneuma/runtime/core/err-text.js'
import { DSC_HOME } from '@pneuma/runtime/core/path-policy.js'
import { bootNoticeOnce } from '@pneuma/runtime/core/boot-notices.js'
import { resolvePluginConfig, writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import { worldStateHash } from '@pneuma/runtime/core/world-state.js'
import { registerCommandRunner } from '@pneuma/runtime/core/tools/command-runner.js'
import { readSandboxRequest } from '@pneuma/runtime/core/tools/sandbox-args.js'
import { resolveGuardSession } from '@pneuma/runtime/core/guard-session.js'
import { permissionOf, storedPermissions, writePermissions } from '@pneuma/permission-core/permission-scope.js'
import {
  additionalEnablesNetwork,
  readOnlyPathsFromAdditional,
  writableRootsFromAdditional,
} from '@pneuma/runtime/core/security/grants.js'
import type { AdditionalPermissionProfile } from '@pneuma/runtime/contract.js'
import {
  checkManagedCompliance,
  domainPatternMatches,
  loadManagedSecurity,
} from '@pneuma/runtime/core/security/managed.js'
import { loadSecurityConfig } from '@pneuma/runtime/core/security/config.js'
import {
  legacySandboxFromPermissionProfile,
  resolveNamedPermissionProfile,
} from '@pneuma/runtime/core/security/permissions.js'
import type { Session } from '@pneuma/runtime/core/session.js'
import type { ToolGuard } from '@pneuma/runtime/core/tool-guards.js'
import { createDockerRunner, probeDocker } from './backends.js'
import { canonicalWriteCwd, createWindowsTokenRunner, probeWindowsToken, type WindowsTokenRunnerHandle } from './win/backend.js'
import { createLinuxBubblewrapRunner, probeLinuxBubblewrap } from './platform/linux.js'
import { createMacSeatbeltRunner, probeSeatbelt } from './platform/macos.js'
import { createWindowsMxcRunner, probeWindowsMxcHelper } from './platform/windows-mxc.js'
import {
  appendNetworkRule,
  loadRulesDirectory,
  rulesDirectory,
} from '@pneuma/runtime/core/security/rules-store.js'
import {
  proxyUrlWithCallId,
  type CredentialBrokerConfig,
  type HttpNetworkRuleDef,
  type NetworkRequestFacts,
} from '@pneuma/runtime/core/security/network-policy.js'
import { loadOrCreateMitmCertificateAuthority } from './mitm-ca.js'
import { createMitmProxy, mitmProxyEnv, type MitmProxy } from './net-mitm.js'
import { readSetupState, sandboxDir } from './win/account.js'
import { runSetupElevated, runUninstallElevated } from './win/setup.js'
import { DEFAULT_SWEEP_AGE_MS, sweepSandboxTemps } from './win/sweep.js'
import { doctorWindowsNetwork } from './win/doctor.js'
import { evaluateCommand } from './execpolicy.js'
import {
  createReviewGuard,
  readReviewConfig,
  REVIEW_DEFAULTS,
  REVIEW_RANGES,
  type ReviewConfig,
} from './review.js'
import {
  checkWrite,
  createPolicy,
  describePolicy,
  existingCacheRoots,
  formatPathList,
  legalWay,
  parseAllowlistText,
  parsePathListText,
  resolveBackendChoice,
  resolveSandboxConfig,
  sandboxTmpDir,
  SANDBOX_CONFIG_KEY,
  SANDBOX_MODES,
  SANDBOX_BACKENDS,
  DEFAULT_SANDBOX_IMAGE,
  type PathCheck,
  type SandboxBackend,
  type SandboxConfig,
  type SandboxPolicy,
} from './policy.js'
import type {
  SandboxCheck,
  SandboxEnforcement,
  SandboxMode,
  SandboxService,
  SandboxVerdict,
  SettingsSectionSpec,
} from '@pneuma/runtime/services/types.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'

/**
 * 设置面文案的取词器：语言来自 `config.yaml` 的 `language:`，字典是本包的
 * `locale/ui.zh.json` / `ui.en.json`（与界面半用同一份文件、同一条判定）。
 */
const t = hostT(import.meta.dirname)

/** 守卫刻度：灾难地板 5 < 沙箱 8 < 协作模式 10 < 安全钩子 20 < 审批 30。 */
const GUARD_ORDER = 8
/** 系统提示段位置：模式条款（30）之后、插件默认（60）之前。 */
const PROMPT_ORDER = 40
/** 设置分区位置：审批地板 33 之前，跟权限/模式相关的放前面。 */
const SECTION_ORDER = 31
/** 内存里留最近几次拒绝给 `/sandbox` 看。 */
const DENY_BUFFER = 3
/** 设置分区里「改动预览」这一组的 id（预览的几个字段用 `group: REVIEW_GROUP` 归进来）。 */
const REVIEW_GROUP = 'review'

/** 一条拒绝记录（内存环形缓冲，不落盘：它是给人当场看的，不是审计——审计在 core/audit.ts）。 */
interface DenialRecord {
  at: number
  tool: string
  rule: string
  why: string
}

/** 守卫给出的裁决（本插件内部用，统一带「怎么合法地做」那句）。 */
interface FenceVerdict {
  allowed: boolean
  rule: string
  why: string
  how: string
}

const PASS: FenceVerdict = { allowed: true, rule: 'allowed', why: '', how: '' }

/**
 * 越界之后**可以问用户一次**的规则（参考实现只读档的形态：沙箱拦下 → 审批卡问
 * 「这一次要不要破例」）。其余规则保持硬拒：
 *   read-only-subpath  用户亲手标的只读子树，点一次允许就等于把那个开关作废；
 *   protected-metadata .git/.ssh/.env 与 dsc 自己的配置，改它等于换掉安全边界；
 *   network-off        显式关掉的网络开关，不该被一张卡绕过去；
 *   nt-namespace / ads-stream / short-name / unresolvable 是形状或解析失败，没有「这一次」可言。
 */
const ASKABLE_RULES = new Set(['outside-writable-roots', 'mode-read-only'])

/** 规则名（可能带 `write-target:` 前缀）能不能交审批卡问一次。 */
function askableRule(rule: string): boolean {
  return ASKABLE_RULES.has(rule.replace(/^write-target:/, ''))
}

export const sandboxPlugin: Plugin.Object = {
  name: 'sandbox',
  inject: ['guards', 'transcript', 'settings', 'prompt', 'commands', 'session'],
  apply(ctx, passed: unknown) {
    const readConfig = () => resolveSandboxConfig(resolvePluginConfig(SANDBOX_CONFIG_KEY, passed))

    /** 最近几次拒绝（新的在后）。 */
    const denials: DenialRecord[] = []
    /** 强制执行等级与后端现状：探测/降级都会改它，系统提示与设置页都读它。 */
    let enforcement: SandboxEnforcement = 'partial'
    let backendDetail = '进程内策略围栏（默认后端，不依赖外部进程）'
    /**
     * 现在**真正生效**的后端。为什么不直接看 `config.backend`：默认档会自动启用受限令牌
     * （config 里仍是 `policy`），挂载提示与系统提示必须说的是「实际在跑的那一层」。
     */
    let activeBackend: SandboxBackend = 'policy'
    /** 受限令牌是「没显式选过、按默认档自动升上来」的：说明里要写清楚，还得告诉人怎么改回去。 */
    let backendAuto = false
    /**
     * 用户要的是外部隔离（docker / windows-token），但它没建起来、而配置又选了 fail-closed
     * ——这时写与执行类一律拒（读照常）。`policy` 后端的 partial 是预期状态，不置这一位。
     */
    let degradedFailClosed = false
    /** 容器执行器的退订函数（换后端/停插件时要收回）。 */
    let offRunner: (() => void) | null = null
    /** 受限令牌后端的收尾（回收私有临时目录的能力 ACE）。 */
    let offWinDispose: (() => void) | null = null
    /** 网络第二级体检结论（doctor）：布防完整 full / 任一项缺 partial。 */
    let networkTier: 'full' | 'partial' = 'partial'
    /** 体检的逐项明细（√/× 每项一句话）。 */
    let networkTierDetail = '尚未体检'
    /** 探测代次：异步探测回来时后端已经又换过一次，那就作废这次结果。 */
    let generation = 0
    let disposed = false

    const currentCwd = (): string => ctx.session.current().meta.cwd
    const currentSessionPath = (): string => ctx.session.current().filePath
    /** P4：受管安全要求（现读，文件改了按 mtime 自动重载）。 */
    const managedSecurity = () => loadManagedSecurity({ dscHome: DSC_HOME })
    const managedNetworkRestricted = (): boolean => {
      const state = managedSecurity()
      // 受管配置损坏时按 fail-closed 关网；否则按 requireNetworkRestricted。
      return state.present && (state.problems.length > 0 || state.requirements.requireNetworkRestricted === true)
    }
    const effectiveNetworkAccess = (base: boolean): boolean => (managedNetworkRestricted() ? false : base)
    /** 切档前按受管要求 + security.json 信任档检查；违规返回理由列表（空 = 允许）。 */
    const managedSwitchViolations = (mode: SandboxMode): string[] => {
      const violations: string[] = []
      const state = managedSecurity()
      if (state.present) violations.push(...checkManagedCompliance(state, { sandboxMode: mode }))
      const loaded = loadSecurityConfig({ dscHome: DSC_HOME })
      if (loaded.exists && loaded.problems.length > 0) {
        violations.push(`security.json 无效（fail-closed）：${loaded.problems.join('；')}`)
      }
      if (loaded.managed.present && loaded.managed.problems.length > 0) {
        violations.push(`managed-security.json 无效（fail-closed）：${loaded.managed.problems.join('；')}`)
      }
      if (loaded.effective.trustLevel === 'untrusted' && mode !== 'read-only') {
        violations.push('trustLevel=untrusted 的项目强制只读，不能切到其他档位')
      }
      return violations
    }

    /**
     * 沙箱档位**按会话**读（2026-10-28）：会话里有就用会话的，没有就把默认值钉进去。
     * 默认值来自 plugins.json 的沙箱配置——它只对「还没钉过的会话」与新会话生效。
     * P7：security.json 的 defaultPermissions / trustLevel 优先（损坏按只读 fail-closed）。
     */
    const defaultMode = (): SandboxMode => {
      const loaded = loadSecurityConfig({ dscHome: DSC_HOME })
      let configured: SandboxMode = readConfig().config.mode
      if (loaded.exists || loaded.managed.present) {
        if (loaded.problems.length > 0 || (loaded.managed.present && loaded.managed.problems.length > 0)) {
          return 'read-only'
        }
        const effective = loaded.effective
        if (effective.trustLevel === 'untrusted') return 'read-only'
        const id = effective.defaultPermissions
        if (id === ':read-only') configured = 'read-only'
        else if (id === ':workspace') configured = 'workspace-write'
        else if (id === ':danger-full-access') configured = 'danger-full-access'
        else if (id !== undefined) {
          const profile = resolveNamedPermissionProfile(effective, id, { cwd: currentCwd() })
          configured = profile === null ? 'read-only' : (legacySandboxFromPermissionProfile(profile) ?? 'read-only')
        }
      }
      const managed = loaded.managed
      if (managed.present) {
        // 受管要求下不能把新会话默认成不合规档位（尤其 danger-full-access）：选第一个合规候选，兜底只读。
        for (const candidate of [configured, 'workspace-write' as const, 'read-only' as const]) {
          if (checkManagedCompliance(managed, { sandboxMode: candidate }).length === 0) return candidate
        }
        return 'read-only'
      }
      return configured
    }
    /** 这次判定属于哪个会话：id → 路径 → 按路径只读加载；解析不到返回 null。 */
    const sessionOf = (sessionId?: string, sessionPath?: string): Session | null =>
      resolveGuardSession(ctx, { sessionId, sessionPath })
    /**
     * 非守卫路径（提示词段、服务查询）取会话：解析不到就按当前查看的会话，与修前一致。
     * 守卫本身不许用这个——那里取不到必须按拒（见 decide 开头）。
     */
    const sessionOrCurrent = (sessionId?: string, sessionPath?: string): Session =>
      sessionOf(sessionId, sessionPath) ?? ctx.session.current()
    /** 某个会话现在生效的沙箱档位（security.json untrusted/损坏强制只读）。 */
    const modeOf = (session: Session): SandboxMode => {
      const loaded = loadSecurityConfig({ dscHome: DSC_HOME })
      if (
        (loaded.exists && loaded.problems.length > 0) ||
        loaded.effective.trustLevel === 'untrusted' ||
        (loaded.managed.present && loaded.managed.problems.length > 0)
      ) {
        return 'read-only'
      }
      return permissionOf(session, 'sandbox', defaultMode())
    }
    /** 只读 peek（不补钉默认值）：world-state 的读路径必须无副作用、可重入。 */
    const peekModeOf = (session: Session): SandboxMode => {
      const loaded = loadSecurityConfig({ dscHome: DSC_HOME })
      if (
        (loaded.exists && loaded.problems.length > 0) ||
        loaded.effective.trustLevel === 'untrusted' ||
        (loaded.managed.present && loaded.managed.problems.length > 0)
      ) {
        return 'read-only'
      }
      return storedPermissions(session).sandbox ?? defaultMode()
    }

    /**
     * 组一份当前策略快照：设置与会话状态都现读，所以设置页改完立刻生效，不用重启宿主。
     * 沙箱私有临时目录顺手建出来（建不出来也不抛：策略会把它当普通路径判）。
     *
     * @param cwdOverride - 显式指定工作目录（守卫拿到的是 `input.cwd`，服务是 `canWrite` 的
     *   第二参）。为什么不直接用会话 cwd：可写根随「这次调用」走，同进程里可能同时有
     *   多个工作目录在跑；调用方给哪个目录，就按哪个目录算根。
     */
    /**
     * 本会话被用户逐次点头放宽出来的可写根：会话 jsonl 路径 → 绝对路径数组。
     *
     * 只有**审批卡上点「本会话允许」**这一条路能往里写（`grantSession`），
     * 而卡上给不给这个选项由审批层判（写类工具才有，命令类没有——命令的写目标静态界定不出来）。
     * 键是会话路径：一个会话放宽了，别的会话照旧被拦。
     */
    const sessionRoots = new Map<string, string[]>()

    const snapshot = (
      cwdOverride?: string,
      sessionPath?: string,
      modeOverride?: SandboxMode,
      sessionId?: string,
    ): { config: SandboxConfig; policy: SandboxPolicy; problems: string[] } => {
      const { config, problems } = readConfig()
      const cwd = cwdOverride ?? currentCwd()
      const loaded = loadSecurityConfig({ dscHome: DSC_HOME })
      const securityBroken =
        (loaded.exists && loaded.problems.length > 0) ||
        (loaded.managed.present && loaded.managed.problems.length > 0)
      const untrusted = loaded.effective.trustLevel === 'untrusted'
      let mode: SandboxMode = securityBroken || untrusted ? 'read-only' : (modeOverride ?? modeOf(ctx.session.current()))
      const granted = sessionPath === undefined ? [] : (sessionRoots.get(sessionPath) ?? [])
      // P3：`request_permissions` 批准后的 turn/session 增量权限（文件系统 + 网络）。
      const ownerId = sessionId ?? ctx.session.current().meta.id
      const approvalService = ctx.get('approval') as
        | { grantsFor?: (session: string) => AdditionalPermissionProfile }
        | undefined
      const additional = approvalService?.grantsFor?.(ownerId) ?? {}
      // 私有临时目录必须与受限令牌后端授权的**同一条**：那边算的是
      // `sandboxTmpDir(DSC_HOME, 规范化后的 cwd)`（backend.ts 的 canonicalWriteCwd，不带会话 id）。
      const tmpDir = sandboxTmpDir(DSC_HOME, canonicalWriteCwd(cwd))
      try {
        mkdirSync(tmpDir, { recursive: true })
      } catch {
        // 目录建不出来时写它就是失败的，不必在这里报错（工具自己会拿到真实错误）
      }
      const profileWritable: string[] = []
      const profileReadOnly: string[] = []
      let profileNetwork: boolean | undefined
      const profileProblems: string[] = []
      const profileId = loaded.effective.defaultPermissions
      if (!securityBroken && !untrusted && profileId !== undefined && !profileId.startsWith(':')) {
        const profile = resolveNamedPermissionProfile(loaded.effective, profileId, {
          cwd,
          extraWritableRoots: config.extraWritableRoots,
          readOnlySubpaths: config.readOnlySubpaths,
          privateTmpDir: tmpDir,
          networkAccess: config.networkAccess,
        })
        if (profile === null) {
          mode = 'read-only'
          profileProblems.push(`security.json 的权限档案「${profileId}」无法解析（fail-closed 按只读）`)
        } else if (profile.type === 'disabled') {
          if (mode !== 'read-only') mode = 'danger-full-access'
        } else if (profile.type === 'external') {
          mode = 'read-only'
          profileProblems.push(`security.json 的权限档案「${profileId}」是 external，沙箱无法自行落地（fail-closed 按只读）`)
        } else {
          profileNetwork = profile.network === 'enabled'
          if (profile.fileSystem.type === 'restricted' && mode !== 'read-only') {
            for (const entry of profile.fileSystem.entries) {
              const special = entry.path.kind === 'special' ? entry.path.value : null
              let base: string | null = entry.path.kind === 'path' ? resolve(cwd, entry.path.path) : null
              if (special === ':project-roots' || special === ':workspace_roots') base = cwd
              else if (special === ':tmpdir') base = tmpDir
              if (base === null) continue
              const target =
                entry.path.subpath === undefined || entry.path.subpath === ''
                  ? base
                  : resolve(base, entry.path.subpath)
              if (entry.access === 'write') profileWritable.push(target)
              else profileReadOnly.push(target)
            }
          }
        }
      }
      const networkAccess = untrusted
        ? false
        : effectiveNetworkAccess((profileNetwork ?? config.networkAccess) || additionalEnablesNetwork(additional))
      const extraWritableRoots = [
        ...config.extraWritableRoots,
        ...granted,
        ...writableRootsFromAdditional(additional, cwd),
        ...profileWritable,
      ]
      const readOnlySubpaths = [
        ...config.readOnlySubpaths,
        ...readOnlyPathsFromAdditional(additional, cwd),
        ...profileReadOnly,
      ]
      const effectiveConfig: SandboxConfig = {
        ...config,
        networkAccess,
        extraWritableRoots,
        readOnlySubpaths,
      }
      const policy = createPolicy({
        mode,
        cwd,
        tmpDir,
        extraWritableRoots,
        readOnlySubpaths,
        dscHome: DSC_HOME,
        networkAccess,
      })
      return { config: effectiveConfig, policy, problems: [...problems, ...profileProblems, ...policy.problems] }
    }

    /** 规则名 → 「怎么合法地做」。 */
    const howTo = (rule: string): string => {
      if (rule.startsWith('write-target:')) return legalWay(rule.slice('write-target:'.length) as PathCheck['rule'])
      if (rule === 'network-off') return '在「插件中心 → 文件与命令围栏」打开网络开关，或换成不需要联网的做法'
      if (rule === 'malformed-request') return '两个升权参数要么都给（sandbox_permissions + justification），要么都不给'
      return '换一个不需要改机器配置的做法；确需执行这条命令请让用户手工跑'
    }

    /** 记一次拒绝 + 拼给模型看的那句话（带档位、可写根、命中规则、下一步怎么走）。 */
    const refuse = (
      config: SandboxConfig,
      policy: SandboxPolicy,
      mode: SandboxMode,
      tool: string,
      verdict: FenceVerdict,
    ): { action: 'deny'; reason: string } => {
      denials.push({ at: Date.now(), tool, rule: verdict.rule, why: verdict.why })
      if (denials.length > DENY_BUFFER) denials.shift()
      const roots = policy.roots.length === 0 ? '（无）' : policy.roots.join('、')
      const reason =
        `沙箱拒绝这次 ${tool}：${verdict.why}。` +
        `当前档位 ${mode}（可写根：${roots}；网络：${config.networkAccess ? '开' : '关'}），` +
        `命中规则「${verdict.rule}」。${verdict.how}`
      return { action: 'deny', reason }
    }

    /** 写类调用：没有可认的写目标就不判（那是审批卡的活，别在这里瞎猜）。 */
    const writeVerdict = (policy: SandboxPolicy, target: string | undefined): FenceVerdict => {
      if (target === undefined || target.trim() === '') return PASS
      const check = checkWrite(policy, target)
      if (check.allowed) return PASS
      return { allowed: false, rule: check.rule, why: check.reason, how: legalWay(check.rule) }
    }

    /** 命令类调用：只有 forbidden 才拒；prompt/allow 都 defer（要不要问由审批层定）。 */
    const execVerdict = (config: SandboxConfig, policy: SandboxPolicy, command: string | undefined): FenceVerdict => {
      if (command === undefined || command.trim() === '') return PASS
      const rulesDocument = loadRulesDirectory(rulesDirectory(DSC_HOME))
      if (rulesDocument.problems.length > 0) {
        return {
          allowed: false,
          rule: 'rules-invalid',
          why: `命令规则文件有问题（fail-closed）：${rulesDocument.problems.join('；')}`,
          how: '修好 ~/.dsc/rules 目录下的规则文件或旧 policy.rules 后重试；不确定时先改回合法规则',
        }
      }
      const verdict = evaluateCommand(command, {
        networkAccess: config.networkAccess,
        checkWrite: (raw) => checkWrite(policy, raw),
        // P7：codex 兼容 `.rules`（$DSC_HOME/rules 目录下的规则文件）直接接进围栏判定。
        rulesDocument,
      })
      if (verdict.decision !== 'forbidden') return PASS
      return { allowed: false, rule: verdict.rule, why: verdict.reason, how: howTo(verdict.rule) }
    }

    // ── 守卫（order 8）────────────────────────────────────────────────────────

    const guard: ToolGuard = {
      id: 'sandbox',
      order: GUARD_ORDER,
      decide(input) {
        // 按这次调用的工作目录算可写根：input.cwd 就是循环传进来的会话目录，
        // 显式优先于会话状态，同进程多工作目录时才不会拿错根。
        const session = sessionOf(input.sessionId, input.sessionPath)
        // 判不清这次调用归谁就不动手：回落「用户正看着的那条」等于按别人的档位放行
        // （P0-8 原症状）。名册里没有、日志也读不回来，说明归属会话已经结束。
        if (session === null) {
          return {
            action: 'deny',
            reason:
              `沙箱拒绝这次 ${input.toolName}：这次调用归属的会话已经结束（名册里没有、会话日志也读不回来），` +
              '判不出该按哪一档沙箱执行。请在还开着的会话里重新发起。',
          }
        }
        const mode = modeOf(session)
        const { config, policy } = snapshot(input.cwd, input.sessionPath, mode, input.sessionId)
        // P4：受管安全要求合规检查（在任何自动放行/档位 defer/读放行之前，损坏配置按 fail-closed）。
        const managedState = managedSecurity()
        if (managedState.present) {
          const violations = checkManagedCompliance(managedState, {
            sandboxMode: mode,
            networkAccess: config.networkAccess,
          })
          if (violations.length > 0) {
            return refuse(config, policy, mode, input.toolName, {
              allowed: false,
              rule: 'managed-policy',
              why: `受管安全要求拒绝这次调用：${violations.join('；')}`,
              how: '把当前档位/权限/网络调到受管允许的范围，或让管理员修改 managed-security.json',
            })
          }
        }
        // 读限制不在本插件职责内：内核 path-policy 已经管凭据读取，这里再拒一次只会给两条理由
        if (input.risk === 'read') return { action: 'defer' }
        // 不设围栏的档位：整档交出去（审批与权限模式照常管）
        if (mode === 'danger-full-access') return { action: 'defer' }

        // 要的外部隔离没建起来 + 配置选了 fail-closed：写与执行类直接拒（读在上面已经放行）。
        // 这一条排在升权解析之前——升权是「放宽沙箱」，而此刻**沙箱本身不在**，
        // 放宽一个不存在的围栏没有意义，只会让人以为有隔离。（dsh 对 partial 的保守姿态。）
        if (degradedFailClosed) {
          const verdict: FenceVerdict = {
            allowed: false,
            rule: 'backend-unavailable',
            why: '你要的隔离后端（docker / Windows 受限令牌）没建起来，配置又选了「建不起来就拒」',
            how: '两条路：在「插件中心 → 文件与命令围栏」把后端换成策略围栏（进程内那个，接受 partial），或把「后端建不起来时」改回 degrade；也可以先修好后端（docker 起得来 / 提权 setup 成功）',
          }
          return refuse(config, policy, mode, input.toolName, verdict)
        }

        const request = readSandboxRequest(input.args)
        // 半截的升权请求一律拒：单独一个 sandbox_permissions（想偷偷放宽）
        // 或单独一个 justification，都不该放过去。
        if (request.kind === 'malformed') {
          const verdict: FenceVerdict = {
            allowed: false,
            rule: 'malformed-request',
            why: `升权参数不完整：${request.reason}`,
            how: howTo('malformed-request'),
          }
          return refuse(config, policy, mode, input.toolName, verdict)
        }

        const writeTargets =
          input.risk === 'write'
            ? (input.targets ?? (input.target === undefined ? [] : [input.target])).filter((item) => item.trim() !== '')
            : []
        let verdict: FenceVerdict = PASS
        if (input.risk === 'write') {
          // 多目标（ops_copy / ops_move 的源与目标、未知工具多候选）必须逐个判：任一越界就按越界拒绝。
          for (const target of writeTargets) {
            const checked = writeVerdict(policy, target)
            if (!checked.allowed) {
              verdict = checked
              break
            }
          }
        } else if (input.risk === 'exec') {
          verdict = execVerdict(config, policy, input.command)
        }
        if (verdict.allowed) return { action: 'defer' }
        // 请求完整（成对）→ 按**它要的那一档**办（两档在这里才真正分家）：
        //   danger-full-access 这一次跳过沙箱判定（defer 出去，卡上还会让用户点）；
        //   workspace-write    留在沙箱里，只把这一次的目标并进可写根**重判一遍**——
        //                      网络开关、只读子路径、受保护路径照旧生效，所以它仍然可能被拒。
        // 少了这一步，「留在沙箱内」与「整个出沙箱」就是同一件事（以前就是这样，两档是死的）。
        if (request.kind === 'ok') {
          if (request.permission === 'danger-full-access') return { action: 'defer' }
          // 写目标认不出来（命令类）时没法「按更宽的边界重判」：只能整条 defer 出去，
          // 由审批卡兜底——这一条在卡片说明里写明了。
          if (writeTargets.length === 0) return { action: 'defer' }
          const widenedPolicy = { ...policy, roots: [...policy.roots, ...writeTargets.map((target) => resolve(target))] }
          let widened: PathCheck | null = null
          for (const target of writeTargets) {
            const checked = checkWrite(widenedPolicy, target)
            if (!checked.allowed) {
              widened = checked
              break
            }
          }
          if (widened === null) return { action: 'defer' }
          return refuse(config, policy, mode, input.toolName, {
            allowed: false,
            rule: widened.rule,
            why: `${widened.reason}（模型请求的是「留在沙箱内放宽写边界」，可写根放宽到这一次的目标后**仍然**不合法）`,
            how: legalWay(widened.rule),
          })
        }
        // 越界但这件事可以问用户一次（参考实现只读档的语义）：沙箱只 defer，
        // 审批卡是最后一道。审批插件不在场时不能 defer——那等于无人把关地放行。
        if (askableRule(verdict.rule) && ctx.get('approval') !== undefined) return { action: 'defer' }
        return refuse(config, policy, mode, input.toolName, verdict)
      },
    }
    const offGuard = ctx.guards.register(guard)
    ctx.effect(() => offGuard, 'sandbox: guards.register')

    // ── 改动前预览守卫（order 25，原 @pneuma/file-review）────────────────────

    /**
     * 预览的配置与沙箱同一份：插件行少了 `file-review` 那一条，配置就得落在 `sandbox` 条目下，
     * 否则设置页写进去没人读。守卫 id 与 order 都不动，链上的位置与合包之前逐字一致。
     */
    const reviewConfig = (): ReviewConfig => readReviewConfig(passed)
    const review = createReviewGuard({
      config: reviewConfig,
      // 带会话归属：后台 agent 写文件时，diff 预览不该画到用户正在看的会话里（0.6.68）
      emit: (text, sessionPath) => ctx.emit('dsc/notice', text, undefined, sessionPath),
    })
    const offReviewGuard = ctx.guards.register(review.guard)
    ctx.effect(() => offReviewGuard, 'sandbox: guards.register（改动前预览）')

    // ── 系统提示段（降级必须可见）─────────────────────────────────────────────

    /**
     * 强制等级 → 一句人话。
     *
     * 等级从参数进来，不读全局 `enforcement`：全局值记的是「进程级后端建到哪一步」，
     * 与会话实际生效的等级可能不是一回事（见 {@link effectiveEnforcement}）。
     * 读全局会让提示词出现「partial（none：当前档位不设围栏）」这种自相矛盾的话。
     */
    const enforcementText = (level: SandboxEnforcement): string => {
      switch (level) {
        case 'full':
          return '命令的执行体被换成了容器（网络与文件系统由容器隔离）'
        case 'partial':
          return '进程内策略围栏（拦得住自己发起的工具调用，拦不住命令内部的任意写）'
        default:
          return '当前档位不设围栏'
      }
    }

    /**
     * 某个会话实际生效的强制等级。
     *
     * 全局 `enforcement` 记的是「进程级后端建到哪一步」：默认档是 danger-full-access 时
     * refreshBackend 会提前返回，全局值停在 none；但另一个会话切到 workspace-write 时，
     * 守卫仍按进程内策略围栏拦越界写——所以对非 danger 会话，实际等级至少是 partial。
     * 直接把全局值写进设置页/系统提示就会谎报「none：不设围栏」。
     */
    const effectiveEnforcement = (mode: SandboxMode): SandboxEnforcement =>
      mode === 'danger-full-access' ? 'none' : enforcement === 'none' ? 'partial' : enforcement

    /** 「等级 + 一句解释」连在一起写，两半永远取同一档。 */
    const enforcementNote = (mode: SandboxMode): string => {
      const level = effectiveEnforcement(mode)
      return `${level} —— ${enforcementText(level)}`
    }

    const promptText = (scope?: { sessionId?: string; cwd?: string }, options?: { peek?: boolean }): string => {
      // 这个 agent 自己的档位（后台会话不该拿「你此刻点开的会话」的沙箱说明）。
      const session = sessionOrCurrent(scope?.sessionId)
      const mode = options?.peek === true ? peekModeOf(session) : modeOf(session)
      const { config, policy, problems } = snapshot(scope?.cwd, undefined, mode, scope?.sessionId)
      if (mode === 'danger-full-access') {
        const line = '【沙箱】档位 danger-full-access：沙箱不设围栏，写盘与命令只受权限模式与审批卡约束。'
        return problems.length > 0 ? `${line}
⚠ 沙箱配置有问题（已按默认值兜底）：${problems.join('；')}` : line
      }
      const lines: string[] = []
      lines.push(`【沙箱】档位 ${mode}｜强制执行 ${enforcementNote(mode)}`)
      lines.push(
        `可写根：${policy.roots.length === 0 ? '（无，只读档不许写盘）' : policy.roots.join('、')}；` +
          `只读子路径：${policy.readOnlySubpaths.length === 0 ? '（无）' : policy.readOnlySubpaths.join('、')}；` +
          `网络：${config.networkAccess ? '开' : '关（要联网的命令会被直接拒）'}`,
      )
      if (activeBackend === 'windows-token') {
        // 用真正生效的后端，不用 config.backend：自动档时配置里仍是 policy，
        // 照配置说的话模型会以为只有策略围栏，白白不敢跑正常命令。
        lines.push(
          `${backendAuto ? '当前后端是自动启用的 Windows 受限令牌（用户没显式选过后端）：' : '当前后端是 Windows 受限令牌：'}` +
            `命令内部的越界写（脚本里的 fs.writeFile 这类）会被系统层直接拒绝；读不受限；网络第二级体检 ${networkTier}（明细见 /sandbox）。`,
        )
      } else {
        lines.push('策略围栏拦得住 dsc 自己发起的工具调用，拦不住命令内部的任意写（脚本里的 fs.writeFile 这类）；要真隔离，请在「插件中心 → 文件与命令围栏」把后端换成 Windows 受限令牌（本机即可，无需 docker）或容器。')
      }
      lines.push('要写到可写根之外（例如另一个盘的项目目录），只能在这一次调用里同时给 sandbox_permissions 与 justification，且照常会弹审批卡让用户点。')
      if (degradedFailClosed) {
        lines.push('⚠ 你要的隔离后端没建起来，且配置选了「后端建不起来就拒」：写与执行类工具现在会被沙箱直接拒（读照常）。修法见「插件中心 → 文件与命令围栏」。')
      }
      if (problems.length > 0) lines.push(`⚠ 沙箱配置有问题（已按默认值兜底）：${problems.join('；')}`)
      return lines.join('\n')
    }
    // 沙箱说明挂在**请求末尾的环境快照**里，不进系统提示词（2026-10-30 报障）：
    // 档位一改系统提示词就变，服务端前缀缓存从那一行起全失效（实测切一次权限，
    // 下一次请求 59K 未命中、只命中 4K）。挪到快照之后前缀稳定，模型每轮照样看到最新档位。
    // 子代理不受影响：它本来就不拿系统提示词里的这段（见 subagent 插件自己的提示词）。
    // world-state history 段：沙箱说明从每轮环境快照改为「首轮全量、变化时整段替换」。
    // 旧的 env-facts 通道始终登记：world-state 在本会话启用时返回空串不重复；插件不在
    // （最小装配 / 假 ctx）或会话 opt-out（superagent）时仍拿到沙箱说明。
    let offPrompt: (() => void) | undefined
    const wsService = (ctx as unknown as { get?: (name: string) => unknown }).get?.('worldState') as
      | {
          register?: (section: unknown) => () => void
          isActive?: (sessionId: string) => boolean
        }
      | undefined
    const worldStateActive = (sessionId: string): boolean => {
      if (typeof wsService?.register !== 'function') return false
      if (typeof wsService.isActive !== 'function') return true
      try {
        return wsService.isActive(sessionId)
      } catch {
        return false
      }
    }
    if (typeof wsService?.register === 'function') {
      const offSandboxState = wsService.register!({
        id: 'sandbox',
        order: 150,
        version: 1,
        budget: 8_000,
        read(scope: { sessionId: string; cwd: string; stateSession?: Session }) {
          const stateId = scope.stateSession?.meta.id ?? scope.sessionId
          const mode = peekModeOf(sessionOrCurrent(stateId))
          const text = promptText({ sessionId: stateId, cwd: scope.cwd }, { peek: true })
          // 快照只留状态与正文指纹：正文每次 sync 现渲染，不把整段说明重复存进日志。
          return { mode, enforcement: effectiveEnforcement(mode), digest: worldStateHash(text) }
        },
        renderFull(scope: { sessionId: string; cwd: string; stateSession?: Session }) {
          const stateId = scope.stateSession?.meta.id ?? scope.sessionId
          return `## 沙箱\n${promptText({ sessionId: stateId, cwd: scope.cwd }, { peek: true })}`
        },
        renderChange(next: { mode: SandboxMode; enforcement: string; digest: string } | null, _prev: unknown, scope: { sessionId: string; cwd: string; stateSession?: Session }) {
          if (next === null) return '## 沙箱（撤销）\n之前的沙箱说明不再适用。'
          const stateId = scope.stateSession?.meta.id ?? scope.sessionId
          return `## 沙箱（替换）\n以下为当前沙箱说明，替换之前的说明（之前的不再适用）。\n\n${promptText({ sessionId: stateId, cwd: scope.cwd }, { peek: true })}`
        },
      })
      ctx.effect(() => offSandboxState, 'sandbox: worldState.register')
    }
    offPrompt = ctx.prompt.registerEnvFacts('sandbox', (session) => {
      const sessionId = session?.meta.id ?? ctx.session.current().meta.id
      return worldStateActive(sessionId)
        ? ''
        : promptText({ sessionId: session?.meta.id, cwd: session?.meta.cwd })
    })
    ctx.effect(() => offPrompt ?? (() => {}), 'sandbox: prompt.registerEnvFacts')

    // ── 后端探测与降级 ────────────────────────────────────────────────────────

    /**
     * 按当前设置重新决定后端与强制执行等级。
     *
     * 三档结果：不设围栏（none）/ 策略围栏（partial）/ 容器（full）。
     * 容器探测失败**不拒执行**，只是把「真隔离」降级成「审批卡兜底」并如实上报——
     * 这是与 dsh 的 fail-closed 最大的分歧点，理由写在 backends.ts 文件头。
     */
    const refreshBackend = async (): Promise<string> => {
      generation += 1
      const mine = generation
      offRunner?.()
      offRunner = null
      offWinDispose?.()
      offWinDispose = null
      degradedFailClosed = false
      const { config, explicitBackend } = readConfig()
      // P4：Linux / macOS / Windows MXC 三个平台原生后端（不经过纯函数选择，避免影响旧规则）。
      const platformBackend =
        config.backend === 'linux-bubblewrap' || config.backend === 'macos-seatbelt' || config.backend === 'windows-mxc'
          ? config.backend
          : null

      if (config.mode === 'danger-full-access' && platformBackend === null) {
        enforcement = 'none'
        activeBackend = 'policy'
        backendAuto = false
        // 这一档不设围栏，后端与「建不起来就拒」都不参与判定。说清楚，
        // 免得用户以为选了 fail-closed 就一定拒——那和「完全访问」的语义相抵。
        backendDetail =
          config.backend !== 'policy' && config.onUnavailable === 'fail-closed'
            ? '档位 danger-full-access：不设围栏；后端与「建不起来就拒」在这一档不生效'
            : '档位 danger-full-access：不设围栏'
        ctx.emit('dsc/changed')
        return backendDetail
      }

      if (platformBackend !== null) {
        const probe = (): { available: boolean; detail: string } => {
          if (platformBackend === 'linux-bubblewrap') {
            if (process.platform !== 'linux') return { available: false, detail: 'linux-bubblewrap 只能用在 Linux' }
            return probeLinuxBubblewrap()
          }
          if (platformBackend === 'macos-seatbelt') {
            if (process.platform !== 'darwin') return { available: false, detail: 'macos-seatbelt 只能用在 macOS' }
            return probeSeatbelt()
          }
          if (process.platform !== 'win32') return { available: false, detail: 'windows-mxc 只能用在 Windows' }
          return probeWindowsMxcHelper({ dscHome: DSC_HOME, env: process.env })
        }
        const result = probe()
        if (!result.available) {
          activeBackend = 'policy'
          backendAuto = false
          enforcement = 'partial'
          degradedFailClosed = config.onUnavailable === 'fail-closed'
          backendDetail = degradedFailClosed
            ? `${platformBackend} 原生后端不可用，且配置选了「后端建不起来就拒」：写与执行类工具一律拒（读照常）。${result.detail}`
            : `${platformBackend} 原生后端不可用，已降级为策略围栏：${result.detail}`
          ctx.transcript.system(`沙箱：${backendDetail}`)
          ctx.emit('dsc/changed')
          return backendDetail
        }
        const commonOptions = {
          // 按本次命令所属会话解析档位、可写根、只读子路径与网络（含 session 档/grants/security.json）。
          effective: (run: { cwd: string; sessionId?: string; sessionPath?: string }) => {
            const session = sessionOf(run.sessionId, run.sessionPath)
            const mode = session === null ? 'read-only' : modeOf(session)
            if (mode === 'danger-full-access') {
              return {
                mode,
                networkAccess: effectiveNetworkAccess(readConfig().config.networkAccess),
              }
            }
            const snap = snapshot(run.cwd, session?.filePath ?? run.sessionPath, mode, session?.meta.id ?? run.sessionId)
            return {
              mode,
              writableRoots: snap.policy.roots,
              readOnlySubpaths: snap.policy.readOnlySubpaths,
              networkAccess: snap.config.networkAccess,
              tmpDir: snap.policy.tmpDir,
            }
          },
          mode: (): 'read-only' | 'workspace-write' =>
            readConfig().config.mode === 'read-only' ? 'read-only' : 'workspace-write',
          extraRoots: (): readonly string[] => {
            const cfg = readConfig().config
            return [
              ...cfg.extraWritableRoots,
              ...(cfg.grantCacheRoots ? existingCacheRoots(process.platform, process.env) : []),
            ]
          },
          readOnlySubpaths: (): readonly string[] => readConfig().config.readOnlySubpaths,
          networkAccess: () => effectiveNetworkAccess(readConfig().config.networkAccess),
          dscHome: DSC_HOME,
        }
        const runner =
          platformBackend === 'linux-bubblewrap'
            ? createLinuxBubblewrapRunner(commonOptions)
            : platformBackend === 'macos-seatbelt'
              ? createMacSeatbeltRunner(commonOptions)
              : createWindowsMxcRunner(commonOptions)
        offRunner = registerCommandRunner(runner)
        offWinDispose = null
        enforcement = 'full'
        activeBackend = platformBackend
        backendAuto = false
        backendDetail =
          platformBackend === 'linux-bubblewrap'
            ? `Linux 沙箱后端已启用（bwrap：${probeLinuxBubblewrap().detail}）`
            : platformBackend === 'macos-seatbelt'
              ? `macOS Seatbelt 沙箱后端已启用（${probeSeatbelt().detail}）`
              : `Windows MXC 原生 helper 沙箱后端已启用（${probeWindowsMxcHelper({ dscHome: DSC_HOME, env: process.env }).detail}）`
        ctx.emit('dsc/changed')
        return backendDetail
      }

      // 用纯函数决定真正用哪个后端（优先级与理由见 policy.ts 的 resolveBackendChoice）。
      // 探测按需做：只有「显式选了受限令牌」或「默认档可能自动升上来」这两条路才值得碰 koffi。
      const needsTokenProbe =
        config.backend === 'windows-token' ||
        (config.backend === 'policy' && !explicitBackend && process.platform === 'win32')
      const tokenProbe = needsTokenProbe ? probeWindowsToken() : { available: false, detail: '' }
      const choice = resolveBackendChoice({
        configured: config.backend,
        explicit: explicitBackend,
        platform: process.platform,
        windowsTokenReady: tokenProbe.available,
        mode: config.mode,
      })

      if (choice.backend === 'windows-token') {
        backendAuto = choice.reason === 'auto'
        activeBackend = 'windows-token'
        // 账本在 = 提权 setup 成功过：走账号分支（runner 以专用账号跑命令，网络过白名单代理）
        const setupState = readSetupState(DSC_HOME)
        const account = setupState !== null && setupState.ok
          ? { name: setupState.state.account, sid: setupState.state.sid, dscHome: DSC_HOME, proxyPort: setupState.state.proxyPort }
          : undefined
        const handle: WindowsTokenRunnerHandle = createWindowsTokenRunner({
          mode: config.mode === 'read-only' ? 'read-only' : 'workspace-write',
          // 这里只是「挂载时所在会话」的起点；之后每次调用按 run.cwd 现算可写根（常驻多会话）
          cwd: currentCwd(),
          // 附加根之外，还把「只写缓存」的常见目录（npm/pnpm/cargo/pip/yarn）一起放行：
          // `pnpm install`、`cargo build` 会往这些目录写，不给就被 ACL 当成越界拒掉。
          extraRoots: [
            ...config.extraWritableRoots,
            ...(config.grantCacheRoots ? existingCacheRoots(process.platform, process.env) : []),
          ],
          networkAccess: () => effectiveNetworkAccess(readConfig().config.networkAccess),
          networkAllowlist: () => readConfig().config.networkAllowlist,
          managed: () => {
            const state = managedSecurity()
            return state.present && state.problems.length === 0 ? state.requirements : undefined
          },
          managedProblems: () => {
            const state = managedSecurity()
            return state.present ? state.problems : []
          },
          networkRules: () => loadRulesDirectory(rulesDirectory(DSC_HOME)).networkRules,
          rulesProblems: () => loadRulesDirectory(rulesDirectory(DSC_HOME)).problems,
          ...(account === undefined ? {} : { account }),
          onDetail: (message) => {
            if (!disposed) ctx.transcript.system(`沙箱：${message}`)
          },
        })
        offRunner = registerCommandRunner(handle.runner)
        offWinDispose = handle.dispose
        // 如实上报：账号分支在位 = FS 与网络双层锁死（full）；只有受限令牌时
        // 硬链接别名/读不受限是结构性缺口，网络只有软墙（partial），缺口在 detail 说透
        enforcement = handle.networkEnforced ? 'full' : 'partial'
        const baseDetail = account === undefined
          ? `Windows 受限令牌：命令内部越界写被系统层拦截（${handle.describe()}）`
          : `Windows 受限令牌 + 专用账号（${account.name}）：越界写与越界出网都被系统层拦截（${handle.describe()}）`
        // 自动档要说明「这是替你打开的、在哪改回去」，否则用户会以为自己选过。
        backendDetail = backendAuto
          ? `已自动启用系统级隔离（可在设置里改回策略围栏）；${baseDetail}`
          : baseDetail
        ctx.emit('dsc/changed')
        return backendDetail
      }

      if (config.backend === 'windows-token') {
        // 显式选了受限令牌但探测不可用：回落策略围栏。降级说明只在这里说，
        // resolveBackendChoice 只负责「选」，不重复编理由。
        activeBackend = 'policy'
        backendAuto = false
        enforcement = 'partial'
        degradedFailClosed = config.onUnavailable === 'fail-closed'
        backendDetail = degradedFailClosed
          ? `Windows 受限令牌后端不可用，且配置选了「后端建不起来就拒」：写与执行类工具一律拒（读照常）。${tokenProbe.detail}`
          : `Windows 受限令牌后端不可用，已降级为策略围栏：${tokenProbe.detail}`
        ctx.transcript.system(`沙箱：${backendDetail}`)
        ctx.emit('dsc/changed')
        return backendDetail
      }

      if (config.backend === 'docker') {
        const probe = await probeDocker({})
        if (disposed || mine !== generation) return '后端被再次切换，这次探测结果作废'
        if (!probe.available) {
          activeBackend = 'policy'
          // 从自动升上来的受限令牌切到 docker、又没建起来：这一路不再是「自动启用」，复位后
          // /sandbox 才不会拼出「docker（已自动启用系统级隔离）」这种自相矛盾的话。
          backendAuto = false
          enforcement = 'partial'
          degradedFailClosed = config.onUnavailable === 'fail-closed'
          backendDetail = degradedFailClosed
            ? `容器后端不可用，且配置选了「后端建不起来就拒」：写与执行类工具一律拒（读照常）——${probe.detail}`
            : `容器后端不可用，已降级为策略围栏：${probe.detail}`
          ctx.transcript.system(
            degradedFailClosed
              ? `沙箱：选的容器后端用不了，按配置 fail-closed 处理，写与执行类工具一律拒——${probe.detail}`
              : `沙箱：选的容器后端用不了，已降级为策略围栏（强制执行 partial，照常执行 + 审批卡兜底）——${probe.detail}`,
          )
          ctx.emit('dsc/changed')
          return backendDetail
        }
        const runner = createDockerRunner({
          image: config.image,
          networkAccess: () => effectiveNetworkAccess(readConfig().config.networkAccess),
          readOnly: () => readConfig().config.mode === 'read-only',
        })
        offRunner = registerCommandRunner(runner)
        enforcement = 'full'
        activeBackend = 'docker'
        // 用户已显式选了 docker：自动档的标记必须清掉，否则 /sandbox 会说「docker（已自动启用
        // 系统级隔离……配置里的 backend 仍是 docker）」。
        backendAuto = false
        backendDetail = `容器后端可用（${probe.detail}），命令在 ${config.image} 里跑`
        ctx.emit('dsc/changed')
        return backendDetail
      }

      // 剩下这一档：策略围栏（显式选过 policy，或默认档在本机不满足自动升的条件）。
      activeBackend = 'policy'
      backendAuto = false
      enforcement = 'partial'
      // 默认档本来该自动升、但受限令牌不可用：把原因说出来（降级必须可见），
      // 否则用户看到「默认策略围栏」会以为自动档根本没做。
      backendDetail =
        needsTokenProbe && config.backend === 'policy' && !tokenProbe.available
          ? `进程内策略围栏（默认后端）；自动启用系统级隔离没成：${tokenProbe.detail}`
          : '进程内策略围栏（默认后端，不需要外部进程）'
      ctx.emit('dsc/changed')
      return backendDetail
    }

    /** 挂载时那条可见说明：只讲档位、强制等级与网络，明细（后端、可写根）在 /sandbox 与设置里。 */
    const mountLine = (): string => {
      const { config, problems } = snapshot()
      const effective = effectiveEnforcement(modeOf(ctx.session.current()))
      const head = `沙箱已就绪：档位 ${modeOf(ctx.session.current())}｜强制执行 ${effective}｜网络 ${config.networkAccess ? '开' : '关'}`
      const tail = effective === 'partial'
        ? (activeBackend === 'windows-token'
          ? (backendAuto
            // 自动档要说全三件事：真隔离生效了、是替你打开的、在哪关。
            ? '。已自动启用系统级隔离（可在设置里改回策略围栏），越界写被系统层拦截；明细见 /sandbox。'
            : '。越界写已被系统层拦截；明细见 /sandbox。')
          : '。策略围栏拦得住工具调用，拦不住命令内部的任意写，要真隔离请在「插件中心 → 文件与命令围栏」换后端。')
        : '。'
      const warn = problems.length === 0 ? '' : ` ⚠ 配置有问题（已按默认值兜底）：${problems.join('；')}`
      return `${head}${tail}${warn}`
    }

    /** 跑一次网络第二级体检（不抛：任何异常都变成明细里的一条）。 */
    const refreshNetworkTier = async (): Promise<void> => {
      if (process.platform !== 'win32') {
        networkTier = 'partial'
        networkTierDetail = '非 Windows 平台：网络第二级不适用'
        ctx.emit('dsc/changed')
        return
      }
      try {
        const result = await doctorWindowsNetwork(DSC_HOME)
        networkTier = result.tier
        networkTierDetail = result.details.join('；')
      } catch (error) {
        networkTierDetail = `体检失败：${error instanceof Error ? error.message : String(error)}`
      }
      ctx.emit('dsc/changed')
    }

    /**
     * 这台机器装过网络第二级没有：账本能读通且字段齐才算「装过」。
     * 半截/坏掉的账本不算——卸载按钮不该因为一个读不通的文件冒出来。
     */
    const setupInstalled = (): boolean => {
      const state = readSetupState(DSC_HOME)
      return state !== null && state.ok
    }

    // ── 设置分区 ─────────────────────────────────────────────────────────────

    /** `/sandbox` 与设置页共用的一份现状文本。 */
    const report = (): string => {
      const { config, policy, problems } = snapshot()
      const lines: string[] = []
      lines.push(`沙箱现状：当前会话档位 ${modeOf(ctx.session.current())}｜新会话默认 ${config.mode}｜强制执行 ${effectiveEnforcement(modeOf(ctx.session.current()))}`)
      // 自动档时 config.backend 仍是 policy：先把「实际生效的」写在前面，再说配置里写的是什么。
      const backendLine = backendAuto
        ? `${activeBackend}（已自动启用系统级隔离，可在设置里改回策略围栏；配置里的 backend 仍是 ${config.backend}）`
        : config.backend
      lines.push(`后端：${backendLine} —— ${backendDetail}`)
      lines.push(`可写根（${String(policy.roots.length)}）：`)
      if (policy.roots.length === 0) lines.push('  （无：只读档不许写盘）')
      for (const root of policy.roots) lines.push(`  ${root}`)
      lines.push(`只读子路径（${String(policy.readOnlySubpaths.length)}）：${policy.readOnlySubpaths.length === 0 ? '无' : ''}`)
      for (const sub of policy.readOnlySubpaths) lines.push(`  ${sub}`)
      lines.push(`网络：${config.networkAccess ? '开' : '关'}｜出网白名单 ${String(config.networkAllowlist.length)} 项｜沙箱私有临时目录：${policy.tmpDir}`)
      lines.push(`后端建不起来时：${config.onUnavailable}${degradedFailClosed ? '（当前正处在这个状态：写与执行类一律拒）' : ''}`)
      // 本会话被「本会话允许」放宽出来的可写根：不列出来用户会以为自己的批次没生效（或以为放宽丢了）。
      const granted = sessionRoots.get(currentSessionPath()) ?? []
      if (granted.length > 0) {
        lines.push(`本会话放宽出来的可写根（${String(granted.length)}）：`)
        for (const root of granted) lines.push(`  ${root}`)
      }
      if (process.platform === 'win32') lines.push(`网络第二级：${networkTier} —— ${networkTierDetail}`)
      lines.push('最近 3 次拒绝：')
      if (denials.length === 0) lines.push('  （还没有）')
      for (const one of denials) lines.push(`  [${clockText(one.at)}] ${one.tool} · ${one.rule} —— ${one.why}`)
      if (problems.length > 0) lines.push(`⚠ 配置有问题（已按默认值兜底）：${problems.join('；')}`)
      return lines.join('\n')
    }

    /**
     * 沙箱三档的下拉项：本会话档位与「新会话默认」两组共用同一份文案，
     * 所以写成工厂——模块导入时求值会把语言钉死在导入那一刻。
     */
    const modeOptions = (): Array<{ value: SandboxMode; label: string }> => [
      { value: 'read-only', label: t('field.mode.option.read-only') },
      { value: 'workspace-write', label: t('field.mode.option.workspace-write') },
      { value: 'danger-full-access', label: t('field.mode.option.danger-full-access') },
    ]

    const section: SettingsSectionSpec = {
      id: SANDBOX_CONFIG_KEY,
      title: t('section.title'),
      subtitle: t('section.subtitle'),
      order: SECTION_ORDER,
      // 预览那几个字段跟围栏是两件事，收进一组：桌面上是组头，TUI 是一行「改动预览 ›」。
      groups: [{ id: REVIEW_GROUP, title: t('review.group.title'), description: t('review.group.description') }],
      fields(): SettingsField[] {
        const { config, policy, problems } = snapshot()
        const reviewStats = review.stats()
        const list: SettingsField[] = [
          {
            type: 'select',
            key: 'mode',
            label: t('field.mode.label'),
            options: modeOptions(),
            help: t('field.mode.help'),
          },
          {
            type: 'select',
            key: 'defaultMode',
            label: t('field.defaultMode.label'),
            options: modeOptions(),
            help: t('field.defaultMode.help'),
          },
          {
            type: 'select',
            key: 'onUnavailable',
            label: t('field.onUnavailable.label'),
            options: [
              { value: 'degrade', label: t('field.onUnavailable.option.degrade') },
              { value: 'fail-closed', label: t('field.onUnavailable.option.fail-closed') },
            ],
            help: t('field.onUnavailable.help'),
          },
          {
            type: 'switch',
            key: 'networkAccess',
            label: t('field.networkAccess.label'),
            help: t('field.networkAccess.help'),
          },
          {
            type: 'text',
            key: 'networkAllowlist',
            label: t('field.networkAllowlist.label'),
            mono: true,
            placeholder: 'registry.npmjs.org; *.example.com',
            help: t('field.networkAllowlist.help'),
          },
          {
            type: 'text',
            key: 'extraWritableRoots',
            label: t('field.extraWritableRoots.label'),
            mono: true,
            placeholder: 'D:\\shared; /srv/cache',
            help: t('field.extraWritableRoots.help'),
          },
          {
            type: 'text',
            key: 'readOnlySubpaths',
            label: t('field.readOnlySubpaths.label'),
            mono: true,
            placeholder: 'D:\\proj\\generated',
            help: t('field.readOnlySubpaths.help'),
          },
          {
            type: 'select',
            key: 'backend',
            label: t('field.backend.label'),
            options: [
              { value: 'policy', label: t('field.backend.option.policy') },
              { value: 'windows-token', label: t('field.backend.option.windows-token') },
              { value: 'docker', label: t('field.backend.option.docker') },
              { value: 'linux-bubblewrap', label: t('field.backend.option.linux-bubblewrap') },
              { value: 'macos-seatbelt', label: t('field.backend.option.macos-seatbelt') },
              { value: 'windows-mxc', label: t('field.backend.option.windows-mxc') },
            ],
            help: t('field.backend.help'),
          },
          {
            type: 'switch',
            key: 'grantCacheRoots',
            label: t('field.grantCacheRoots.label'),
            help: t('field.grantCacheRoots.help'),
          },
          {
            type: 'text',
            key: 'image',
            label: t('field.image.label'),
            mono: true,
            placeholder: DEFAULT_SANDBOX_IMAGE,
            help: t('field.image.help', { image: DEFAULT_SANDBOX_IMAGE }),
          },
          { type: 'info', label: t('field.enforcement.label'), text: enforcementNote(modeOf(ctx.session.current())) },
          { type: 'info', label: t('field.backendStatus.label'), text: backendDetail },
          { type: 'info', label: t('field.tmpDir.label'), mono: true, copyable: true, text: policy.tmpDir },
          { type: 'info', label: t('field.effective.label'), text: describePolicy(policy) },
          {
            type: 'info',
            label: t('field.denials.label'),
            text: denials.length === 0 ? t('field.denials.empty') : denials.map((one) => `[${clockText(one.at)}] ${one.tool} · ${one.rule} —— ${one.why}`).join('\n'),
          },
          {
            type: 'button',
            action: 'probe',
            label: t('field.probe.label'),
            style: 'ghost',
            help: t('field.probe.help'),
          },
        ]
        if (process.platform === 'win32') {
          list.push(
            { type: 'info', label: t('field.networkTier.label'), text: `${networkTier} —— ${networkTierDetail}` },
            {
              type: 'button',
              action: 'setup',
              label: t('field.setup.label'),
              style: 'ghost',
              help: t('field.setup.help'),
            },
          )
          // 只有「装过」才给卸载入口：账本读不通（半截文件/坏 JSON）不算装过，
          // 否则这台机器上会多出一个按了也不知道会发生什么的按钮
          if (setupInstalled()) {
            list.push({
              type: 'button',
              action: 'uninstall',
              label: t('field.uninstall.label'),
              style: 'ghost',
              help: t('field.uninstall.help'),
            })
          }
          list.push({
            type: 'button',
            action: 'doctor',
            label: t('field.doctor.label'),
            style: 'ghost',
            help: t('field.doctor.help'),
          })
        }
        // ── 改动预览（原 @pneuma/file-review 的设置分区，0.9.0 并进这一分区的「改动预览」组）
        // 字段 key 与从前的设置分区一致（enabled / maxLines / contextLines），落盘仍在
        // ~/.dsc/plugins.json 的 sandbox 条目下——插件行少了一条，配置不能跟着丢。
        list.push(
          {
            type: 'switch',
            key: 'enabled',
            group: REVIEW_GROUP,
            label: t('review.field.enabled.label'),
            help: t('review.field.enabled.help'),
          },
          {
            type: 'number',
            key: 'maxLines',
            group: REVIEW_GROUP,
            label: t('review.field.maxLines.label'),
            min: REVIEW_RANGES.maxLines.min,
            max: REVIEW_RANGES.maxLines.max,
            step: 10,
            help: t('review.field.maxLines.help', { lines: String(REVIEW_DEFAULTS.maxLines) }),
          },
          {
            type: 'number',
            key: 'contextLines',
            group: REVIEW_GROUP,
            label: t('review.field.contextLines.label'),
            min: REVIEW_RANGES.contextLines.min,
            max: REVIEW_RANGES.contextLines.max,
            step: 1,
            help: t('review.field.contextLines.help'),
          },
          { type: 'info', group: REVIEW_GROUP, label: t('review.field.chain.label'), text: t('review.field.chain.text') },
          {
            type: 'info',
            group: REVIEW_GROUP,
            label: t('review.field.stats.label'),
            text: t('review.field.stats.text', {
              emitted: String(reviewStats.emitted),
              truncated: String(reviewStats.truncated),
            }),
          },
        )
        if (problems.length > 0) {
          list.push({
            type: 'info',
            label: t('field.problems.label'),
            text: problems.join('；'),
            help: t('field.problems.help'),
            // 插件详情页默认不画只读行；坏配置这条必须留。
            alert: true,
          })
        }
        return list
      },
      values(): SettingsValues {
        const { config } = readConfig()
        const reviewCfg = reviewConfig()
        return {
          mode: modeOf(ctx.session.current()),
          defaultMode: config.mode,
          networkAccess: config.networkAccess,
          networkAllowlist: formatPathList(config.networkAllowlist),
          extraWritableRoots: formatPathList(config.extraWritableRoots),
          readOnlySubpaths: formatPathList(config.readOnlySubpaths),
          backend: config.backend,
          grantCacheRoots: config.grantCacheRoots,
          image: config.image,
          onUnavailable: config.onUnavailable,
          // 预览三项：与围栏共用一张值表，所以 key 不能与上面任何一个重名
          enabled: reviewCfg.enabled,
          maxLines: reviewCfg.maxLines,
          contextLines: reviewCfg.contextLines,
        }
      },
      async save(key, value): Promise<string | void> {
        switch (key) {
          case 'mode': {
            const mode = String(value)
            if (!(SANDBOX_MODES as readonly string[]).includes(mode)) return t('save.badMode', { modes: SANDBOX_MODES.join(' / ') })
            const violations = managedSwitchViolations(mode as SandboxMode)
            if (violations.length > 0) return `受管安全要求不允许切到 ${mode}：${violations.join('；')}`
            writePermissions(ctx.session.current(), { sandbox: mode as SandboxMode })
            break
          }
          case 'defaultMode': {
            const mode = String(value)
            if (!(SANDBOX_MODES as readonly string[]).includes(mode)) return t('save.badMode', { modes: SANDBOX_MODES.join(' / ') })
            const violations = managedSwitchViolations(mode as SandboxMode)
            if (violations.length > 0) return `受管安全要求不允许把默认档设为 ${mode}：${violations.join('；')}`
            writePluginConfig(SANDBOX_CONFIG_KEY, { mode })
            break
          }
          case 'networkAccess': {
            const next = value === true
            if (next && managedNetworkRestricted()) {
              return '受管安全要求禁止开启网络访问（requireNetworkRestricted=true）'
            }
            writePluginConfig(SANDBOX_CONFIG_KEY, { networkAccess: next })
            break
          }
          case 'networkAllowlist': {
            const { domains, bad } = parseAllowlistText(typeof value === 'string' ? value : String(value))
            if (bad.length > 0) return t('save.badAllowlist', { bad: bad.join('；') })
            const managed = managedSecurity()
            if (managed.present) {
              if (managed.problems.length > 0) {
                return `受管安全配置无效，禁止修改出网白名单：${managed.problems.join('；')}`
              }
              const req = managed.requirements
              for (const domain of domains) {
                if (req.deniedDomains?.some((pattern) => domainPatternMatches(pattern, domain)) === true) {
                  return `受管安全策略禁止放行域名「${domain}」（命中 deniedDomains）`
                }
                if (req.allowedDomains !== undefined) {
                  const allowed = req.allowedDomains.some(
                    (pattern) =>
                      pattern.toLowerCase() === domain.toLowerCase() ||
                      (!domain.includes('*') && domainPatternMatches(pattern, domain)),
                  )
                  if (!allowed) return `受管安全策略不允许把域名「${domain}」加入白名单`
                }
              }
            }
            writePluginConfig(SANDBOX_CONFIG_KEY, { networkAllowlist: domains })
            break
          }
          case 'onUnavailable': {
            const mode = String(value)
            if (mode !== 'degrade' && mode !== 'fail-closed') return t('save.badOnUnavailable')
            writePluginConfig(SANDBOX_CONFIG_KEY, { onUnavailable: mode })
            break
          }
          case 'extraWritableRoots':
            writePluginConfig(SANDBOX_CONFIG_KEY, { extraWritableRoots: parsePathListText(typeof value === 'string' ? value : String(value)) })
            break
          case 'readOnlySubpaths':
            writePluginConfig(SANDBOX_CONFIG_KEY, { readOnlySubpaths: parsePathListText(typeof value === 'string' ? value : String(value)) })
            break
          case 'backend': {
            const backend = String(value)
            if (!(SANDBOX_BACKENDS as readonly string[]).includes(backend)) {
              return t('save.badBackend')
            }
            writePluginConfig(SANDBOX_CONFIG_KEY, { backend })
            break
          }
          case 'image': {
            const image = String(value).trim()
            if (image === '') return t('save.emptyImage', { image: DEFAULT_SANDBOX_IMAGE })
            if (/\s/.test(image)) return t('save.imageSpace')
            writePluginConfig(SANDBOX_CONFIG_KEY, { image })
            break
          }
          // 缓存目录开关要重算后端：附加根在 createWindowsTokenRunner 时一次性带进去
          case 'grantCacheRoots':
            writePluginConfig(SANDBOX_CONFIG_KEY, { grantCacheRoots: value === true })
            break
          // ── 改动预览三项：写完就收工，不重算后端 ────────────────────────────
          // 这三项不影响强制执行等级，走下面那次 refreshBackend() 会白白拆一次容器/受限令牌
          // 后端（还会往会话流里补一行「沙箱已就绪」），所以每条都提前 return。
          case 'enabled':
            writePluginConfig(SANDBOX_CONFIG_KEY, { enabled: value === true })
            ctx.emit('dsc/changed')
            return
          case 'maxLines': {
            const num = Number(value)
            if (!Number.isFinite(num)) return t('review.save.notNumber')
            // 越界的值写进去也没关系：用的时候会被夹回区间（parseReviewConfig）
            writePluginConfig(SANDBOX_CONFIG_KEY, { maxLines: Math.round(num) })
            ctx.emit('dsc/changed')
            return
          }
          case 'contextLines': {
            const num = Number(value)
            if (!Number.isFinite(num)) return t('review.save.notNumber')
            writePluginConfig(SANDBOX_CONFIG_KEY, { contextLines: Math.round(num) })
            ctx.emit('dsc/changed')
            return
          }
          default:
            return t('save.unknownKey', { key })
        }
        // 档位/后端/网络都可能改变强制等级，改完立刻重算一次
        await refreshBackend()
        ctx.emit('dsc/changed')
      },
      async action(name): Promise<string | void> {
        if (name === 'probe') return await refreshBackend()
        if (name === 'doctor') {
          await refreshNetworkTier()
          return t('action.doctor', { tier: networkTier, detail: networkTierDetail })
        }
        if (name === 'setup') {
          if (process.platform !== 'win32') return t('action.windowsOnly')
          const result = await runSetupElevated(DSC_HOME)
          await refreshNetworkTier()
          const verdict = result.ok ? t('action.setupDone') : t('action.setupFailed')
          return t('action.setup', { verdict, detail: result.detail, tier: networkTier, findings: networkTierDetail })
        }
        if (name === 'uninstall') {
          if (process.platform !== 'win32') return t('action.windowsOnly')
          const result = await runUninstallElevated(DSC_HOME)
          await refreshNetworkTier()
          const verdict = result.ok ? t('action.uninstallDone') : t('action.uninstallFailed')
          return t('action.uninstall', { verdict, detail: result.detail, tier: networkTier, findings: networkTierDetail })
        }
        return t('action.unknown', { name })
      },
    }
    const offSection = ctx.settings.registerSection(section)
    ctx.effect(() => offSection, 'sandbox: settings.registerSection')

    // ── /sandbox 命令 ─────────────────────────────────────────────────────────

    const offCommand = ctx.commands.register(
      { name: 'sandbox', args: '', description: '看沙箱档位、强制执行等级、可写根、网络开关与最近 3 次拒绝' },
      ({ ui }) => {
        ui.notice(report())
      },
    )
    ctx.effect(() => offCommand, 'sandbox: commands.register')

    // ── /file-review 命令（预览的诊断口，0.9.0 跟着并进来）────────────────────

    /** 不经模型就能确认这一位在不在链上、配置是什么。 */
    const describeReview = (): string => {
      const cfg = reviewConfig()
      const { emitted, truncated, recent } = review.stats()
      const lines: string[] = []
      lines.push(`改动前预览：${cfg.enabled ? '开着' : '关着'}｜守卫链 order 25（模式 10、安全钩子 20、改动前预览 25、审批 30）`)
      lines.push(`一条预览最多显示 ${String(cfg.maxLines)} 行｜每个 hunk 前后留 ${String(cfg.contextLines)} 行上下文`)
      lines.push(`这次挂载以来发过 ${String(emitted)} 条预览（其中 ${String(truncated)} 条被截断）`)
      lines.push('开关与配额在设置页「文件与命令围栏 → 改动预览」组里（落盘是 ~/.dsc/plugins.json 的 sandbox 条目）')
      lines.push(recent.length === 0 ? '最近还没有预览过。' : `最近预览：\n${recent.map((line) => `  ${line}`).join('\n')}`)
      return lines.join('\n')
    }
    const offReviewCommand = ctx.commands.register(
      // 不叫 /review：那是内置的「审查工作区未提交改动」命令，同名注册会把它顶掉
      // （registry 是 Map.set 覆盖语义，预览默认开着，曾把 /review 劫走）。
      { name: 'file-review', args: '', description: '看改动前预览的状态与最近几次预览' },
      ({ ui }) => ui.notice(describeReview()),
    )
    ctx.effect(() => offReviewCommand, 'sandbox: commands.register（改动前预览）')

    // ── 对外服务 ─────────────────────────────────────────────────────────────

    const service: SandboxService = {
      get mode(): SandboxMode {
        return modeOf(ctx.session.current())
      },
      modeForSession(sessionId: string): SandboxMode {
        const session = sessionOf(sessionId)
        return session === null ? 'read-only' : modeOf(session)
      },
      networkAccessForSession(sessionId: string): boolean {
        const session = sessionOf(sessionId)
        if (session === null) return false
        return snapshot(undefined, session.filePath, modeOf(session), session.meta.id).config.networkAccess
      },
      get enforcement(): SandboxEnforcement {
        return effectiveEnforcement(modeOf(ctx.session.current()))
      },
      get writableRoots(): readonly string[] {
        return snapshot().policy.roots
      },
      get networkAccess(): boolean {
        return snapshot().config.networkAccess
      },
      get tmpDir(): string {
        return snapshot().policy.tmpDir
      },
      canWrite(path: string, cwd?: string, sessionPath?: string): SandboxCheck {
        // cwd 省略时退回会话工作目录（接口约定见 src/services/types.ts 的 SandboxService）。
        const session = sessionOrCurrent(undefined, sessionPath)
        const { policy } = snapshot(cwd, sessionPath, modeOf(session), session.meta.id)
        const check = checkWrite(policy, path)
        const out: SandboxCheck = { allowed: check.allowed, reason: check.reason }
        if (check.root !== undefined) out.root = check.root
        return out
      },
      /**
       * 审批用：这次调用越界了没有、越界之后能不能问用户。
       * 守卫里同一条判定已经做过一遍（order 8），这里再做一遍是刻意的——审批是
       * 自动放行的最后一道，它不能假设「沙箱一定已经判过」。
       */
      check(target: string | undefined, command: string | undefined, cwd?: string, sessionPath?: string): SandboxVerdict {
        const session = sessionOrCurrent(undefined, sessionPath)
        const mode = modeOf(session)
        const { config, policy } = snapshot(cwd, sessionPath, mode, session.meta.id)
        if (mode === 'danger-full-access') return { allowed: true, requestable: false }
        const verdict =
          target !== undefined && target.trim() !== ''
            ? writeVerdict(policy, target)
            : command !== undefined && command.trim() !== ''
              ? execVerdict(config, policy, command)
              : PASS
        if (verdict.allowed) return { allowed: true, requestable: false }
        const rule = verdict.rule.replace(/^write-target:/, '')
        return {
          allowed: false,
          requestable: askableRule(verdict.rule),
          reason: verdict.why,
          rule,
        }
      },
      describe(): string {
        const { policy } = snapshot()
        const mode = modeOf(ctx.session.current())
        return `沙箱 ${mode}（强制执行 ${effectiveEnforcement(mode)}）：${describePolicy(policy)}`
      },
      /**
       * 记一条**本会话**的放宽：把几个绝对路径并进这个会话的可写根。
       * 只有审批卡上「本会话允许」那一按会调它（调用方是 approval 插件）。
       */
      grantSession(sessionPath: string, roots: readonly string[]): void {
        if (sessionPath === '' || roots.length === 0) return
        const current = sessionRoots.get(sessionPath) ?? []
        const merged = [...current]
        for (const root of roots) if (root !== '' && !merged.includes(root)) merged.push(root)
        sessionRoots.set(sessionPath, merged)
      },
      /** 读一个会话已经放宽出来的可写根（诊断与 `/sandbox` 用）。 */
      sessionGrants(sessionPath: string): readonly string[] {
        return sessionRoots.get(sessionPath) ?? []
      },
      /**
       * 切**当前会话**的档位（打包权限预设与设置页走同一条写口）。
       * 只写会话状态，不动 plugins.json——那一份是「新会话默认」，换它要走 setDefaultMode。
       * @param next - 三档之一；写错当场抛错（预设表是常量，正常到不了这里）。
       */
      setMode(next: SandboxMode): void {
        if (!(SANDBOX_MODES as readonly string[]).includes(next)) {
          throw new Error(`沙箱档位必须是 ${SANDBOX_MODES.join(' / ')} 之一，收到「${next}」`)
        }
        const violations = managedSwitchViolations(next)
        if (violations.length > 0) {
          throw new Error(`受管安全要求不允许切到 ${next}：${violations.join('；')}`)
        }
        writePermissions(ctx.session.current(), { sandbox: next })
        ctx.emit('dsc/changed')
      },

      /**
       * 设「新会话默认档位」：写 plugins.json 并重算进程级后端。
       * 只影响之后新建的会话；已有会话的档位不受影响。
       */
      setDefaultMode(next: SandboxMode): void {
        if (!(SANDBOX_MODES as readonly string[]).includes(next)) {
          throw new Error(`沙箱档位必须是 ${SANDBOX_MODES.join(' / ')} 之一，收到「${next}」`)
        }
        const violations = managedSwitchViolations(next)
        if (violations.length > 0) {
          throw new Error(`受管安全要求不允许把默认档设为 ${next}：${violations.join('；')}`)
        }
        writePluginConfig(SANDBOX_CONFIG_KEY, { mode: next })
        ctx.emit('dsc/changed')
        void refreshBackend().catch(() => {
          // 重算失败维持现状：下一次工具调用会在 plan() 里自己降级并如实上报
        })
      },
    }
    const offService = ctx.provide('sandbox', service)

    // ── P6：受管网络代理（MITM/CA/审批/凭据代理/请求钩子）服务 ──────────────────
    /** 惰性启动的受管网络代理；首次 `ensure()` 才落盘 CA 并监听回环端口。 */
    let managedNetworkProxy: { proxy: MitmProxy; trustEnv: Record<string, string> } | null = null
    let networkProxyStarting: Promise<{ proxy: MitmProxy; trustEnv: Record<string, string> }> | null = null
    /** 本会话内已批准的网络主机（allow-session / allow-always）：key → 过期时间。 */
    const networkSessionApprovals = new Map<string, number>()
    /** 调用归因 callId → 发起会话 id（由 proxyUrlForCall 绑定）；没有归因时用 defaultSessionId。 */
    const networkCallSessions = new Map<string, string>()
    let networkDefaultSessionId: string | null = null
    /** P6：可通过 networkProxy.configure 注入的代理策略钩子（broker/httpRules/onRequest 等）。 */
    const networkProxyOverrides: {
      broker?: CredentialBrokerConfig | (() => CredentialBrokerConfig)
      httpRules?: () => readonly HttpNetworkRuleDef[]
      onRequest?: (facts: NetworkRequestFacts) => { action: 'allow' | 'deny' | 'ask'; reason?: string; headers?: Record<string, string | null | undefined>; removeHeaders?: string[] } | Promise<{ action: 'allow' | 'deny' | 'ask'; reason?: string; headers?: Record<string, string | null | undefined>; removeHeaders?: string[] }>
      callIdOf?: (token: string) => string | undefined
      onDecision?: (facts: NetworkRequestFacts, decision: 'allow' | 'deny', source: 'policy' | 'approval' | 'hook', reason: string) => void
    } = {}

    const ensureNetworkProxy = async (): Promise<{ proxy: MitmProxy; trustEnv: Record<string, string> }> => {
      if (managedNetworkProxy !== null) return managedNetworkProxy
      if (networkProxyStarting !== null) return networkProxyStarting
      networkProxyStarting = (async () => {
        const ca = loadOrCreateMitmCertificateAuthority({ dir: join(DSC_HOME, 'sandbox', 'ca') })
        const proxy = await createMitmProxy({
          ca,
          online: () => effectiveNetworkAccess(readConfig().config.networkAccess),
          allowlist: () => readConfig().config.networkAllowlist,
          managed: () => {
            const state = managedSecurity()
            return state.present && state.problems.length === 0 ? state.requirements : undefined
          },
          managedProblems: () => {
            const state = managedSecurity()
            return state.present ? state.problems : []
          },
          // 每次请求现读 `.rules`（规则文件改完即时生效；loadRulesDirectory 内部按 mtime/size 缓存）
          networkRules: () => loadRulesDirectory(rulesDirectory(DSC_HOME)).networkRules,
          rulesProblems: () => loadRulesDirectory(rulesDirectory(DSC_HOME)).problems,
          ...(networkProxyOverrides.broker === undefined
            ? {}
            : {
                broker: (): CredentialBrokerConfig => {
                  const current = networkProxyOverrides.broker
                  if (current === undefined) return { entries: [] }
                  return typeof current === 'function' ? current() : current
                },
              }),
          httpRules: () => networkProxyOverrides.httpRules?.() ?? [],
          ...(networkProxyOverrides.onRequest === undefined ? {} : { onRequest: networkProxyOverrides.onRequest }),
          ...(networkProxyOverrides.callIdOf === undefined ? {} : { callIdOf: networkProxyOverrides.callIdOf }),
          ...(networkProxyOverrides.onDecision === undefined
            ? {}
            : {
                onDecision: (
                  facts: NetworkRequestFacts,
                  decision: 'allow' | 'deny',
                  source: 'policy' | 'approval' | 'hook',
                  reason: string,
                ) => networkProxyOverrides.onDecision?.(facts, decision, source, reason),
              }),
          ask: async (facts, reason) => {
            // 归因必须指向真实发起会话；没有归因映射时不能回落到「当前查看会话」。
            const ownerSessionId =
              (facts.callId === undefined ? undefined : networkCallSessions.get(facts.callId)) ??
              networkDefaultSessionId ??
              undefined
            const session = ownerSessionId === undefined ? null : sessionOf(ownerSessionId)
            if (session === null) return 'deny'
            const sessionKey = `${session.meta.id}|${facts.host}|${facts.protocol}`
            const until = networkSessionApprovals.get(sessionKey)
            if (until !== undefined && until > Date.now()) return 'allow'
            const approval = ctx.get('approval') as
              | {
                  decide?: (
                    request: {
                      toolName: string
                      argsSummary: string
                      args?: Record<string, unknown>
                      cwd?: string
                      sessionId?: string
                      sessionPath?: string
                    },
                    signal: AbortSignal,
                    options?: { forceAskReason?: string },
                  ) => Promise<string>
                }
              | undefined
            if (approval?.decide === undefined) return 'deny'
            try {
              const decision = await approval.decide(
                {
                  toolName: 'network_access',
                  argsSummary: `网络访问 ${facts.method} ${facts.host}:${String(facts.port)}${facts.path === '' ? '' : ` ${facts.path}`}`,
                  args: {
                    host: facts.host,
                    port: facts.port,
                    protocol: facts.protocol,
                    method: facts.method,
                    requestPath: facts.path,
                    ...(facts.callId === undefined ? {} : { callId: facts.callId }),
                  },
                  cwd: session.meta.cwd,
                  sessionId: session.meta.id,
                  sessionPath: session.filePath,
                },
                AbortSignal.timeout(300_000),
                { forceAskReason: `网络访问需要批准：${reason}` },
              )
              if (decision === 'reject') return 'deny'
              if (decision === 'allow-session' || decision === 'allow-always') {
                networkSessionApprovals.set(sessionKey, Date.now() + 30 * 60_000)
              }
              if (decision === 'allow-always') {
                try {
                  appendNetworkRule({
                    dir: rulesDirectory(DSC_HOME),
                    rule: {
                      host: facts.host,
                      protocol: facts.protocol === 'https' ? 'https' : 'http',
                      decision: 'allow',
                      justification: '用户在审批卡永久允许网络访问',
                    },
                  })
                } catch {
                  // 规则写失败不影响这一次放行
                }
              }
              return 'allow'
            } catch {
              return 'deny'
            }
          },
        })
        const handle = { proxy, trustEnv: ca.trustEnv }
        managedNetworkProxy = handle
        networkProxyStarting = null
        return handle
      })().catch((error: unknown) => {
        networkProxyStarting = null
        throw error
      })
      return networkProxyStarting
    }

    const networkProxyService = {
      async ensure(options?: { sessionId?: string; cwd?: string }): Promise<{
        url: string
        caCertPem: string
        trustEnv: Record<string, string>
        env: Record<string, string>
      }> {
        if (options?.sessionId !== undefined && options.sessionId !== '') {
          networkDefaultSessionId = options.sessionId
        }
        const handle = await ensureNetworkProxy()
        return {
          url: handle.proxy.url,
          caCertPem: handle.proxy.caCertPem,
          trustEnv: handle.trustEnv,
          env: { ...mitmProxyEnv(handle.proxy.url), ...handle.trustEnv },
        }
      },
      url: (): string | null => managedNetworkProxy?.proxy.url ?? null,
      log: () => managedNetworkProxy?.proxy.log() ?? [],
      proxyUrlForCall: (baseUrl: string, callId: string, sessionId?: string): string => {
        if (sessionId !== undefined && sessionId !== '') networkCallSessions.set(callId, sessionId)
        return proxyUrlWithCallId(baseUrl, callId)
      },
      bindCallSession: (callId: string, sessionId: string): void => {
        if (callId !== '' && sessionId !== '') networkCallSessions.set(callId, sessionId)
      },
      /** 注入 broker / httpRules / onRequest / callIdOf / onDecision（需在 ensure 之前调用；已启动会重建）。 */
      configure: (patch: Partial<typeof networkProxyOverrides>): void => {
        Object.assign(networkProxyOverrides, patch)
        if (managedNetworkProxy !== null) {
          managedNetworkProxy.proxy.close()
          managedNetworkProxy = null
        }
      },
      close: (): void => {
        managedNetworkProxy?.proxy.close()
        managedNetworkProxy = null
      },
    }
    const offNetworkProxy = ctx.provide('networkProxy', networkProxyService)
    ctx.effect(() => () => {
      networkProxyService.close()
      if (typeof offNetworkProxy === 'function') offNetworkProxy()
    }, 'sandbox: networkProxy dispose')

    // 换会话 = 换工作目录：受限令牌后端的可写根必须跟着重建（授权按路径缓存，重复授权幂等）。
    const offSession = ctx.on('dsc/session-open', () => {
      void refreshBackend().catch(() => {
        // 重建失败维持现状：下一次 plan() 会在授权失败时自己降级并如实上报
      })
      // 换会话清一次预览统计：上一个会话的预览数跟新会话没关系
      review.reset()
      ctx.emit('dsc/changed')
    })

    // ── 残留授权清扫（每次挂载一次）──────────────────────────────────────────

    /**
     * 进程被强杀（任务管理器结束、断电）时后端 `dispose()` 不会跑，`<DSC_HOME>/sandbox/tmp/<哈希>`
     * 上的能力 ACE 就永久留下了。这里扫一遍，只清超过 24 小时的目录。
     *
     * 三条纪律：活会话的目录绝不动（按 mtime 判年龄）；失败不打扰用户；任何情况下都不让挂载失败
     * ——清扫是收尾动作，不是启动前置条件。
     *
     * 放到下一拍（`setImmediate`）再做：它要真的 revoke ACE 再删目录，遇上大目录是几百毫秒
     * 的同步 IO，压在挂载路径上等于白等一段启动时间；而它本来就不影响任何判定。
     */
    setImmediate(() => {
      if (disposed) return
      try {
        const outcome = sweepSandboxTemps({ root: join(sandboxDir(DSC_HOME), 'tmp') })
        if (outcome.swept.length > 0) {
          const hours = Math.round(DEFAULT_SWEEP_AGE_MS / 3_600_000)
          ctx.transcript.system(
            `沙箱：清掉了 ${String(outcome.swept.length)} 个超过 ${String(hours)} 小时的会话临时目录`,
          )
        }
      } catch {
        // 清扫失败一句都不说：它不影响这次会话的任何判定
      }
    })

    // 挂载后立刻探一次后端，并把现状写进会话流：降级（partial）必须看得见。
    // 启动提示只展示一次（0.6.64）：档位/强制等级/网络没变就不重复说。
    void refreshBackend()
      .then(() => {
        if (disposed) return
        const line = mountLine()
        if (bootNoticeOnce('sandbox.ready', line)) ctx.transcript.system(line)
      })
      .catch((error: unknown) => {
        if (!disposed) ctx.transcript.system(`沙箱后端探测失败（照常执行 + 审批卡兜底）：${errText(error)}`)
      })
    // 网络第二级体检（异步，结论进设置页与 /sandbox；不写会话流，避免挂载信息过载）
    void refreshNetworkTier()

    return () => {
      disposed = true
      generation += 1
      networkProxyService.close()
      offRunner?.()
      offRunner = null
      offWinDispose?.()
      offWinDispose = null
      offSession()
      offService()
      offReviewCommand()
      offCommand()
      offSection()
      offPrompt?.()
      offReviewGuard()
      offGuard()
    }
  },
}
