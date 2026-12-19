/**
 * 设置搜索的目标行：定位、聚焦与约 2 秒高亮。
 *
 * 只有 SettingsPanel 持有「当前要定位哪一行」，行组件经 context 消费它；目标行挂载
 * （或再次被选中）时自己滚动到可见、拿焦点、亮 2 秒。不靠 setTimeout 轮询 DOM，
 * 也不新建第二份设置状态。普通导航把 target 置空，所有行的高亮随 cleanup 清掉。
 *
 * @module dsc-ui-shell/plugins/settings/search-target
 */
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react'

/** 高亮持续时间（毫秒）。 */
export const SEARCH_HIGHLIGHT_MS = 2000

/** 一次搜索定位目标；同一行再次被选中时 `seq` 递增，effect 才会重新计时。 */
export interface SearchTarget {
  pageId: string
  rowId: string
  seq: number
}

export const SearchTargetContext = createContext<{ target: SearchTarget | null }>({ target: null })

/**
 * 把一行接到搜索目标上。
 *
 * @param id 与搜索索引一致的稳定行 id；不传表示这行不参与搜索定位
 */
export function useSearchRowTarget(id?: string): {
  ref: RefObject<HTMLDivElement | null>
  highlighted: boolean
} {
  const { target } = useContext(SearchTargetContext)
  const ref = useRef<HTMLDivElement | null>(null)
  const [highlighted, setHighlighted] = useState(false)
  const matched = id !== undefined && target !== null && target.rowId === id
  const seq = matched ? target.seq : undefined

  useEffect(() => {
    if (!matched || seq === undefined) {
      setHighlighted(false)
      return undefined
    }
    const element = ref.current
    if (element === null) return undefined
    if (typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'nearest' })
    }
    element.focus({ preventScroll: true })
    setHighlighted(true)
    const timer = window.setTimeout(() => {
      setHighlighted(false)
    }, SEARCH_HIGHLIGHT_MS)
    return () => {
      window.clearTimeout(timer)
      setHighlighted(false)
    }
  }, [matched, seq])

  return { ref, highlighted }
}

/**
 * 设置行的统一容器：带着搜索定位所需的 ref / tabIndex / data 属性和高亮类。
 * 保留 `setting-row` 等原有类名，样式与既有测试的选择器不用改。
 */
export function SearchRow({
  id,
  className,
  children,
  ...rest
}: {
  id?: string
  className?: string
  children?: ReactNode
} & Omit<HTMLAttributes<HTMLDivElement>, 'id'>): ReactNode {
  const { ref, highlighted } = useSearchRowTarget(id)
  return (
    <div
      {...rest}
      ref={ref}
      tabIndex={id === undefined ? rest.tabIndex : -1}
      data-search-id={id}
      className={`${className ?? ''}${highlighted ? ' search-highlight' : ''}`}
    >
      {children}
    </div>
  )
}
