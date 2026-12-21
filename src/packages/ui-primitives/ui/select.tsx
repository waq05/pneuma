/**
 * 自绘下拉选择（桌面渲染层 `components/Select.tsx` 的同构移植）：触发钮 + 门户浮层。
 *
 * 为什么不用原生 `<select>`：选项弹层由 Chromium 原生绘制，页面 CSS 够不着，
 * 深色主题里弹层会白底黑字（旧界面 0.6.21 打包件实测）。把弹层画成 DOM 后，
 * 底色/描边/高亮全走 --dsc-* 令牌，深浅主题自动跟随。
 *
 * 行为对齐旧界面：浮层贴触发钮下缘（放不下翻到上缘），宽度不小于触发钮；点外/Escape 关；
 * 键盘 ↑↓/Home/End 移动、Enter 选中——焦点始终留在触发钮上（combobox 模式，
 * aria-activedescendant 指向候选项），不开浮层就不抢焦点。
 *
 * @module dsc-ui-shell/platform/select
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconCheck, IconChevronDown } from './icons'
import { anchorNameOf, anchorPositioningSupported, anchoredStyles } from './anchored'
import { Presence } from './motion'

/** 一个候选项：值 + 展示文字。 */
export interface SelectOption<T extends string> {
  value: T
  label: string
}

/** 浮层离触发钮的间隙。 */
const POP_GAP = 4

export function Select<T extends string>(props: {
  value: T
  options: readonly SelectOption<T>[]
  onPick(value: T): void
  /** 触发钮的语境类（终端 .term-select 由调用方给）。 */
  className?: string
  disabled?: boolean
  ariaLabel?: string
  /**
   * 覆盖触发钮上显示的文案。
   *
   * 给**派生值**用：值不在 `options` 里时查不到 label，而这类值（如权限预设的 `custom`）
   * 恰恰是只读的——那时由调用方直接给一个显示名，不必为了能显示而往选项表里塞假选项。
   */
  displayLabel?: string
}): ReactNode {
  const { value, options, onPick, className, disabled = false, ariaLabel, displayLabel } = props
  const [open, setOpen] = useState(false)
  /** 键盘高亮的候选项；打开时落在当前选中值上。 */
  const [active, setActive] = useState(0)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  /** 浮层坐标与测量宽度：打开后一帧内量好再上屏，避免先画错位置闪一下。 */
  const [place, setPlace] = useState<{ left: number; top: number; width: number } | null>(null)
  const listId = useId()
  /**
   * 锚点定位这条路：浏览器认 `anchor-name` 就把位置交给它（打开即到位，没有「先画错再挪」那一拍），
   * 不认就走下面的测量。两条路的位置口径一样（贴下缘、对齐左缘、不窄于触发钮、放不下翻上去）。
   */
  const cssAnchor = useMemo(() => anchorPositioningSupported(), [])
  const anchored = useMemo(
    () => (cssAnchor ? anchoredStyles(anchorNameOf(listId), { gap: POP_GAP, width: 'anchor' }) : null),
    [cssAnchor, listId],
  )

  const current = options.find((option) => option.value === value)
  const label = displayLabel ?? current?.label ?? ''

  const close = (refocus = true): void => {
    setOpen(false)
    if (refocus) buttonRef.current?.focus()
  }

  const openPop = (): void => {
    if (disabled || options.length === 0) return
    const startIndex = Math.max(
      0,
      options.findIndex((option) => option.value === value),
    )
    setActive(startIndex)
    setOpen(true)
  }

  // 打开后量触发钮与浮层的实际尺寸定坐标：先按默认位置画出来才量得到高度，
  // 量完在浏览器绘制前改坐标（useLayoutEffect），屏幕上看不到中间态。
  useLayoutEffect(() => {
    // 浏览器自己会贴（CSS 锚点定位）：不量、不设坐标，打开就是终态。
    if (cssAnchor) return
    // 关闭时不把 place 清空：Presence 还要留 180ms 播退场动画，退场期间保留最后一次位置
    // 与宽度，节点才不会在 `visibility: hidden` 下原地消失（无锚点定位的内核，F-68）。
    // 下次打开会在绘制前重新量一次并覆盖。
    if (!open) return
    const button = buttonRef.current
    const pop = popRef.current
    if (button === null || pop === null) return
    const rect = button.getBoundingClientRect()
    const height = pop.offsetHeight
    const below = rect.bottom + POP_GAP + height <= window.innerHeight
    const top = below ? rect.bottom + POP_GAP : Math.max(4, rect.top - POP_GAP - height)
    setPlace({ left: rect.left, top, width: rect.width })
    // place 变化不重量：宽度只跟触发钮走，位置只在开合时定一次。
  }, [open, cssAnchor])

  // 点在浮层和触发钮外面就收起；滚轮滚页面时跟着触发钮走会穿帮，直接收。
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target instanceof Node ? event.target : null
      if (target !== null && (popRef.current?.contains(target) === true || buttonRef.current?.contains(target) === true)) return
      setOpen(false)
    }
    const onWheel = (event: WheelEvent): void => {
      if (popRef.current?.contains(event.target as Node) === true) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('wheel', onWheel, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('wheel', onWheel, true)
    }
  }, [open])

  const pick = (option: SelectOption<T>): void => {
    if (option.value !== value) onPick(option.value)
    close()
  }

  /** 键盘全在触发钮上处理：焦点不进浮层，Tab 序列保持原样。 */
  const onButtonKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        openPop()
      }
      return
    }
    const last = options.length - 1
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        setActive((index) => Math.min(last, index + 1))
        break
      case 'ArrowUp':
        event.preventDefault()
        setActive((index) => Math.max(0, index - 1))
        break
      case 'Home':
        event.preventDefault()
        setActive(0)
        break
      case 'End':
        event.preventDefault()
        setActive(last)
        break
      case 'Enter':
        event.preventDefault()
        if (options[active] !== undefined) pick(options[active])
        break
      case 'Escape':
        // 只收浮层，不传给下层。
        event.stopPropagation()
        close()
        break
      case 'Tab':
        close(false)
        break
      default:
        break
    }
  }

  // 键盘移动时把高亮项滚进可视区；scrollIntoView(block:'nearest') 不会抖动页面。
  useEffect(() => {
    if (!open) return
    popRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`select-trigger${className !== undefined ? ` ${className}` : ''}`}
        disabled={disabled}
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${String(active)}` : undefined}
        aria-label={ariaLabel}
        data-tip={label}
        onClick={() => (open ? close() : openPop())}
        onKeyDown={onButtonKey}
        // 锚点定位这条路：触发钮自己就是锚点，浮层用 position-anchor 贴上来。
        {...(anchored === null ? {} : { style: anchored.anchor })}
      >
        <span className="select-value">{label}</span>
        <IconChevronDown size={14} className="select-chevron" />
      </button>
      {createPortal(
        <Presence show={open}>
          {(leaving) => (
          <div
            ref={popRef}
            id={listId}
            className="select-pop"
            data-leaving={leaving ? '1' : undefined}
            role="listbox"
            style={
              anchored !== null
                ? anchored.panel
                : place === null
                  ? { visibility: 'hidden' }
                  : { left: `${String(place.left)}px`, top: `${String(place.top)}px`, minWidth: `${String(place.width)}px` }
            }
          >
            {options.map((option, index) => {
              const selected = option.value === value
              return (
                <button
                  key={option.value}
                  type="button"
                  id={`${listId}-${String(index)}`}
                  role="option"
                  className="select-opt"
                  data-selected={selected || undefined}
                  data-active={index === active || undefined}
                  aria-selected={selected}
                  onPointerEnter={() => setActive(index)}
                  onClick={() => pick(option)}
                >
                  <span className="select-opt-label">{option.label}</span>
                  {selected && <IconCheck size={14} className="select-opt-check" />}
                </button>
              )
            })}
          </div>
          )}
        </Presence>,
        document.body,
      )}
    </>
  )
}
