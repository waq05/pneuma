/**
 * 设置搜索的索引条目与匹配口径（参考 ZCode 的设置搜索）。
 *
 * 口径与 ZCode 的 `settingsNavigationSearch.ts` 一致：
 *   - 归一化：NFKC + 小写 + 去空白；
 *   - 中文标签生成三种 key：原文、全拼（无声调）、拼音首字母；
 *   - 名称匹配用「有序字符子序列」，说明文字只做连续子串匹配；
 *   - 名称命中排在说明命中之前，同级保持原顺序（Array.sort 稳定）。
 *
 * 只索引固定设置项（页面、声明式字段、虚拟页面里的外观/交互行），不索引模型供应商、
 * 语音设备这类动态资源，也不索引配置值与密钥。
 *
 * @module dsc-ui-shell/plugins/settings/search
 */
import { pinyin } from 'pinyin-pro'
import type { SettingsField } from '@dsc/ui'

/** 一条可搜索的设置项：页面本身，或页面内的一行设置。 */
export interface SettingsSearchEntry {
  /** 结果列表用的稳定键。 */
  key: string
  /** 跳到哪一页（宿主分区 id 或前端虚拟页 id）。 */
  pageId: string
  /** 页内行 id；页面级结果为 undefined。 */
  rowId?: string
  label: string
  description?: string
  /** 第二行展示：这条设置属于哪一页。 */
  sectionLabel: string
  kind: 'page' | 'setting'
  /** 额外的可搜名称/说明（目前给英文文案用；当前语言与英文都能搜到）。 */
  altLabels?: readonly string[]
  altDescriptions?: readonly string[]
}

/** 带匹配来源的搜索结果。 */
export interface SettingsSearchResult extends SettingsSearchEntry {
  matchedIn: 'name' | 'description'
}

/** 设置行在 DOM 上与搜索索引共用的稳定 id。 */
export function searchRowId(sectionId: string, field: SettingsField, index: number): string {
  if ('key' in field) return `${sectionId}:${field.key}`
  if (field.type === 'button') return `${sectionId}:button:${field.action}`
  return `${sectionId}:info:${String(index)}`
}

/** 一行设置的可搜索名称；没有名字的 info 行不索引。 */
export function fieldSearchLabel(field: SettingsField): string {
  if ('label' in field && typeof field.label === 'string' && field.label !== '') return field.label
  return ''
}

/** 一行设置的补充说明（只取 help，不取 info 的值，避免把路径/密钥当搜索词）。 */
export function fieldSearchDescription(field: SettingsField): string {
  return 'help' in field && typeof field.help === 'string' ? field.help : ''
}

/** 归一化：NFKC、小写、去掉所有空白。 */
export function normalizeSearchText(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, '')
}

const labelKeysCache = new Map<string, readonly string[]>()

/**
 * 给一个标签生成搜索 key：原文归一串、全拼、拼音首字母。
 *
 * 缓存按标签记（搜索弹窗每次按键都会重算，不要每个字符都跑一遍 pinyin-pro）。
 */
function navigationSearchKeysOfLabel(label: string): readonly string[] {
  const cached = labelKeysCache.get(label)
  if (cached !== undefined) return cached
  const keys = [normalizeSearchText(label)]
  if (/\p{Script=Han}/u.test(label)) {
    const syllables = pinyin(label, { toneType: 'none', type: 'array' })
    keys.push(
      normalizeSearchText(syllables.join('')),
      normalizeSearchText(syllables.map((part) => part[0] ?? '').join('')),
    )
  }
  if (labelKeysCache.size >= 1000) labelKeysCache.clear()
  labelKeysCache.set(label, keys)
  return keys
}

/** 一组标签对应的全部搜索 key（名称与英文名都过一遍）。 */
export function settingsNavigationSearchKeys(labels: readonly string[]): readonly string[] {
  return labels.flatMap(navigationSearchKeysOfLabel)
}

/** 名称匹配：查询的字符按顺序出现在 key 里即可（中文全拼/首字母都走这一条）。 */
export function matchesSettingsNavigation(query: string, keys: readonly string[]): boolean {
  const keyword = normalizeSearchText(query)
  if (!keyword) return true
  return keys.some((key) => {
    let offset = 0
    for (const character of keyword) {
      const index = key.indexOf(character, offset)
      if (index < 0) return false
      offset = index + character.length
    }
    return true
  })
}

/** 说明匹配：只做连续子串（长说明走子序列会命中大量无关结果）。 */
export function matchesSettingsDescription(query: string, descriptions: readonly string[]): boolean {
  const keyword = normalizeSearchText(query)
  if (!keyword) return false
  return descriptions.some((text) => normalizeSearchText(text).includes(keyword))
}

/** 搜索入口：按名称优先、说明次之排序；同级保持传入顺序。 */
export function searchSettingsEntries(
  entries: readonly SettingsSearchEntry[],
  query: string,
): SettingsSearchResult[] {
  const keyword = normalizeSearchText(query)
  const hits: Array<{ entry: SettingsSearchEntry; rank: number }> = []
  for (const entry of entries) {
    const names = [entry.label, ...(entry.altLabels ?? [])]
    const descriptions = [entry.description ?? '', ...(entry.altDescriptions ?? [])].filter((text) => text !== '')
    const nameMatch = keyword === '' || matchesSettingsNavigation(query, settingsNavigationSearchKeys(names))
    const descriptionMatch = keyword !== '' && matchesSettingsDescription(query, descriptions)
    if (!nameMatch && !descriptionMatch) continue
    hits.push({ entry, rank: nameMatch ? 0 : 1 })
  }
  hits.sort((left, right) => left.rank - right.rank)
  return hits.map(({ entry, rank }) => ({
    ...entry,
    matchedIn: rank === 0 ? 'name' : 'description',
  }))
}
