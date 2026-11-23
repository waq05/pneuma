import { useMemo, useState, type ReactNode } from 'react'
import { formatDuration, summarizeArgs } from '../lib/format.js'
import { mediaBadgeOf, mediaCallOf, mediaResultOf } from '../lib/media.js'
import type { ToolCallView, ToolStatus } from '../lib/types.js'
import { MediaCard } from './MediaCard.js'

/**
 * 工具卡：名称 + 状态，点开看参数与结果。
 *
 * 视觉刻意不放大色块：状态只体现在左侧小圆点与状态文字上，卡片主体就是描边 + 等宽字，
 * 这样一屏里十几张工具卡也不会把对话正文淹掉。
 *
 * 有媒体卡（`presentation` 认得出图片 / 视频生成物）时，媒体**不藏进展开体**：头行照旧
 * 保留（点开仍是参数与结果原文），媒体卡直接画在头行下面——手机上多点一下才能看到刚生成
 * 的图，本来就没必要。判据在 `lib/media.ts`，认不出就完全回落通用工具卡。
 */
export interface ToolCardProps {
  call: ToolCallView
}

const STATUS_LABEL: Record<ToolStatus, string> = {
  // 模型吐了工具名、参数还没到齐（对照 dsh 的 preparing 阶段）
  preparing: '准备中',
  running: '运行中',
  done: '完成',
  failed: '失败',
  rejected: '已拒绝',
}

export function ToolCard({ call }: ToolCardProps): ReactNode {
  const [open, setOpen] = useState(false)
  const summary = summarizeArgs(call.argsText)
  const duration = formatDuration(call.durationMs)
  const detail = call.resultText ?? ''
  // 卡片数据是跨版本过来的未知结构：判据全在 media.ts，认不出就返回 null，这里据此回落通用卡。
  const mediaCall = useMemo(() => mediaCallOf(call.presentation), [call.presentation])
  const mediaResult = useMemo(() => mediaResultOf(call.presentation), [call.presentation])
  const hasMediaCard = mediaCall !== null || mediaResult !== null
  const mediaBadge = mediaBadgeOf(mediaResult)
  const running = call.status === 'running' || call.status === 'preparing'

  return (
    <div className={`toolcard status-${call.status}`}>
      <button
        type="button"
        className="toolcard-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className="toolcard-dot" aria-hidden="true" />
        <span className="toolcard-name">{call.name}</span>
        <span className="toolcard-status">{STATUS_LABEL[call.status]}</span>
        {mediaBadge !== '' ? <span className="toolcard-badge">{mediaBadge}</span> : null}
        {!open && summary !== '' ? <span className="toolcard-summary">{summary}</span> : null}
        {duration !== '' ? <span className="toolcard-duration">{duration}</span> : null}
        <span className="toolcard-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
      </button>
      {/* 媒体卡在头行下面直接画：头行是「这是哪次调用」，媒体是「生成了什么」，两者都该一眼看到。 */}
      {hasMediaCard ? (
        <div className="toolcard-media">
          <MediaCard result={mediaResult} running={running} fallbackText={detail} />
        </div>
      ) : null}
      {open ? (
        <div className="toolcard-body">
          <div className="toolcard-section-label">参数</div>
          <pre className="toolcard-pre">{call.argsText.trim() === '' ? '（无参数）' : call.argsText}</pre>
          {detail.trim() !== '' ? (
            <>
              <div className="toolcard-section-label">结果</div>
              <pre className="toolcard-pre">{detail}</pre>
            </>
          ) : (
            <div className="toolcard-empty">
              {call.status === 'running' ? '还没有结果' : '没有结果文本'}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
