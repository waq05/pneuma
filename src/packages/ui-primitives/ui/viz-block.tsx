/**
 * 正文里的 ```` ```viz ```` 围栏：把模型写的 JSON 解析成一张可视化卡。
 *
 * 为什么正文围栏是主要入口、工具卡是第二种：讲解时模型写的是一段话加一张图，如果非要先调
 * 一次工具再说话，会话里会多出一张「画图」工具卡，读者要跨两条消息才能把图和结论对上。
 * 围栏里的 JSON 跟着正文一起落盘，刷新、重放、翻历史都在。
 *
 * 解析规则与工具卡完全同一份：`vizCardOfValue`（`viz-model.ts`）。围栏里写的是卡片体本身，
 * 不必再包一层 `presentation.result`。
 *
 * 流式处理与 mermaid 围栏同一条思路：每来一行就解析一次既浪费又会闪「没读懂」，所以每次
 * `json` 变化重置一个 250ms 的计时器，停稳再解析；解析失败就把原文铺出来，绝不空白。
 *
 * @module dsc-ui-shell/ui-primitives/viz-block
 */
import { useEffect, useState, type JSX } from 'react'
import { createT } from '@dsc/ui-core'
import type { VizCardView } from '../../../contract.js'
import { VizCard } from './viz-view'
import { vizCardOfValue } from './viz-model'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** 等这段 JSON 停顿多久再解析（毫秒）。 */
const PARSE_IDLE_MS = 250

/** 一次解析的结果：一张卡，或「这段不是合法数据」。 */
type Parsed = { card: VizCardView | null; failed: boolean }

/**
 * 解析一段 JSON 文本：`JSON.parse` 的错与形状校验的错都归到「没读懂」。
 * @param json - 围栏里的原文
 * @returns 卡片或失败标记
 */
function parse(json: string): Parsed {
  try {
    const outcome = vizCardOfValue(JSON.parse(json) as unknown)
    if (outcome.state === 'ok') return { card: outcome.value, failed: false }
  } catch {
    // JSON 本身不合法：与形状不合格同一种处理（铺源码 + 一句说明）。
  }
  return { card: null, failed: true }
}

/**
 * 一个 `viz` 围栏。
 *
 * @param json - 围栏内容（模型写的 JSON）
 */
export function VizBlock({ json, streaming = false }: { json: string; streaming?: boolean }): JSX.Element {
  const [parsed, setParsed] = useState<Parsed | null>(null)

  useEffect(() => {
    // 流式中（F-48 B2-8）：围栏还没定稿，停顿 250ms 不代表模型写完了——半截 JSON
    // 解析失败会闪「没读懂」。流式期间只显示 pending/源码，等这一行定稿再解析。
    if (streaming) {
      setParsed(null)
      return undefined
    }
    // 停顿后再解析：已定稿的块不会变；历史/定稿首帧同样等这一拍。
    const timer = window.setTimeout(() => {
      setParsed(parse(json))
    }, PARSE_IDLE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [json, streaming])

  if (parsed === null) {
    return (
      <div className="md-viz md-viz--pending">
        <p className="md-viz-note">{t('primitives.viz.pending')}</p>
        <pre className="md-viz-source">{json}</pre>
      </div>
    )
  }
  if (parsed.card !== null) return <VizCard view={parsed.card} />
  return (
    <div className="md-viz">
      <p className="md-viz-note">{t('primitives.viz.invalid')}</p>
      <pre className="md-viz-source">{json}</pre>
    </div>
  )
}
