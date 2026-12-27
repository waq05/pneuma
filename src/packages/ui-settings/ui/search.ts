/**
 * 设置搜索的索引条目与匹配口径（参考 ZCode 的设置搜索）。
 *
 * 口径与 ZCode 的 `settingsNavigationSearch.ts` 一致：
 *   - 归一化：NFKC + 小写 + 去空白；
 *   - 中文标签生成三种 key：原文、全拼（无声调）、拼音首字母；
 *   - 名称匹配用「有序字符子序列」，说明文字只做连续子串匹配；
 *   - 名称命中排在说明命中之前，同级保持原顺序（Array.sort 稳定）。
 *
 * 拼音 key 由构建期脚本 `ui-shell/scripts/gen-settings-search-pinyin.mjs` 预生成进
 * `search-pinyin-keys.json`（约 43KB 的 `标签 -> [全拼, 首字母]` 表），运行时同步查表，
 * 不再把约 500KB 的 `pinyin-pro` 词典打进插件启动包。脚本按语言包 `.label` / `.title`
 * 收集全部标签；`search.spec.ts` 有覆盖断言提醒改标签后重新生成。
 *
 * 只索引固定设置项（页面、声明式字段、虚拟页面里的外观/交互行），不索引模型供应商、
 * 语音设备这类动态资源，也不索引配置值与密钥。
 *
 * @module dsc-ui-shell/plugins/settings/search
 */
import type { SettingsField } from '@dsc/ui'
import SEARCH_PINYIN_KEYS from './search-pinyin-keys.json'

/** 一次搜索最多返回的结果条数：空查询也不再渲染整份清单。 */
export const MAX_SEARCH_RESULTS = 100

/** 搜索输入防抖（毫秒）：输入法连续上屏时不每次都重算。 */
export const SEARCH_DEBOUNCE_MS = 100

/** 预生成的标签拼音表：键是语言包里的中文标签/标题，值是 `[全拼, 首字母]`。 */
const PINYIN_TABLE: Readonly<Record<string, readonly string[]>> = SEARCH_PINYIN_KEYS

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

/** 归一化结果缓存：说明与标签每次搜索都复用，不反复跑 normalize。 */
const normalizedCache = new Map<string, string>()

function normalizedSearchText(text: string): string {
  const cached = normalizedCache.get(text)
  if (cached !== undefined) return cached
  const normalized = normalizeSearchText(text)
  if (normalizedCache.size >= 1000) normalizedCache.clear()
  normalizedCache.set(text, normalized)
  return normalized
}

/** 中文标签的拼音 key（全拼、首字母）；表里没有该标签（英文标签 / 动态值）时为空。 */
const pinyinKeysCache = new Map<string, readonly string[]>()

function pinyinSearchKeysOfLabel(label: string): readonly string[] {
  const cached = pinyinKeysCache.get(label)
  if (cached !== undefined) return cached
  const entry = PINYIN_TABLE[label]
  const keys = entry === undefined ? [] : [normalizedSearchText(entry[0]), normalizedSearchText(entry[1])]
  if (pinyinKeysCache.size >= 1000) pinyinKeysCache.clear()
  pinyinKeysCache.set(label, keys)
  return keys
}

/**
 * 一组标签对应的全部搜索 key（名称与英文名都过一遍）。
 *
 * 拼音 key 来自预生成表，首次访问后才写缓存。
 */
export function settingsNavigationSearchKeys(labels: readonly string[]): readonly string[] {
  return labels.flatMap((label) => {
    const raw = normalizedSearchText(label)
    const pinyinKeys = pinyinSearchKeysOfLabel(label)
    return pinyinKeys.length === 0 ? [raw] : [raw, ...pinyinKeys]
  })
}

/** 名称匹配（已归一化的关键字）：查询的字符按顺序出现在 key 里即可。 */
function matchesNavigationKeyword(keyword: string, keys: readonly string[]): boolean {
  if (keyword === '') return true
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

/** 说明匹配（已归一化的关键字）：只做连续子串，长说明走子序列会命中大量无关结果。 */
function matchesDescriptionKeyword(keyword: string, descriptions: readonly string[]): boolean {
  if (keyword === '') return false
  return descriptions.some((value) => normalizedSearchText(value).includes(keyword))
}

/** 名称匹配：查询的字符按顺序出现在 key 里即可（中文全拼/首字母都走这一条）。 */
export function matchesSettingsNavigation(query: string, keys: readonly string[]): boolean {
  return matchesNavigationKeyword(normalizeSearchText(query), keys)
}

/** 说明匹配：只做连续子串（长说明走子序列会命中大量无关结果）。 */
export function matchesSettingsDescription(query: string, descriptions: readonly string[]): boolean {
  return matchesDescriptionKeyword(normalizeSearchText(query), descriptions)
}

/**
 * 搜索入口：按名称优先、说明次之排序；同级保持传入顺序；超过上限截断。
 *
 * 查询只在这里归一化一次（以及 `matches*` 单独调用时各一次），循环里不再重复归一。
 *
 * @param entries 可搜索条目
 * @param query 原始查询串
 * @param limit 最多返回多少条（默认 {@link MAX_SEARCH_RESULTS}）
 */
export function searchSettingsEntries(
  entries: readonly SettingsSearchEntry[],
  query: string,
  limit: number = MAX_SEARCH_RESULTS,
): SettingsSearchResult[] {
  const keyword = normalizeSearchText(query)
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : MAX_SEARCH_RESULTS
  if (cap === 0) return []
  const hits: Array<{ entry: SettingsSearchEntry; rank: number }> = []
  for (const entry of entries) {
    const names = [entry.label, ...(entry.altLabels ?? [])]
    const descriptions = [entry.description ?? '', ...(entry.altDescriptions ?? [])].filter((text) => text !== '')
    const nameMatch = keyword === '' || matchesNavigationKeyword(keyword, settingsNavigationSearchKeys(names))
    const descriptionMatch = keyword !== '' && matchesDescriptionKeyword(keyword, descriptions)
    if (!nameMatch && !descriptionMatch) continue
    hits.push({ entry, rank: nameMatch ? 0 : 1 })
  }
  hits.sort((left, right) => left.rank - right.rank)
  return hits.slice(0, cap).map(({ entry, rank }) => ({
    ...entry,
    matchedIn: rank === 0 ? 'name' : 'description',
  }))
}
