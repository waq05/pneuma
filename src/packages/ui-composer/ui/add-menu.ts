/**
 * 输入区 `+`「添加」菜单的纯逻辑（不碰 React / DOM，单元测试直接 import）。
 *
 * 对齐 ZCode 的加号菜单（`ChatPromptActionMenu`）与 Codex 的操作项：
 *   - 「添加」分组：附件、目标（严格空草稿）、工作流（严格空草稿且命令目录里有
 *     `/workflow`）、计划模式（宿主有模式投影时）、绘图（宿主工具目录有媒体生成工具时）；
 *   - 「技能」分组：启用的、用户可调用的技能，插 `/技能名 `；
 *   - 「文件」分组：工作区文件，最多 10 条，插 `@路径 `；
 *   - 「会话」分组：最近的非当前、未归档会话，插 `[#标题](#<uuid>)`。
 *
 * 不设搜索框：ZCode 的加号菜单本身没有输入框，筛选仍由输入框的 `@`、`/` 负责。
 *
 * @module dsc-ui-shell/plugins/composer/add-menu
 */
import { createT } from '@dsc/ui'
import type { CollaborationMode, SessionSummary, UiCommandView } from '@dsc/ui'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 文件分组最多列几条（与 ZCode 的 10 条同口径）。 */
export const ADD_FILE_LIMIT = 10
/** 会话分组最多列几条。 */
export const ADD_SESSION_LIMIT = 10
/** 技能分组最多列几条（静态列表，太多会撑爆面板）。 */
export const ADD_SKILL_LIMIT = 30

/** 技能条目最少要读到的字段（宿主 `SkillInfoView` 的子集）。 */
export interface AddSkill {
  name: string
  description: string
  enabled?: boolean
  userInvocable?: boolean
  problem?: string
}

/** 工具条目最少要读到的字段（宿主 `ToolEntryView` 的子集）。 */
export interface AddTool {
  name: string
  risk?: string
  description?: string
}

/** 一行可选项。`value` 的含义按 `kind` 解释（见文件头）。 */
export type AddRowKind = 'attach' | 'goal' | 'workflow' | 'plan' | 'draw' | 'skill' | 'file' | 'session'

export interface AddRow {
  key: string
  kind: AddRowKind
  label: string
  description: string
  /** 按 kind：命令文本 / 计划目标模式 / 绘图起始句 / 技能命令 / 文件路径 / 会话提及。 */
  value: string
  disabled?: boolean
  /** 置灰原因（例如技能发现有问题）。 */
  note?: string
}

export type AddSectionId = 'add' | 'skills' | 'files' | 'sessions'

export interface AddSection {
  id: AddSectionId
  title: string
  rows: AddRow[]
  loading?: boolean
  loadingText?: string
  error?: string
}

export interface AddMenuInput {
  /** 当前草稿原文（严格空串才提供目标 / 工作流）。 */
  text: string
  /** 宿主 `listUiCommands` 的结果；null = 还没取到 / 取失败。 */
  commands: readonly UiCommandView[] | null
  skills: readonly AddSkill[] | null
  skillsLoading: boolean
  skillsError: string | null
  tools: readonly AddTool[] | null
  files: readonly string[] | null
  filesLoading: boolean
  filesError: string | null
  sessions: readonly SessionSummary[]
  sessionsLoading: boolean
  currentSessionPath: string
  /** 宿主当前协作模式；空串 = 宿主没有模式投影。 */
  mode: CollaborationMode | ''
}

/** 文件名/路径里的会话 uuid：`.../<uuid>.jsonl` → `<uuid>`。 */
export function sessionUuidOf(path: string): string {
  const base = path.replaceAll('\\', '/').split('/').pop() ?? path
  return base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base
}

/** 工作区短名：路径最后一段（Windows / POSIX 分隔符都认）。 */
function workspaceName(cwd: string): string {
  const parts = cwd
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '')
  return parts.at(-1) ?? ''
}

/** 会话显示名：标题去空白，空标题给「新会话」。 */
export function sessionTitleOf(summary: Pick<SessionSummary, 'title'>): string {
  const title = (summary.title ?? '').replace(/\s+/g, ' ').trim()
  return title === '' ? t('add.sessions.untitled') : title
}

/** markdown 链接标签转义：只转会影响 `[label](...)` 结构的字符。 */
function escapeMentionLabel(label: string): string {
  return label.replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]')
}

/**
 * 会话提及的 canonical 文本：`[#标题](#<uuid>)`（与 ZCode 的 `[#标题](#sess_...)`
 * 同形；宿主 `core/mention.ts` 的 `sessionReferenceIds` 按 `#<uuid>` 取 id）。
 */
export function sessionMentionOf(summary: Pick<SessionSummary, 'id' | 'title'>): string {
  return `[#${escapeMentionLabel(sessionTitleOf(summary))}](#${sessionUuidOf(summary.id)})`
}

/**
 * 在光标/选区处插入一段文本：替换选区、返回新值与插入后的光标。
 * 越界的位置夹回 `[0, value.length]`；start > end 时按交换处理前的窗口夹齐。
 */
export function insertIntoDraft(
  value: string,
  start: number,
  end: number,
  insert: string,
): { value: string; caret: number } {
  const from = Math.max(0, Math.min(Math.floor(start), value.length))
  const to = Math.max(from, Math.min(Math.floor(end), value.length))
  const next = `${value.slice(0, from)}${insert}${value.slice(to)}`
  return { value: next, caret: from + insert.length }
}

/**
 * 选中一条添加菜单行后插回草稿（F-10）。
 *
 * 技能是 `/技能名 ` 命令前缀：草稿非空时必须插到行首，否则落在光标处会变成普通消息、
 * 发送时技能不生效；其余行仍按打开菜单那刻的选区插入（替换选中内容）。
 */
export function applyAddRow(
  row: Pick<AddRow, 'kind' | 'value'>,
  text: string,
  selection: { start: number; end: number },
): { value: string; caret: number } {
  if (row.kind === 'skill' && text !== '') return insertIntoDraft(text, 0, 0, row.value)
  return insertIntoDraft(text, selection.start, selection.end, row.value)
}

/** 工作区文件：按路径字典序（与 ZCode 文件分组排序一致），取前 10 条。 */
export function pickAddFiles(files: readonly string[]): string[] {
  return [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, ADD_FILE_LIMIT)
}

/** 可引用的其它会话：去掉当前会话与归档会话，按最近一轮（其次更新时间）倒序，取前 10 条。 */
export function pickAddSessions(
  sessions: readonly SessionSummary[],
  currentPath: string,
): SessionSummary[] {
  return sessions
    .filter((item) => item.id !== currentPath && item.archivedAt === undefined)
    .sort((a, b) => {
      const left = a.lastTurnAt ?? a.updatedAt
      const right = b.lastTurnAt ?? b.updatedAt
      if (right !== left) return right - left
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
      return sessionTitleOf(a).localeCompare(sessionTitleOf(b))
    })
    .slice(0, ADD_SESSION_LIMIT)
}

/** 可调用的技能：启用、用户可调用、没有发现问题；按名字排序后截断。 */
export function pickAddSkills(skills: readonly AddSkill[]): AddSkill[] {
  return skills
    .filter((item) => item.enabled !== false && item.userInvocable !== false && item.problem === undefined)
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, ADD_SKILL_LIMIT)
}

/** 组出菜单全部分组（空分组按契约隐藏；加载/错误状态单独保留）。 */
export function buildAddSections(input: AddMenuInput): AddSection[] {
  const sections: AddSection[] = []
  const addRows: AddRow[] = [
    {
      key: 'add:attach',
      kind: 'attach',
      label: t('add.attach.label'),
      description: t('add.attach.desc'),
      value: 'attach',
    },
  ]
  if (input.text === '') {
    const hasGoal = input.commands?.some((command) => command.name === 'goal') === true
    const hasWorkflow = input.commands?.some((command) => command.name === 'workflow') === true
    if (hasGoal) {
      addRows.push({
        key: 'add:goal',
        kind: 'goal',
        label: t('add.goal.label'),
        description: t('add.goal.desc'),
        value: '/goal ',
      })
    }
    if (hasWorkflow) {
      addRows.push({
        key: 'add:workflow',
        kind: 'workflow',
        label: t('add.workflow.label'),
        description: t('add.workflow.desc'),
        value: '/workflow ',
      })
    }
  }
  if (input.mode !== '') {
    const inPlan = input.mode === 'plan'
    addRows.push({
      key: 'add:plan',
      kind: 'plan',
      label: inPlan ? t('add.planOff.label') : t('add.plan.label'),
      description: inPlan ? t('add.planOff.desc') : t('add.plan.desc'),
      value: inPlan ? 'build' : 'plan',
    })
  }
  const toolNames = new Set((input.tools ?? []).map((tool) => tool.name))
  if (toolNames.has('generate_image')) {
    addRows.push({
      key: 'add:draw',
      kind: 'draw',
      label: t('add.draw.label'),
      description: t('add.draw.desc'),
      value: t('add.draw.prompt'),
    })
  } else if (toolNames.has('generate_video')) {
    addRows.push({
      key: 'add:draw',
      kind: 'draw',
      label: t('add.drawVideo.label'),
      description: t('add.drawVideo.desc'),
      value: t('add.drawVideo.prompt'),
    })
  }
  if (addRows.length > 0) sections.push({ id: 'add', title: t('add.section.add'), rows: addRows })

  // 技能：加载中显示一行加载态；错误保留一行说明；有候选才列分组（空且不加载不出空壳）。
  const skillRows = pickAddSkills(input.skills ?? []).map((skill): AddRow => ({
    key: `skill:${skill.name}`,
    kind: 'skill',
    label: skill.name,
    description: skill.description,
    value: `/${skill.name} `,
  }))
  if (input.skillsLoading && skillRows.length === 0) {
    sections.push({
      id: 'skills',
      title: t('add.section.skills'),
      rows: [],
      loading: true,
      loadingText: t('add.skills.loading'),
    })
  } else if (input.skillsError !== null && skillRows.length === 0) {
    sections.push({
      id: 'skills',
      title: t('add.section.skills'),
      rows: [],
      error: t('add.skills.error', { message: input.skillsError }),
    })
  } else if (skillRows.length > 0) {
    sections.push({ id: 'skills', title: t('add.section.skills'), rows: skillRows })
  }

  // 文件：同技能，空且不加载不画空标题；有候选时最多 10 条。
  const fileRows = pickAddFiles(input.files ?? []).map((path): AddRow => ({
    key: `file:${path}`,
    kind: 'file',
    label: path,
    description: '',
    value: `@${path} `,
  }))
  if (input.filesLoading && fileRows.length === 0) {
    sections.push({
      id: 'files',
      title: t('add.section.files'),
      rows: [],
      loading: true,
      loadingText: t('add.files.loading'),
    })
  } else if (input.filesError !== null && fileRows.length === 0) {
    sections.push({
      id: 'files',
      title: t('add.section.files'),
      rows: [],
      error: t('add.files.error', { message: input.filesError }),
    })
  } else if (fileRows.length > 0) {
    sections.push({ id: 'files', title: t('add.section.files'), rows: fileRows })
  }

  // 会话：当前会话与归档会话不进候选；同一标题也照样可区分（value 带 uuid）。
  const pickedSessions = pickAddSessions(input.sessions, input.currentSessionPath)
  const sessionRows = pickedSessions.map((summary): AddRow => {
    const cwd = workspaceName(summary.cwd)
    return {
      key: `session:${summary.id}`,
      kind: 'session',
      label: sessionTitleOf(summary),
      description: cwd === '' ? t('add.sessions.noWorkspace') : cwd,
      value: sessionMentionOf(summary),
    }
  })
  if (input.sessionsLoading && sessionRows.length === 0) {
    sections.push({
      id: 'sessions',
      title: t('add.section.sessions'),
      rows: [],
      loading: true,
      loadingText: t('add.sessions.loading'),
    })
  } else if (sessionRows.length > 0) {
    sections.push({ id: 'sessions', title: t('add.section.sessions'), rows: sessionRows })
  }

  return sections
}

/** 菜单里所有没有置灰的行（键盘 ↑↓ 与默认高亮按它走）。 */
export function navigableIndexes(sections: readonly AddSection[]): number[] {
  const out: number[] = []
  let index = 0
  for (const section of sections) {
    if (section.loading === true || section.error !== undefined) continue
    for (const row of section.rows) {
      if (row.disabled !== true) out.push(index)
      index += 1
    }
  }
  return out
}

/** 把铺平后的行（含分组头）按从上到下的顺序列出（键盘下标与渲染共用一份）。 */
export function flattenAddRows(sections: readonly AddSection[]): AddRow[] {
  const out: AddRow[] = []
  for (const section of sections) {
    for (const row of section.rows) out.push(row)
  }
  return out
}
