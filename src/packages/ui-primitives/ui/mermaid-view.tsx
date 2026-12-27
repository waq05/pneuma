/**
 * mermaid 围栏视图：懒加载 mermaid 画成 SVG，画不出来就退回源码。
 *
 * 为什么单独一条渲染路，而不是把 mermaid 塞进 shiki：shiki 只负责上色，画不出图；
 * 而 mermaid 是给浏览器用的完整渲染器（约 1MB），只有真的出现 mermaid 围栏时才该加载。
 * 所以它自己一条懒加载路径：首次遇到围栏动态 `import('mermaid')`，之后走模块级单例。
 *
 * 三条规矩（与 `media-model` 同一种思路：宁可显示源码，也不显示半张图）：
 *
 *   1. **停顿再画**：流式输出时这段代码每隔几十毫秒长一行，每来一行重画一次既慢又会抖。
 *      每次 `code` 变化重置 350ms 计时器，停稳才画——历史块只付一次，尾块到落定才画。
 *   2. **画不出来就退回源码**：语法不支持、超宽、mermaid 自己抛错，一律把源码原样铺出来
 *      并写一句为什么。绝不出现「空白卡片」。
 *   3. **主题跟着壳走**：壳在 `document.documentElement[data-theme]` 上写 light / dark /
 *      claude（`ui-runtime/ui/appearance.ts:171`），这里用 MutationObserver 监听它，变了就
 *      重画——mermaid 的主题在渲染时固化进 SVG，靠 CSS 改不动。
 *
 * 安全：`securityLevel: 'strict'`（mermaid 会清掉 HTML 标签与点击绑定），SVG 里不会出现
 * 脚本；插入用的是 SVG 字符串，不是任意 HTML。
 *
 * @module dsc-ui-shell/ui-primitives/mermaid-view
 */
import { useEffect, useState, type JSX } from 'react'
import { createT } from '@dsc/ui-core'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** 等这段代码停顿多久再画（毫秒）。值比 shiki 的 120ms 长：mermaid 一次布局比上色贵得多。 */
const DRAW_IDLE_MS = 350

/** 已画好的 SVG 缓存条数（键＝主题 + 源码；只在内存里，切会话不会清）。 */
const CACHE_LIMIT = 60

/** 画一次的结果：要么一张 SVG，要么一句「画不出来」。 */
interface SvgResult {
  svg: string | null
  failed: boolean
}

/** mermaid 的主题名（壳的明暗类别映射到 mermaid 的两套配色）。 */
type Theme = 'light' | 'dark'

type MermaidApi = (typeof import('mermaid'))['default']

/** 模块级缓存与单例：同一段图在消息里出现两次也只画一次。 */
const CACHE = new Map<string, SvgResult>()
let mermaidPromise: Promise<MermaidApi> | null = null
let renderSeq = 0
/** 串行队列：mermaid 的 render 内部共用一个解析器，并发画多张会互相踩。 */
let queue: Promise<unknown> = Promise.resolve()

/**
 * 读壳当前的明暗类别（没写属性时按浅色）。
 *
 * 只看 `data-theme-kind`（appearance.ts / theme.js 写的解析结果），不枚举具体主题名：
 * 新增浅色或深色主题时 mermaid 自动跟随。
 */
function themeOf(): Theme {
  return document.documentElement.dataset['themeKind'] === 'dark' ? 'dark' : 'light'
}

/** 缓存键：源码 + 主题（主题变了要重画，所以它也是键的一部分）。 */
function cacheKey(code: string, theme: Theme): string {
  return theme + '\u0000' + code
}

/** 塞一份结果进缓存：按插入序淘汰最老的（与 markdown 图片缓存同一套够用口径）。 */
function putResult(key: string, value: SvgResult): void {
  CACHE.delete(key)
  CACHE.set(key, value)
  while (CACHE.size > CACHE_LIMIT) {
    const oldest = CACHE.keys().next().value
    if (oldest === undefined) break
    CACHE.delete(oldest)
  }
}

/** 懒加载 mermaid 单例（首次调用才真正下载那份 1MB 的包）。 */
function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then((mod) => mod.default)
  return mermaidPromise
}

/** 把一段 mermaid 源码画成 SVG；失败返回 `{ svg: null, failed: true }`。 */
async function draw(code: string, theme: Theme): Promise<SvgResult> {
  const id = `dsc-mermaid-${String(++renderSeq)}`
  try {
    const mermaid = await loadMermaid()
    mermaid.initialize({
      startOnLoad: false,
      // strict 会清掉 HTML 标签与点击绑定：图里只有图形与文字，执行不了任何东西。
      securityLevel: 'strict',
      theme: theme === 'dark' ? 'dark' : 'default',
      fontFamily: 'inherit',
      flowchart: { useMaxWidth: true, htmlLabels: false },
      sequence: { useMaxWidth: true },
    })
    const { svg } = await mermaid.render(id, code)
    return { svg, failed: false }
  } catch {
    return { svg: null, failed: true }
  } finally {
    // 失败时 mermaid 会在 body 下留一个同 id 的临时容器，清掉。
    document.getElementById(id)?.remove()
  }
}

/** 把任务排进串行队列（前一个画完再画下一个）。 */
function enqueue(task: () => Promise<SvgResult>): Promise<SvgResult> {
  const next = queue.then(task, task)
  queue = next.catch(() => undefined)
  return next
}

/**
 * 一个 mermaid 围栏。
 *
 * 两态共用同一份外层骨架：还在画（或画失败）时铺源码，画好了换成 SVG 并把源码收进
 * 「查看源码」。切换时容器宽度不变，高度按内容走——不必为两种状态各写一套布局。
 */
export function MermaidView({ code, streaming = false }: { code: string; streaming?: boolean }): JSX.Element {
  const [theme, setTheme] = useState<Theme>(themeOf)
  const [result, setResult] = useState<SvgResult | null>(() => CACHE.get(cacheKey(code, themeOf())) ?? null)
  const [showSource, setShowSource] = useState(false)

  // 主题变了要重画：mermaid 的配色在渲染时写进 SVG，CSS 改不动。
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => setTheme(themeOf()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      observer.disconnect()
    }
  }, [])

  useEffect(() => {
    // 流式中（F-48 B2-8）：未定稿的围栏停顿 350ms 不代表写完了，画半截会闪「画不出来」。
    // 流式期间不画、不进入失败态，只显示 pending/源码；等定稿（streaming=false）再画。
    if (streaming) {
      setResult(null)
      return undefined
    }
    const key = cacheKey(code, theme)
    const hit = CACHE.get(key)
    if (hit !== undefined) {
      setResult(hit)
      return
    }
    let on = true
    // 每次 code 变化都把计时器往后推：实时尾块会一直推，落定才画一次。
    const timer = window.setTimeout(() => {
      void enqueue(() => draw(code, theme)).then((value) => {
        if (!on) return
        putResult(key, value)
        setResult(value)
      })
    }, DRAW_IDLE_MS)
    return () => {
      on = false
      window.clearTimeout(timer)
    }
  }, [code, theme, streaming])

  if (streaming || result === null) {
    // 还没画出来：先把源码铺上，让读者有东西看，同时给一句「正在画」。
    return (
      <div className="md-mermaid md-mermaid--pending">
        <p className="md-mermaid-note">{t('primitives.mermaid.pending')}</p>
        <pre className="md-mermaid-source">{code}</pre>
      </div>
    )
  }

  if (result.svg === null) {
    return (
      <div className="md-mermaid">
        <div className="md-mermaid-head">
          <span className="md-mermaid-lang">mermaid</span>
          <span className="md-mermaid-note">{t('primitives.mermaid.failed')}</span>
        </div>
        <pre className="md-mermaid-source">{code}</pre>
      </div>
    )
  }

  return (
    <div className="md-mermaid">
      <div className="md-mermaid-head">
        <span className="md-mermaid-lang">mermaid</span>
        <button
          type="button"
          className="md-mermaid-toggle"
          aria-pressed={showSource}
          title={showSource ? t('primitives.mermaid.hideSource') : t('primitives.mermaid.showSource')}
          onClick={() => setShowSource((on) => !on)}
        >
          {showSource ? t('primitives.mermaid.hideSource') : t('primitives.mermaid.showSource')}
        </button>
      </div>
      <div className="md-mermaid-body" dangerouslySetInnerHTML={{ __html: result.svg }} />
      {showSource ? <pre className="md-mermaid-source">{code}</pre> : null}
    </div>
  )
}
