/**
 * 设置搜索弹窗：输入关键词，列出页面与固定设置项；选中后交给 SettingsPanel 跳转定位。
 *
 * 键盘：↑↓ 移动高亮，Enter 选中，Esc 先清空非空查询、再关闭弹窗；输入法组合态不处理
 * Esc / Enter。Esc 在捕获阶段处理，避免事件先被 `useDialogFocus` 的关闭逻辑吃掉。
 *
 * 输入按 `SEARCH_DEBOUNCE_MS` 防抖；防抖未落地期间保留上一次结果并标 `aria-busy`，不卡输入框。
 * 拼音 key 来自预生成表（同步查表），没有异步词典加载。
 *
 * @module dsc-ui-shell/plugins/settings/search-dialog
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createT } from '@dsc/ui'
import { IconClose, IconSearch, Presence, useDialogFocus } from '@dsc/ui-primitives'
import {
  SEARCH_DEBOUNCE_MS,
  searchSettingsEntries,
  type SettingsSearchEntry,
  type SettingsSearchResult,
} from './search'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 搜索弹窗的属性。 */
export function SearchDialog({
  open,
  entries,
  onSelect,
  onClose,
}: {
  open: boolean
  entries: readonly SettingsSearchEntry[]
  onSelect(result: SettingsSearchResult): void
  onClose(): void
}): ReactNode {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SettingsSearchResult[]>(() => searchSettingsEntries(entries, ''))
  const [searching, setSearching] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  /** 已经落到 `results` 的查询；与当前输入不同说明防抖还没完成。 */
  const settledQueryRef = useRef('')
  // 不在 unmount 时抢回焦点：关闭后由外层决定——Esc 回搜索按钮，选中则交给目标设置行。
  const dialog = useDialogFocus(open, onClose, false)

  // 每次打开从空查询开始；查询变化时高亮回到第一条。
  useEffect(() => {
    if (open) {
      setQuery('')
      setActiveIndex(0)
    }
  }, [open])

  // 防抖搜索：空查询立即出全量（受结果上限约束）；非空查询等输入停顿后再算。
  useEffect(() => {
    if (!open) {
      setSearching(false)
      // 面板关着时分区清单也会更新：空查询的全量结果跟着刷新，开门那一帧不会闪空列表。
      if (query.trim() === '') {
        settledQueryRef.current = ''
        setResults(searchSettingsEntries(entries, ''))
      }
      return undefined
    }
    if (query.trim() === '') {
      settledQueryRef.current = ''
      setSearching(false)
      setResults(searchSettingsEntries(entries, ''))
      return undefined
    }
    setSearching(true)
    const timer = window.setTimeout(() => {
      settledQueryRef.current = query
      setResults(searchSettingsEntries(entries, query))
      setSearching(false)
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [entries, open, query])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  // 结果变短（防抖落地 / 结果上限截断）时把高亮夹回列表内。
  useEffect(() => {
    setActiveIndex((index) => (results.length === 0 ? 0 : Math.min(index, results.length - 1)))
  }, [results.length])

  // 键盘移动高亮时把当前项滚进可见区域（不抖动页面）。
  useEffect(() => {
    const item = dialog.ref.current?.querySelector<HTMLElement>(`[data-search-index="${String(activeIndex)}"]`)
    if (item !== null && item !== undefined && typeof item.scrollIntoView === 'function') {
      item.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex, dialog.ref, results.length])

  const title = t('settings.ui.search.title')
  const pick = (result: SettingsSearchResult | undefined): void => {
    if (result !== undefined) onSelect(result)
  }

  const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>): void => {
    const composing = event.nativeEvent.isComposing || event.keyCode === 229
    if (composing) {
      // 输入法组合期间不处理 Esc / Enter；但要把 Esc 的默认行为拦下，
      // 否则它冒泡到 useDialogFocus 的监听里，会把整个搜索弹窗关掉。
      if (event.key === 'Escape') event.preventDefault()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((index) => (results.length === 0 ? 0 : Math.min(results.length - 1, index + 1)))
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((index) => (results.length === 0 ? 0 : Math.max(0, index - 1)))
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      setActiveIndex(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      setActiveIndex(Math.max(0, results.length - 1))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      // 防抖还没落地时按 Enter：直接按当前输入算一次再选，别选中上一轮的关键词结果。
      if (query !== settledQueryRef.current) {
        const next = searchSettingsEntries(entries, query)
        settledQueryRef.current = query
        setResults(next)
        setSearching(false)
        pick(next[Math.min(activeIndex, Math.max(0, next.length - 1))])
        return
      }
      pick(results[activeIndex] ?? results[0])
      return
    }
    if (event.key === 'Escape') {
      if (query !== '') {
        // 非空查询：只清查询，不关弹窗；阻止外层 useDialogFocus 的 Esc 关闭。
        event.preventDefault()
        event.stopPropagation()
        setQuery('')
        setActiveIndex(0)
        inputRef.current?.focus()
      }
      // 空查询交给 useDialogFocus 关闭弹窗。
    }
  }

  return (
    <Presence show={open}>
      {(leaving) => (
        <div
          className="settings-search-mask"
          data-leaving={leaving ? '1' : undefined}
          onMouseDown={(event) => {
            event.stopPropagation()
            if (event.target === event.currentTarget) onClose()
          }}
        >
          <div
            ref={dialog.ref}
            className="settings-search-dialog"
            data-leaving={leaving ? '1' : undefined}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            onKeyDownCapture={onKeyDownCapture}
          >
            <div className="settings-search-field">
              <IconSearch size={16} className="settings-search-icon" />
              <input
                ref={inputRef}
                data-autofocus
                className="settings-search-input"
                type="search"
                value={query}
                aria-label={title}
                aria-controls="settings-search-results"
                aria-activedescendant={
                  results.length === 0 ? undefined : `settings-search-opt-${String(activeIndex)}`
                }
                autoComplete="off"
                spellCheck={false}
                placeholder={t('settings.ui.search.placeholder')}
                onChange={(event) => {
                  setQuery(event.target.value)
                }}
              />
              {query === '' ? null : (
                <button
                  type="button"
                  className="settings-search-clear"
                  aria-label={t('settings.ui.search.clear')}
                  onClick={() => {
                    setQuery('')
                    setActiveIndex(0)
                    inputRef.current?.focus()
                  }}
                >
                  <IconClose size={14} />
                </button>
              )}
            </div>
            <div
              id="settings-search-results"
              className="settings-search-results"
              role="listbox"
              aria-label={t('settings.ui.search.results')}
              aria-busy={searching ? 'true' : 'false'}
              data-searching={searching ? '1' : undefined}
            >
              {results.length === 0 ? (
                searching ? null : (
                  <div className="settings-search-empty" role="status">
                    {t('settings.ui.search.empty')}
                  </div>
                )
              ) : (
                results.map((entry, index) => {
                  const active = index === activeIndex
                  return (
                    <button
                      key={entry.key}
                      id={`settings-search-opt-${String(index)}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-search-index={index}
                      className={`settings-search-item${active ? ' on' : ''}`}
                      onMouseEnter={() => {
                        setActiveIndex(index)
                      }}
                      onClick={() => {
                        pick(entry)
                      }}
                    >
                      <span className="settings-search-item-label">{entry.label}</span>
                      <span className="settings-search-item-meta">
                        {entry.kind === 'page' ? t('settings.ui.search.pageLabel') : entry.sectionLabel}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </div>
        </div>
      )}
    </Presence>
  )
}
