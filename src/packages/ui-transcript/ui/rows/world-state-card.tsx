/**
 * 会话状态卡（world-state 的独立折叠卡）：一行读数 + 展开后逐段列出这一批更新了哪些段、
 * 是全量 / 替换 / 撤销、各多少字。
 *
 * 为什么单独一张卡而不是一行系统通知：状态更新是模型可见上下文的一部分（指令、技能、
 * 模型、环境、模式、沙箱、权限、目标、角色设定），和「系统提示 / 上下文注入」一样属于
 * 请求侧账单；收起时只占一行，点开才把段清单摊开，既不糊屏也不丢审计信息。
 *
 * 正文不画（正文本来就在会话日志的 `context` 记录里，条目只带摘要与前 200 字预览）；
 * 折叠态走 `useFoldState`，存档键由调用方给（`会话id:行的稳定身份`）。
 *
 * @module dsc-ui-shell/plugins/transcript/rows/world-state-card
 */
import type { ReactNode } from 'react'
import { IconChevronDown, createT, type TranscriptEntry } from '@dsc/ui'
import { useFoldState } from '../fold-hook'
// 本包自己的中英对照：`locale/ui.zh.json` 是语义真源（中文原文），`ui.en.json` 是译本。
import zh from '../../locale/ui.zh.json'
import en from '../../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/** 一批状态更新的摘要（从条目上就地取，不另开契约类型）。 */
export type WorldStateEntryView = Extract<TranscriptEntry, { kind: 'world-state' }>['state']

/** 千位以上折算 K（与系统提示卡同一个读数口径）。 */
function formatChars(chars: number): string {
  if (!Number.isFinite(chars) || chars <= 0) return '0'
  if (chars < 1000) return String(Math.round(chars))
  const kilo = Math.round(chars / 100) / 10
  return Number.isInteger(kilo) ? `${String(kilo)}K` : `${kilo.toFixed(1)}K`
}

/** 这一段的动作文案（全量 / 替换 / 撤销）。 */
function actionText(action: WorldStateEntryView['sections'][number]['action']): string {
  if (action === 'full') return t('transcript.worldState.action.full')
  if (action === 'revoke') return t('transcript.worldState.action.revoke')
  return t('transcript.worldState.action.replace')
}

/**
 * 会话状态卡。
 *
 * @param props.state - 这一批状态更新的摘要（段清单 + 总字数）
 * @param props.storeKey - 展开态的存档键；不传就只活在本次挂载里
 */
export function WorldStateCard({
  state,
  storeKey,
}: {
  state: WorldStateEntryView
  storeKey?: string
}): ReactNode {
  // 钩子先调、空清单后判：React 要求挂载期内钩子顺序稳定。
  const [open, setOpen] = useFoldState(storeKey, false)
  if (state.sections.length === 0) return null
  const toggle = (): void => {
    setOpen(!open)
  }
  return (
    <div className="entry-state" data-state-sections={state.sections.length} data-open={open ? '1' : undefined}>
      <div
        className="entry-state-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        title={open ? t('transcript.worldState.collapseTip') : t('transcript.worldState.expandTip')}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          // 空格按在 div 上默认会滚页面，先挡掉再自己处理（与系统提示卡同款）。
          event.preventDefault()
          toggle()
        }}
      >
        <span className="entry-state-glyph" aria-hidden="true">
          ◈
        </span>
        <span className="entry-state-label">{t('transcript.worldState.label')}</span>
        <span className="entry-state-dot" aria-hidden="true" />
        <span className="entry-state-meta">
          {t('transcript.worldState.sections', { count: state.sections.length })}
        </span>
        <span className="entry-state-dot" aria-hidden="true" />
        <span className="entry-state-meta">
          {t('transcript.worldState.chars', { chars: formatChars(state.chars) })}
        </span>
        <IconChevronDown size={11} className="entry-state-chevron" />
      </div>
      {open ? (
        <div className="entry-state-body">
          <div className="entry-state-table">
            <div className="entry-state-tr entry-state-head-row">
              <span className="entry-state-head-cell">{t('transcript.worldState.headId')}</span>
              <span className="entry-state-head-cell">{t('transcript.worldState.headAction')}</span>
              <span className="entry-state-head-cell entry-state-num">{t('transcript.worldState.headChars')}</span>
            </div>
            {state.sections.map((section, index) => {
              const preview = section.preview === undefined ? '' : section.preview.replace(/\s+/g, ' ').trim()
              return (
                <div
                  className="entry-state-tr"
                  key={`${section.id}:${String(index)}`}
                  title={preview === '' ? undefined : section.preview}
                  aria-label={
                    preview === ''
                      ? undefined
                      : `${section.id} ${actionText(section.action)} ${preview}`
                  }
                >
                  <span className="entry-state-id">{section.id}</span>
                  <span className={`entry-state-action entry-state-action-${section.action}`}>
                    {actionText(section.action)}
                  </span>
                  <span className="entry-state-num">
                    {t('transcript.worldState.chars', { chars: formatChars(section.chars) })}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
