/**
 * tool-search 插件（官方可开关插件）：工具渐进披露。
 *
 * 为什么要它：agent 循环每轮请求都把 `ctx.tools.list()` 全量喂给模型，MCP 一接进来就是几十个
 * 工具的参数表，其中这一轮用得上的常常只有一两条，其余 schema 白付 token。这个插件把可以
 * 撤下的工具从台面上撤下来，换成三个常驻的桥接工具：
 *   `tool_search`   按中文或英文关键词 BM25 检索撤下的目录，返回真名、一句话说明与分数；
 *   `tool_describe` 取某条工具的完整 JSON Schema；
 *   `tool_call`     按真名调用它（撤下的工具只能这样调）。
 *
 * 两条安全约束：
 *   1. 只有 write / exec 风险的工具允许被撤下。read 工具撤下之后模型每次读都得先 `tool_search`
 *      再 `tool_call`，多两次往返；省下的那点 schema 不值这个来回。判定在 core/tool-search.ts
 *      的 shouldDeferTool 里，配置写了 `*` 也拦得住。
 *   2. `tool_call` 报出目标身份（`gateAs`），循环按被调工具的真名与真实风险过一遍守卫链：
 *      模式闸门、安全钩子、沙箱与审批卡看到的都是真名与真实写目标，一次动作只弹一张卡
 *      （2026-10-30 修：以前桥自己再判一遍，同一件事要点两张卡）。
 *
 * 撤下的机制见 withhold()；MCP 工具的 schema 由 MCP 客户端自己撤（`mcp.deferSchemas()`），
 * 因为工具目录的持有者才知道哪些工具正挂在 ctx.tools 上。
 *
 * @module dsc/plugins/tool-search
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Plugin } from '@deepseek-ai/cordis'
import { resolvePluginConfig, writePluginConfig } from '@pneuma/runtime/core/plugin-registry.js'
import type { ToolContext, ToolEntry, ToolOutput, ToolRisk } from '@pneuma/runtime/core/tools.js'
import {
  ToolSearchIndex,
  TOOL_SEARCH_CONFIG_KEY,
  TOOL_SEARCH_LIMITS,
  TOOL_SEARCH_PROFILES,
  TOOL_SEARCH_PROFILE_NAMES,
  parseNameListText,
  resolveToolSearchConfig,
  shouldDeferTool,
  summarizeToolDescription,
  toolSchemaDiagnostics,
  type ToolSearchConfig,
  type ToolSearchProfile,
} from './tool-search.js'
import type { SettingsField, SettingsValues } from '@pneuma/runtime/contract.js'
import type { McpService, SettingsSectionSpec } from '@pneuma/runtime/services/types.js'
import { dscPath } from '@pneuma/runtime/core/path-policy.js'
import { hostT } from '@pneuma/runtime/core/i18n.js'

/**
 * 设置面文案的取词器：语言来自 `config.yaml` 的 `language:`，字典是本包的
 * `locale/ui.zh.json` / `ui.en.json`（与界面半用同一份文件、同一条判定）。
 */
const t = hostT(import.meta.dirname)

/** 三个桥接工具的固定名字（它们自己不许被撤下，也不许再经 tool_call 包一层）。 */
const BRIDGE_TOOL_NAMES = new Set(['tool_search', 'tool_describe', 'tool_call'])

/** 配置与设置提示里要写清的来源文件（手改它同样生效）。 */
const PLUGINS_FILE = dscPath('plugins.json')

/** 目录里的一项：MCP 工具与从注册表撤下的工具在检索与调用上长一个样。 */
interface CatalogItem {
  /** 工具真名（MCP 工具就是 `mcp__<server>__<tool>`）。 */
  name: string
  /** 一句话说明（检索结果里展示）。 */
  summary: string
  /** 进索引的说明正文（MCP 工具带上 server 名，方便按 server 搜）。 */
  description: string
  parameters: Record<string, unknown>
  risk: ToolRisk
  /** `tool_describe` 里告诉模型这条工具现在在哪儿、怎么调。 */
  where: string
  /** 执行它：MCP 走 `mcp.call`，注册表工具直接 run 那条 ToolEntry。 */
  invoke: (args: Record<string, unknown>, runCtx: ToolContext) => Promise<string | ToolOutput>
  /** 被调工具自己的守卫身份改写（如 ops_copy/ops_move 把目标 to 折成 path）；桥接时要一起应用。 */
  gateAs?: (args: Record<string, unknown>, cwd: string) => { name: string; risk: ToolRisk; args: Record<string, unknown> } | undefined
}

export const toolSearchPlugin: Plugin.Object = {
  name: 'tool-search',
  inject: ['tools', 'settings'],
  apply(ctx, passed) {
    // 先把配置校验一遍：写错了插件就挂不上（错在哪、去哪儿改由 readConfig 的消息说清），
    // 别带着一份坏配置跑起来、等模型调工具时才炸。
    readConfig()

    /** 本插件从注册表撤下的工具：撤下后只活在这里，`tool_call` 直接 run 它。 */
    const held = new Map<string, ToolEntry>()
    /** 注册过的东西都留退订函数，插件卸载时原样撤掉。 */
    const disposers: (() => void)[] = []
    /** 当前是不是本插件把 MCP 的动手类 schema 撤下了：卸载与关开关要按它收回。 */
    let mcpDeferred = false

    /** 取 MCP 客户端。它是可选服务（插件没开时不存在），所以必须走 ctx.get，不能写 ctx.mcp。 */
    const mcpService = (): McpService | undefined => ctx.get('mcp')

    function readConfig(): ToolSearchConfig {
      return resolveToolSearchConfig(resolvePluginConfig(TOOL_SEARCH_CONFIG_KEY, passed))
    }

    /**
     * 把一条注册表工具从每轮请求里撤下。
     *
     * ToolService 只有 register / list，没有「按名字删」这个方法；注册表按 name 存，
     * 退订函数判等的是「这个名字底下还是不是我这一条」，所以把同一条 ToolEntry 再注册一次
     * 随即退订，效果就是按名字把它拿下来。撤下的条目留在 held 里，`tool_call` 直接 run 它。
     * 将来 ToolService 长出真正的 unregister，改这一处即可。
     */
    function withhold(entry: ToolEntry): void {
      ctx.tools.register(entry)()
      held.set(entry.name, entry)
    }

    /** 把撤下的注册表工具全部放回注册表（配置换挡与插件卸载都要先还原再重算）。 */
    function restoreHeld(): void {
      if (held.size === 0) return
      // 不放回退订函数：这些工具的所有者是注册它们的那个插件，本插件只是替它扣了一阵子
      for (const entry of held.values()) ctx.tools.register(entry)
      held.clear()
    }

    /**
     * 按当前配置重算该撤谁。
     *
     * 先还原再撤：设置页保存后立刻生效，不必重启宿主。代价是被放回的工具会排到
     * `ctx.tools.list()` 的末尾（顺序只在改配置这一次变），改完这一轮之后又稳定下来。
     */
    function syncDeferral(): void {
      const config = readConfig()
      restoreHeld()
      // tier 1 只动 MCP，注册表里的一条都不撤
      if (config.tier !== 1) {
        for (const entry of ctx.tools.list()) {
          if (BRIDGE_TOOL_NAMES.has(entry.name)) continue
          if (!shouldDeferTool(entry, config)) continue
          withhold(entry)
        }
      }
      const mcp = mcpService()
      if (config.deferMcpSchemas && mcp !== undefined) {
        mcp.deferSchemas()
        mcpDeferred = true
      } else if (mcpDeferred) {
        // 关掉开关要当场把动手类工具挂回台面：撤下是单向变量，不收回就只能重启宿主。
        mcp?.restoreSchemas()
        mcpDeferred = false
      }
    }

    /** 现在能检索、能调用的目录：MCP 工具（`mcp.tools()`）+ 本插件撤下的注册表工具。 */
    function catalogItems(): CatalogItem[] {
      const items: CatalogItem[] = []
      const mcp = mcpService()
      if (mcp !== undefined) {
        for (const info of mcp.tools()) {
          items.push({
            name: info.name,
            summary: summarizeToolDescription(info.description),
            description: `（MCP server：${info.server}）${info.description}`,
            parameters: info.parameters,
            risk: info.risk,
            where: `MCP server ${info.server} 的工具，schema 已从每轮请求里撤下，调用走 tool_call`,
            invoke: (callArgs, runCtx) => mcp.call(info.name, callArgs, runCtx.signal),
          })
        }
      }
      for (const entry of held.values()) {
        items.push({
          name: entry.name,
          summary: summarizeToolDescription(entry.description),
          description: entry.description,
          parameters: entry.parameters,
          risk: entry.risk,
          where: '已从台面上撤下，调用走 tool_call（调用时会按这个真名过一遍审批与安全钩子）',
          ...(entry.gateAs === undefined ? {} : { gateAs: (args, cwd) => entry.gateAs?.(args, cwd) }),
          invoke: (callArgs, runCtx) =>
            entry.run(callArgs, {
              cwd: runCtx.cwd,
              signal: runCtx.signal,
              sessionId: runCtx.sessionId,
              sessionPath: runCtx.sessionPath,
            }),
        })
      }
      return items
    }

    /**
     * 按真名找一条工具：先看撤下的目录，再退回台面上的注册表。
     * 两条路都用真名索引，所以模型看到的工具名与守卫链看到的工具名始终是同一个。
     */
    function resolveTool(name: string): CatalogItem | undefined {
      const fromCatalog = catalogItems().find((item) => item.name === name)
      if (fromCatalog !== undefined) return fromCatalog
      const live = ctx.tools.list().find((entry) => entry.name === name)
      if (live === undefined) return undefined
      return {
        name: live.name,
        summary: summarizeToolDescription(live.description),
        description: live.description,
        parameters: live.parameters,
        risk: live.risk,
        where: '就在台面上，直接调用即可（经 tool_call 转调也是同一条工具、同一道审批）',
        ...(live.gateAs === undefined ? {} : { gateAs: (args, cwd) => live.gateAs?.(args, cwd) }),
        invoke: (callArgs, runCtx) =>
          live.run(callArgs, {
            cwd: runCtx.cwd,
            signal: runCtx.signal,
            sessionId: runCtx.sessionId,
            sessionPath: runCtx.sessionPath,
          }),
      }
    }

    /**
     * 取 `arguments` 参数：对象直接用；字符串当 JSON 解析（模型偶尔把对象写成字符串）。
     *
     * @param value - 模型给的 arguments。
     * @returns 传给目标工具的参数对象；空值当空对象。
     * @throws 串不是合法 JSON、或解析出来不是对象时抛错，让模型自己改。
     */
    function readCallArgs(value: unknown): Record<string, unknown> {
      if (value === undefined || value === null) return {}
      if (typeof value === 'string') {
        if (value.trim() === '') return {}
        let parsed: unknown
        try {
          parsed = JSON.parse(value)
        } catch (error) {
          // 模型把参数写成了非 JSON 的串：把解析器的原因一并带出去，它才知道改哪儿
          const reason = error instanceof Error ? error.message : String(error)
          throw new Error(`arguments 不是合法 JSON：${reason}`)
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('arguments 解析出来不是对象，照 tool_describe 给出的 JSON Schema 填')
        }
        return parsed as Record<string, unknown>
      }
      if (typeof value !== 'object' || Array.isArray(value)) throw new Error('arguments 要是一个对象')
      return value as Record<string, unknown>
    }

    // ── 三个桥接工具 ──────────────────────────────────────────────────────────

    const searchTool: ToolEntry = {
      name: 'tool_search',
      description:
        '在「已从台面上撤下」的工具里检索：按关键词返回工具真名、一句话说明与匹配分数。' +
        '中文与英文都能搜（中文按相邻两字切词）。搜到之后先用 tool_describe 看参数，' +
        '再用 tool_call 按真名调用；台面上已有的工具直接用，不必搜。' +
        '注意本工具不是全局工具目录：台面上的工具不会出现在结果里，' +
        '这里搜不到**不等于**这台机器没有这个工具（实测有模型这么误读过）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，中文英文都行，例如「创建工单」「github issue」' },
          limit: { type: 'number', description: '最多返回几条；不写就用配置里的条数' },
        },
        required: ['query'],
      },
      risk: 'read',
      async run(args) {
        const query = String(args.query ?? '').trim()
        if (query === '') throw new Error('query 不能为空：写几个关键词，中文英文都行')
        const config = readConfig()
        const num = Number(args.limit)
        const limit = Number.isFinite(num)
          ? Math.min(Math.max(Math.round(num), TOOL_SEARCH_LIMITS.searchLimit.min), TOOL_SEARCH_LIMITS.searchLimit.max)
          : config.searchLimit
        const catalog = catalogItems()
        const index = new ToolSearchIndex()
        for (const item of catalog) {
          index.add({ name: item.name, summary: item.summary, description: item.description })
        }
        const hits = index.search(query, limit)
        if (hits.length === 0) {
          // 空手而归时把「这里是什么目录」与「台面上有什么」一并说清：实测模型会把这句
          // 「没搜到」读成「这台机器上没有这个工具」（会话里据此回答用户「没有网页搜索工具」），
          // 其实它只是没在**撤下的**目录里。台面清单取 visible()——模型面前那份（预设投影过）。
          const table = ctx.tools.visible().map((entry) => entry.name).sort()
          const shown = table.length > 80 ? `${table.slice(0, 80).join('、')}…` : table.join('、')
          return (
            `「${query}」没搜到匹配的工具：撤下的目录${catalog.length === 0 ? '是空的' : `里有 ${String(catalog.length)} 条`}。` +
            '这个目录只装**被撤下**的工具（MCP 的动手类工具 + 命中渐进披露规则的注册表工具），' +
            `台面上的工具不在里面，搜不到不等于这台机器没有这个工具。台面上现有 ${String(table.length)} 条，直接按真名调用：${shown}`
          )
        }
        const lines = hits.map(
          (hit, position) => `${String(position + 1)}. ${hit.name}　分数 ${hit.score.toFixed(3)}\n   ${hit.summary}`,
        )
        return (
          `检索「${query}」命中 ${String(hits.length)} 条（撤下的目录共 ${String(catalog.length)} 条）：\n` +
          `${lines.join('\n')}\n` +
          '要看参数用 tool_describe，要调用用 tool_call（按上面的真名填）。'
        )
      },
    }

    const describeTool: ToolEntry = {
      name: 'tool_describe',
      description:
        '取一条工具的完整参数 JSON Schema：撤下的与台面上的都能取。' +
        '参数填错多半是没先看它；调用撤下的工具前先看这一眼再 tool_call。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '工具真名，例如 mcp__github__create_issue' } },
        required: ['name'],
      },
      risk: 'read',
      async run(args) {
        const name = String(args.name ?? '').trim()
        if (name === '') throw new Error('name 不能为空：填工具的真名（tool_search 给出的那个）')
        const target = resolveTool(name)
        if (target === undefined) {
          throw new Error(`没有这个工具：${name}。先用 tool_search 搜名字，或者确认这个名字拼对了。`)
        }
        return (
          `${target.name}（风险 ${target.risk}；${target.where}）\n` +
          `${JSON.stringify(target.parameters, null, 2)}`
        )
      },
    }

    const callTool: ToolEntry = {
      name: 'tool_call',
      description:
        '按真名调用一条工具（撤下的工具只能这样调）。真名与参数照 tool_search / tool_describe 给出的填，别自己猜。' +
        '审批与安全钩子按被调工具的真名判定：撤下的写操作照样会弹卡（只弹一张）、也照样能被规则拦下。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要调用的工具真名（tool_search 或 tool_describe 给出的那个）' },
          arguments: {
            type: 'object',
            description: '传给该工具的参数对象，字段照 tool_describe 给出的 JSON Schema 填',
          },
        },
        required: ['name'],
      },
      risk: 'exec',
      /**
       * 交出被调工具的身份：循环按它过守卫链，桥自己不再判一遍（那是两张卡的来源）。
       * 名字拼错、参数坏掉时返回 undefined——循环退回按 tool_call 判定，错误留给 run 原样报给模型。
       */
      gateAs(gateArgs, cwd) {
        const name = String(gateArgs.name ?? '').trim()
        if (name === '' || BRIDGE_TOOL_NAMES.has(name)) return undefined
        const target = resolveTool(name)
        if (target === undefined) return undefined
        let callArgs: Record<string, unknown> = {}
        try {
          callArgs = readCallArgs(gateArgs.arguments)
        } catch {
          // 参数不是合法 JSON：run 里会原样报错，这里按真名与真实风险问一遍，别让一张卡都没有
        }
        // 被调工具自己会改写入参（如 ops_copy/ops_move 把目标 to 折成 path）：桥接路径也要
        // 应用它，否则守卫看到的是原始 path（源文件）而不是真正要写的目标。
        const delegated = target.gateAs?.(callArgs, cwd)
        if (delegated !== undefined) return delegated
        return { name: target.name, risk: target.risk, args: callArgs }
      },
      async run(args, runCtx) {
        const name = String(args.name ?? '').trim()
        if (name === '') throw new Error('name 不能为空：填工具的真名（tool_search 给出的那个）')
        if (BRIDGE_TOOL_NAMES.has(name)) {
          throw new Error(`${name} 本来就在台面上，直接调用它就行，不用经 tool_call 再包一层`)
        }
        const target = resolveTool(name)
        if (target === undefined) {
          throw new Error(`没有这个工具：${name}。先用 tool_search 搜名字（例如「创建工单」或 github issue）。`)
        }
        const callArgs = readCallArgs(args.arguments)
        // 审批与安全钩子已经在循环里按真名判过了（见 gateAs）：这里只执行，不再问第二遍。
        return target.invoke(callArgs, runCtx)
      },
    }

    for (const tool of [searchTool, describeTool, callTool]) disposers.push(ctx.effect(() => ctx.tools.register(tool), 'tool-search: tools.register'))

    // ── 设置分区 ──────────────────────────────────────────────────────────────

    /** 现在撤下了哪些工具（设置分区里那张现状清单）。 */
    function withheldText(config: ToolSearchConfig): string {
      const mcp = mcpService()
      // 开关关着时 MCP 的 schema 根本没撤，不能把它算进这张清单
      const mcpNames = config.deferMcpSchemas && mcp !== undefined ? mcp.tools().map((tool) => tool.name).sort() : []
      const heldNames = [...held.keys()].sort()
      if (mcpNames.length === 0 && heldNames.length === 0) {
        const note = config.deferMcpSchemas ? '' : t('field.withheld.emptyNote')
        return t('field.withheld.empty', { note })
      }
      const lines: string[] = []
      if (config.deferMcpSchemas) {
        lines.push(
          mcpNames.length === 0
            ? t('field.withheld.mcpEmpty', { count: mcpNames.length })
            : t('field.withheld.mcp', { count: mcpNames.length, names: mcpNames.join('、') }),
        )
      } else {
        lines.push(t('field.withheld.mcpOff'))
      }
      lines.push(
        heldNames.length === 0
          ? t('field.withheld.registryEmpty', { count: heldNames.length })
          : t('field.withheld.registry', { count: heldNames.length, names: heldNames.join('、') }),
      )
      lines.push(t('field.withheld.keepRead'))
      return lines.join('\n')
    }

    /** 常驻工具 schema 体积诊断（设置分区里的现状说明）：哪个工具最占 token 一目了然。 */
    function schemaSummary(): string {
      let entries: Array<{ name: string; description: string; parameters: Record<string, unknown> }> = []
      try {
        entries = [...ctx.tools.visible()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      } catch {
        entries = []
      }
      const stats = toolSchemaDiagnostics(entries)
      if (stats.totalChars === 0) return t('field.schema.empty')
      const lines = stats.entries.map(
        (entry) => `· ${entry.name}：${String(entry.chars)} 字符（${(entry.share * 100).toFixed(1)}%）`,
      )
      return t('field.schema.text', {
        count: String(stats.count),
        chars: String(stats.totalChars),
        top: lines.join('\n'),
      })
    }

    const section: SettingsSectionSpec = {
      id: TOOL_SEARCH_CONFIG_KEY,
      title: t('section.title'),
      subtitle: t('section.subtitle'),
      order: 47,
      fields(): SettingsField[] {
        const config = readConfig()
        return [
          {
            type: 'info',
            label: t('field.persistent.label'),
            text: t('field.persistent.text'),
          },
          {
            type: 'select',
            key: 'profile',
            label: t('field.profile.label'),
            options: TOOL_SEARCH_PROFILE_NAMES.map((name) => ({
              value: name,
              // 选项文案写成静态 t() 调用：本地化闸门只认字面量键，动态模板会被判成未用键。
              label:
                name === 'custom'
                  ? t('field.profile.option.custom')
                  : name === 'mcp-only'
                    ? t('field.profile.option.mcp-only')
                    : name === 'balanced'
                      ? t('field.profile.option.balanced')
                      : t('field.profile.option.aggressive'),
            })),
            help: t('field.profile.help'),
          },
          {
            type: 'switch',
            key: 'deferMcpSchemas',
            label: t('field.deferMcpSchemas.label'),
            help: t('field.deferMcpSchemas.help'),
          },
          {
            type: 'select',
            key: 'tier',
            label: t('field.tier.label'),
            options: [
              { value: '1', label: t('field.tier.option.1') },
              { value: '2', label: t('field.tier.option.2') },
              { value: '3', label: t('field.tier.option.3') },
            ],
            help: t('field.tier.help'),
          },
          {
            type: 'text',
            key: 'deferRules',
            label: t('field.deferRules.label'),
            placeholder: 'mcp__github__*\nedit',
            mono: true,
            help: t('field.deferRules.help'),
          },
          {
            type: 'text',
            key: 'keepTools',
            label: t('field.keepTools.label'),
            placeholder: 'bash',
            mono: true,
            help: t('field.keepTools.help'),
          },
          {
            type: 'number',
            key: 'searchLimit',
            label: t('field.searchLimit.label'),
            min: TOOL_SEARCH_LIMITS.searchLimit.min,
            max: TOOL_SEARCH_LIMITS.searchLimit.max,
            step: 1,
            help: t('field.searchLimit.help'),
          },
          {
            type: 'info',
            label: t('field.withheld.label'),
            text: withheldText(config),
            help: t('field.withheld.help', { file: PLUGINS_FILE, key: TOOL_SEARCH_CONFIG_KEY }),
          },
          {
            type: 'info',
            label: t('field.current.label'),
            text: t('field.current.text', {
              rules: config.deferRules.length === 0 ? t('field.current.empty') : config.deferRules.join('、'),
              keep: config.keepTools.length === 0 ? t('field.current.empty') : config.keepTools.join('、'),
            }),
          },
          {
            type: 'info',
            label: t('field.schema.label'),
            text: schemaSummary(),
            help: t('field.schema.help'),
          },
        ]
      },
      values(): SettingsValues {
        const config = readConfig()
        return {
          profile: config.profile,
          deferMcpSchemas: config.deferMcpSchemas,
          // 下拉框回的是字符串，这里也回字符串，免得界面认不出当前选中项
          tier: String(config.tier),
          deferRules: config.deferRules.join('\n'),
          keepTools: config.keepTools.join('\n'),
          searchLimit: config.searchLimit,
        }
      },
      save(key, value): string | void {
        try {
          switch (key) {
            case 'profile': {
              const profile = String(value)
              if (!(TOOL_SEARCH_PROFILE_NAMES as readonly string[]).includes(profile)) {
                return t('save.badProfile', { value: profile })
              }
              if (profile === 'custom') {
                writePluginConfig(TOOL_SEARCH_CONFIG_KEY, { profile })
              } else {
                const preset = TOOL_SEARCH_PROFILES[profile as Exclude<ToolSearchProfile, 'custom'>]
                writePluginConfig(TOOL_SEARCH_CONFIG_KEY, {
                  profile,
                  tier: preset.tier,
                  deferRules: preset.deferRules,
                  keepTools: preset.keepTools,
                })
              }
              break
            }
            case 'deferMcpSchemas': {
              if (typeof value !== 'boolean') return t('save.badSwitch')
              writePluginConfig(TOOL_SEARCH_CONFIG_KEY, { deferMcpSchemas: value })
              break
            }
            case 'tier': {
              const tier = Number(value)
              if (!Number.isInteger(tier) || tier < TOOL_SEARCH_LIMITS.tier.min || tier > TOOL_SEARCH_LIMITS.tier.max) {
                return t('save.badTier', { value: String(value) })
              }
              writePluginConfig(TOOL_SEARCH_CONFIG_KEY, { tier })
              break
            }
            case 'deferRules': {
              writePluginConfig(TOOL_SEARCH_CONFIG_KEY, { deferRules: parseNameListText(String(value)) })
              break
            }
            case 'keepTools': {
              writePluginConfig(TOOL_SEARCH_CONFIG_KEY, { keepTools: parseNameListText(String(value)) })
              break
            }
            case 'searchLimit': {
              const limit = Number(value)
              if (!Number.isInteger(limit) || limit < TOOL_SEARCH_LIMITS.searchLimit.min || limit > TOOL_SEARCH_LIMITS.searchLimit.max) {
                return t('save.badLimit', {
                  min: TOOL_SEARCH_LIMITS.searchLimit.min,
                  max: TOOL_SEARCH_LIMITS.searchLimit.max,
                  value: String(value),
                })
              }
              writePluginConfig(TOOL_SEARCH_CONFIG_KEY, { searchLimit: limit })
              break
            }
            default:
              return t('save.unknownKey', { key })
          }
        } catch (error) {
          // parseNameListText 会为「名字里带空格」抛错：这类输入是用户填错了，把原因回显给他改
          return error instanceof Error ? error.message : String(error)
        }
        // 配置存完立刻换挡，不必重启宿主
        syncDeferral()
        return undefined
      },
    }
    const offSection = ctx.settings.registerSection(section)
    ctx.effect(() => offSection, 'tool-search: settings.registerSection')
    disposers.push(offSection)

    // 三个桥接工具已经挂上，现在按配置撤一轮
    syncDeferral()

    return () => {
      for (const off of disposers) off()
      // 卸载时把撤下的工具放回注册表：撤下只是替宿主省 token，卸载了就不该再扣着别人的工具
      restoreHeld()
      // MCP 那边同样要收口：本插件停用后，动手类 MCP 工具必须回到台面。
      if (mcpDeferred) {
        mcpService()?.restoreSchemas()
        mcpDeferred = false
      }
    }
  },
}
