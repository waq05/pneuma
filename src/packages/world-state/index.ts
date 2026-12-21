/**
 * world-state 插件：把低/中频变化的模型可见状态做成「首轮全量、之后只发变化」的分段。
 *
 * ## 为什么
 *
 * 指令文件、技能目录、模型、环境事实以前拼在系统提示词里或每轮附在请求末尾：
 * 任何一项一变，服务端前缀缓存就从变化点起整段失效。挪成会话状态记录之后，
 * 系统提示只留稳定段，变化作为 `context` 记录追加在历史末尾（只影响尾部），
 * 首轮全量、之后只补变化。
 *
 * ## 基线从哪来
 *
 * 不另存 `'world-state'` 状态条目：基线从当前可见的 context 消息派生
 * （`collectWorldStateEntries`）。compact / rewind / 恢复截掉了哪些消息，
 * 基线就跟着少哪些段——下次自动补发全量，不存在「状态说已发、历史却没有」的漂移。
 *
 * ## 段清单与 opt-out
 *
 * 内置四段 instructions / skills / model / environment；插件可再注册（当前仓库共 9 段：
 * mode / sandbox / permissions / goal / persona）。`registerFilter` 的过滤结果是从允许清单
 * 里减去段：已被 filter 剔掉、但基线里还有非空快照的段，会调该段 `renderChange(null, prev)`
 * 发一条撤销并清空快照（下次重新允许自动全量）。`disableFor(sessionId)` 让 superagent 这类
 * 自带完整提示词契约的会话整条跳过（不写 context，`prompt`/`memory`/`env-facts` 也按
 * `isActive` 回落旧通道）。
 *
 * @module @pneuma/world-state
 */
import type { Plugin } from '@deepseek-ai/cordis'
import {
  collectWorldStateEntries,
  truncateWorldStateText,
  worldStateHash,
  type WorldStateContextItem,
  type WorldStateScope,
  type WorldStateSection,
} from '@pneuma/runtime/core/world-state.js'
import { resolvePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import {
  DEFAULT_INSTRUCTION_BUDGET,
  gitBranchOf,
  instructionsText,
  platformLine,
} from '@pneuma/session-core/prompt.js'
import { errText } from '@pneuma/runtime/adapter/transcript.js'
import type { Session } from '@pneuma/runtime/core/session.js'
import type { WorldStateService } from '@pneuma/runtime/services/types.js'

/** 指令文件预算的配置键（与 prompt 插件同一个键 `~/.dsc/plugins.json` 的 `prompt` 项）。 */
const PROMPT_CONFIG_KEY = 'prompt'
/** 默认指令文件预算（字符；与 prompt 插件 DEFAULT_INSTRUCTION_BUDGET 同值）。 */
const DEFAULT_BUDGET = DEFAULT_INSTRUCTION_BUDGET

/** 读指令文件预算：夹在 4k 到 200k 之间（与 prompt 插件同一口径）。 */
function readInstructionBudget(): number {
  try {
    const raw = resolvePluginConfig(PROMPT_CONFIG_KEY, undefined)
    const num = Number(raw.instructionBudget)
    if (!Number.isFinite(num)) return DEFAULT_BUDGET
    return Math.min(Math.max(Math.round(num), 4_000), 200_000)
  } catch {
    return DEFAULT_BUDGET
  }
}

/** 读当前可用技能目录正文（skills 服务可能被停用）。 */
function skillsCatalog(ctx: { get?: (name: string) => unknown }): string {
  try {
    const service = (typeof ctx.get === 'function' ? ctx.get('skills') : undefined) as
      | { catalogText?: () => string }
      | undefined
    return service?.catalogText?.().trim() ?? ''
  } catch {
    return ''
  }
}

/** 内置段落：指令文件（AGENTS.md / CLAUDE.md / 全局指令）。 */
function instructionsSection(cwd: string): WorldStateSection<Session, { digest: string }> {
  return {
    id: 'instructions',
    order: 100,
    version: 1,
    read(scope) {
      const budget = readInstructionBudget()
      // 复用 session-core/prompt 的汇总：有文件才返回摘要，文件全空返回 null（撤销）。
      const text = instructionsText(scope.cwd ?? cwd, budget)
      return text.trim() === '' ? null : { digest: worldStateHash(text) }
    },
    renderFull(scope) {
      const text = instructionsText(scope.cwd ?? cwd, readInstructionBudget())
      return text.trim() === '' ? null : `## 项目与用户指令\n${text}`
    },
    renderChange(next, _prev, scope) {
      if (next === null) {
        return '## 项目与用户指令（撤销）\n之前的项目/用户指令不再适用。'
      }
      const text = instructionsText(scope.cwd ?? cwd, readInstructionBudget())
      if (text.trim() === '') return null
      return `## 项目与用户指令（替换）\n以下指令替换之前提供的全部项目/用户指令（旧的不再适用）。\n\n${text}`
    },
  }
}

/** 内置段落：技能目录（<available_skills>）。 */
function skillsSection(ctx: { get?: (name: string) => unknown }): WorldStateSection<Session, { fingerprint: string }> {
  return {
    id: 'skills',
    order: 110,
    version: 1,
    read() {
      const text = skillsCatalog(ctx)
      return text === '' ? null : { fingerprint: worldStateHash(text) }
    },
    renderFull() {
      const text = skillsCatalog(ctx)
      return text === '' ? null : `## 当前可用技能\n${text}`
    },
    renderChange(next) {
      if (next === null) {
        return '## 当前可用技能（撤销）\n之前提供的技能目录不再适用。'
      }
      const text = skillsCatalog(ctx)
      if (text === '') return null
      return `## 当前可用技能（替换）\n以下技能目录替换之前的技能目录（旧目录不再适用）。\n\n${text}`
    },
  }
}

/** 内置段落：模型身份（来自本 agent 实际 route；子代理是工牌模型）。 */
function modelSection(): WorldStateSection<Session, { provider: string; model: string }> {
  return {
    id: 'model',
    order: 120,
    version: 1,
    read(scope) {
      const route = scope.route
      if (route === undefined) return null
      return { provider: route.provider, model: route.model }
    },
    renderFull(scope) {
      const route = scope.route
      if (route === undefined) return null
      return `## 模型\n当前模型：${route.model}（provider ${route.provider}）`
    },
    renderChange(next, _prev, scope) {
      if (next === null) return '## 模型（撤销）\n之前提供的模型信息不再适用。'
      const route = scope.route ?? next
      return `## 模型（替换）\n当前模型已切换为：${route.model}（provider ${route.provider}）；替换之前的模型信息。`
    },
  }
}

/** 内置段落：环境事实（平台 / 实际 shell / cwd / git 分支；不含日期与脏文件）。 */
function environmentSection(): WorldStateSection<Session, { platform: string; cwd: string; branch: string | null }> {
  const facts = (scope: WorldStateScope<Session>): { platform: string; cwd: string; branch: string | null } => ({
    platform: platformLine(),
    cwd: scope.cwd,
    branch: gitBranchOf(scope.cwd),
  })
  const block = (value: { platform: string; cwd: string; branch: string | null }): string =>
    [
      '## 环境事实',
      `- 平台：${value.platform}`,
      `- 工作目录：${value.cwd}`,
      ...(value.branch === null ? [] : [`- git 分支：${value.branch}`]),
    ].join('\n')
  return {
    id: 'environment',
    order: 130,
    version: 1,
    read(scope) {
      return facts(scope)
    },
    renderFull(scope) {
      return block(facts(scope))
    },
    renderChange(next) {
      if (next === null) return '## 环境事实（撤销）\n之前提供的环境事实不再适用。'
      return `## 环境事实（替换）\n以下为当前环境事实，替换之前的说明：\n${block(next).split('\n').slice(1).join('\n')}`
    },
  }
}

export const worldStatePlugin: Plugin.Object = {
  name: 'world-state',
  provide: 'worldState',
  inject: ['session'],
  apply(ctx) {
    const sections = new Map<string, WorldStateSection>()
    const filters = new Map<
      string,
      (ids: readonly string[], scope?: { sessionId: string; cwd: string }) => readonly string[]
    >()
    /** 同一会话同一个段报错只提示一次（避免每轮刷 notice）；表满整表清，与 envSent 同口径。 */
    const notified = new Set<string>()
    /** 显式 opt-out 的会话（superagent 等）：不写 world-state 上下文，也不让 prompt 等走新通道。 */
    const disabled = new Map<string, true>()

    const notify = (session: Session, sectionId: string, error: unknown): void => {
      const key = `${session.meta.id}:${sectionId}`
      if (notified.has(key)) return
      if (notified.size > 256) notified.clear()
      notified.add(key)
      try {
        ctx.emit('dsc/notice', `状态段 ${sectionId} 这轮没生成出来，已跳过：${errText(error)}`, undefined, session.filePath)
      } catch {
        // 宿主没有 notice 通道（最小装配）时不拖累请求
      }
    }

    // 内置四段：低/中频变化、值得留在上下文里的状态（插件另注册 mode/sandbox/permissions/goal/persona）。
    for (const section of [
      instructionsSection(''),
      skillsSection(ctx),
      modelSection(),
      environmentSection(),
    ]) {
      sections.set(section.id, section)
    }

    const service: WorldStateService = {
      register(section) {
        sections.set(section.id, section)
        return () => {
          if (sections.get(section.id) === section) sections.delete(section.id)
        }
      },
      registerFilter(id, fn) {
        filters.set(id, fn)
        return () => {
          if (filters.get(id) === fn) filters.delete(id)
        }
      },
      isActive(sessionId) {
        return !disabled.has(sessionId)
      },
      disableFor(sessionId) {
        disabled.set(sessionId, true)
        // 会话数多了按最早登记的淘汰，避免长进程表无界增长（同进程不会再回来用旧会话的场景）。
        if (disabled.size > 1024) {
          const oldest = disabled.keys().next().value
          if (oldest !== undefined) disabled.delete(oldest)
        }
        return () => {
          disabled.delete(sessionId)
        }
      },
      sync(session, options) {
        if (session.messages.length === 0) return
        if (!service.isActive(session.meta.id)) return
        const scope: WorldStateScope<Session> = {
          session,
          sessionId: session.meta.id,
          cwd: session.meta.cwd,
          now: Date.now(),
          ...(options?.route === undefined ? {} : { route: options.route }),
          ...(options?.stateSession === undefined ? {} : { stateSession: options.stateSession }),
        }
        const delivered = collectWorldStateEntries(session.messages)
        const ordered = [...sections.values()].sort((a, b) =>
          a.order === b.order ? a.id.localeCompare(b.id) : a.order - b.order,
        )
        let ids: readonly string[] = ordered.map((section) => section.id)
        for (const fn of filters.values()) {
          try {
            ids = fn(ids, {
              sessionId: scope.stateSession?.meta.id ?? scope.sessionId,
              cwd: scope.cwd,
            })
          } catch {
            // 过滤崩了当没过滤（多一段状态比整轮失败好）
          }
        }
        const allowed = new Set(ids)
        const items: WorldStateContextItem[] = []
        /** 撤销旧快照：优先用该段自己的撤销文案；版本不兼容/抛错/没给文案时退回通用撤销。 */
        const revokeTextOf = (section: WorldStateSection, prevSnapshot: unknown): string => {
          try {
            const text = section.renderChange(null, prevSnapshot, scope)
            if (text !== null && text.trim() !== '') return text
          } catch (error) {
            notify(session, section.id, error)
          }
          return `## ${section.id}（撤销）\n之前的 ${section.id} 状态不再适用。`
        }
        for (const section of ordered) {
          const version = section.version ?? 1
          if (!allowed.has(section.id)) {
            // filter 不再允许这一段：基线里还有非空快照就发一条撤销并清空快照，
            // 下次重新允许时走 renderFull 自动全量。否则模型会以为旧条款仍然生效。
            const prevEntry = delivered[section.id]
            if (
              prevEntry !== undefined &&
              prevEntry.snapshot !== null &&
              prevEntry.snapshot !== undefined
            ) {
              let bounded = revokeTextOf(section, prevEntry.snapshot).trim()
              if (section.budget !== undefined && bounded.length > section.budget) {
                bounded = truncateWorldStateText(bounded, section.budget, section.id)
              }
              items.push({ id: section.id, text: bounded, version, hash: '', snapshot: null })
            }
            continue
          }
          try {
            const next = section.read(scope)
            const prevEntry = delivered[section.id]
            const prevSnapshot =
              prevEntry !== undefined &&
              prevEntry.snapshot !== null &&
              prevEntry.snapshot !== undefined
                ? prevEntry.snapshot
                : undefined
            const sameVersion = prevEntry !== undefined && prevEntry.version === version
            let text: string | null = null
            let emit = false
            let full = false
            if (next === null) {
              // 状态消失（含版本升级后 read 返回 null）：只要基线里还有旧快照就必须撤销，
              // 不能因版本对不上把 old 状态永久留在历史里。
              if (prevSnapshot !== undefined) {
                text = revokeTextOf(section, prevSnapshot)
                emit = true
              }
            } else if (!sameVersion || prevSnapshot === undefined) {
              // 首次 / 版本变化 / 之前撤销过：整段全量重发。
              text = section.renderFull(scope)
              emit = text !== null
              full = true
            } else {
              const nextHash = worldStateHash(next)
              const prevHash = prevEntry?.hash ?? ''
              if (nextHash !== prevHash) {
                text = section.renderChange(next, prevSnapshot, scope)
                emit = text !== null
              }
            }
            if (!emit || text === null || text.trim() === '') continue
            let bounded = text.trim()
            if (section.budget !== undefined && bounded.length > section.budget) {
              bounded = truncateWorldStateText(bounded, section.budget, section.id)
            }
            items.push({
              id: section.id,
              text: bounded,
              ...(full ? { full: true } : {}),
              version,
              hash: next === null ? '' : worldStateHash(next),
              snapshot: next,
            })
          } catch (error) {
            notify(session, section.id, error)
          }
        }
        // 已注销插件留下的段：当前注册表里没有它、但基线里还有非空快照——没有
        // renderChange 可用，发一条通用撤销并清空快照，别让旧条款永久留在历史里。
        for (const [id, entry] of Object.entries(delivered)) {
          if (sections.has(id)) continue
          if (entry.snapshot === null || entry.snapshot === undefined) continue
          items.push({
            id,
            text: `## ${id}（撤销）\n之前的 ${id} 状态不再适用。`,
            version: entry.version,
            hash: '',
            snapshot: null,
          })
        }
        if (items.length > 0) session.appendContext(items)
      },
    }
    ctx.provide('worldState', service)
  },
}
