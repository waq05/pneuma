/**
 * 内置界面单元：实时看屏（侧栏一行入口 + 主区整页）。
 *
 * 页面本身不持有会话状态：连续采集、叠加层绘制、日志与待确认动作都在模块级
 * `liveController` 里（切页不中断会话），这里只订阅它的状态并画控件。
 *
 * @module pneuma/ui-live/ui/ui.tsx
 */
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import {
  IconActivity,
  IconStop,
  SIDEBAR_USER_ACTION_SLOT,
  defineUiPlugin,
  getHostNative,
  setShellPage,
  useHostChannel,
  useShellPage,
} from '@dsc/ui'
import { liveController, type LiveUiState } from './controller'
import { t } from './i18n'
import { describeLiveAction, formatBytes } from './protocol'

/** 这一页在 page-state 里的 id（侧栏入口与页条目约定同一个值）。 */
const PAGE = 'live'

const CARD_STYLE: CSSProperties = {
  border: '1px solid var(--dsc-stroke-primary, rgba(127,127,127,0.25))',
  borderRadius: 12,
  background: 'var(--dsc-bg-card, transparent)',
  padding: 14,
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
  minWidth: 0,
}

const ROW_STYLE: CSSProperties = {
  display: 'flex',
  gap: 8,
  alignItems: 'center',
  flexWrap: 'wrap',
}

const SECTION_TITLE_STYLE: CSSProperties = {
  fontSize: 'var(--dsc-fs-label, 12px)',
  fontWeight: 600,
  color: 'var(--dsc-text-secondary, var(--dsc-text-primary))',
  letterSpacing: '0.02em',
}

const MUTED_STYLE: CSSProperties = {
  color: 'var(--dsc-text-tertiary, var(--dsc-text-secondary))',
  fontSize: 'var(--dsc-fs-caption, 12px)',
  lineHeight: 1.5,
}

const PREVIEW_WRAP_STYLE: CSSProperties = {
  position: 'relative',
  width: '100%',
  aspectRatio: '16 / 9',
  background: '#000000',
  borderRadius: 10,
  overflow: 'hidden',
  border: '1px solid var(--dsc-stroke-primary, rgba(127,127,127,0.25))',
}

const PREVIEW_CANVAS_STYLE: CSSProperties = {
  width: '100%',
  height: '100%',
  display: 'block',
}

const PREVIEW_EMPTY_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
  textAlign: 'center',
  color: 'rgba(255,255,255,0.62)',
  fontSize: 'var(--dsc-fs-caption, 12px)',
}

const PHASE_COLOR: Record<LiveUiState['phase'], string> = {
  idle: 'var(--dsc-text-tertiary, var(--dsc-text-secondary))',
  starting: 'var(--dsc-yellow, #e0a800)',
  active: 'var(--dsc-green, #2da44e)',
  stopping: 'var(--dsc-yellow, #e0a800)',
}

const ROLE_COLOR: Record<string, string> = {
  user: 'var(--dsc-accent)',
  assistant: 'var(--dsc-text-primary)',
  system: 'var(--dsc-text-tertiary, var(--dsc-text-secondary))',
  action: 'var(--dsc-cyan, #1f9dcf)',
  blocked: 'var(--dsc-red, #d1242f)',
}

function phaseLabel(phase: LiveUiState['phase']): string {
  if (phase === 'starting') return t('status.starting')
  if (phase === 'active') return t('status.active')
  if (phase === 'stopping') return t('status.stopping')
  return t('status.idle')
}

function roleLabel(role: string): string {
  if (role === 'user') return t('log.user')
  if (role === 'assistant') return t('log.assistant')
  if (role === 'action') return t('log.action')
  if (role === 'blocked') return t('log.blocked')
  return t('log.system')
}

export default defineUiPlugin({
  name: t('plugin.name'),
  apply(ui) {
    liveController.configure((method, args) => ui.runtime.invoke(method, args))
    const native = getHostNative()
    const offStop = native.on('live-stop-requested', () => {
      void liveController.stop()
    })
    ui.slots.register(SIDEBAR_USER_ACTION_SLOT, { id: 'live.entry', order: 10 }, EntryRow)
    ui.slots.register('shell.page', { id: 'live.page', order: 40 }, Page)
    return () => {
      offStop()
      liveController.dispose()
    }
  },
})

/** 侧栏用户条右侧的小按钮（ZCode 式图标键）：点一下打开实时看屏页；会话进行中亮 LIVE 点。 */
function EntryRow(): ReactNode {
  const page = useShellPage()
  const state = useSyncExternalStore(liveController.subscribe, liveController.getState, liveController.getState)
  const live = state.phase === 'active' || state.phase === 'starting' || state.capture.active
  return (
    <button
      type="button"
      className={`sidebar-user-action${page === PAGE ? ' on' : ''}${live ? ' live' : ''}`}
      aria-pressed={page === PAGE}
      aria-label={t('entry')}
      title={t('entry')}
      onClick={() => {
        setShellPage(page === PAGE ? null : PAGE)
      }}
    >
      <IconActivity size={16} />
      {live ? <span className="sidebar-user-action-badge is-dot" aria-label={t('entry.badge')} /> : null}
    </button>
  )
}

/** 页条目：只有当前页是自己时才渲染。 */
function Page(): ReactNode {
  const page = useShellPage()
  return page === PAGE ? <LivePage /> : null
}

function LivePage(): ReactNode {
  const channel = useHostChannel()
  const state = useSyncExternalStore(liveController.subscribe, liveController.getState, liveController.getState)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [instruction, setInstruction] = useState('')
  const nativeAvailable = getHostNative().available
  const active = state.phase === 'active'
  const busy = state.busy
  const starting = state.phase === 'starting'
  const stopping = state.phase === 'stopping'
  const host = state.host
  const display = state.display

  useEffect(() => {
    liveController.bindTransport(<T = unknown,>(method: string, args?: unknown[], options?: { timeoutMs?: number }) =>
      channel.invoke<T>(method, args, options),
    )
  }, [channel])

  useEffect(() => {
    liveController.setPreviewCanvas(canvasRef.current)
    return () => {
      liveController.setPreviewCanvas(null)
    }
  }, [])

  const submit = (observe: boolean): void => {
    if (busy || !active) return
    const text = instruction
    if (!observe) setInstruction('')
    void liveController.send(text, observe)
  }

  const allowText =
    host === null || host.allowlist.length === 0
      ? t('status.allowlistNone')
      : t('status.allowlist', { list: host.allowlist.join(', ') })
  const koffiState =
    host === null
      ? '—'
      : host.koffi.available
        ? t('koffi.ok')
        : t('koffi.bad', { problem: host.koffi.problem ?? '?' })
  const pending = state.pending

  return (
    <div className="plugins">
      <div className="plugins-inner">
        <div className="plugins-head">
          <div>
            <h1>{t('page.title')}</h1>
            <p>{t('page.lead')}</p>
          </div>
          <div style={ROW_STYLE}>
            <span style={{ ...MUTED_STYLE, color: PHASE_COLOR[state.phase] }}>{phaseLabel(state.phase)}</span>
            {state.phase === 'idle' ? (
              <button
                type="button"
                className="btn-primary"
                disabled={!nativeAvailable || starting}
                onClick={() => {
                  void liveController.start()
                }}
              >
                {t('start.button')}
              </button>
            ) : state.phase === 'active' ? (
              <button
                type="button"
                className="btn-ghost"
                disabled={stopping}
                onClick={() => {
                  void liveController.stop()
                }}
              >
                <IconStop size={14} /> {t('stop.button')}
              </button>
            ) : (
              <button type="button" className="btn-ghost" disabled>
                {starting ? t('start.starting') : t('stop.stopping')}
              </button>
            )}
          </div>
        </div>

        {!nativeAvailable ? (
          <div className="settings-note error" role="status">
            {t('page.nativeMissing')}
          </div>
        ) : null}

        {nativeAvailable && state.pluginMissing ? (
          <div className="settings-note error" role="status">
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>{t('page.pluginMissing')}</span>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  void liveController.refreshStatus()
                }}
              >
                {t('status.refresh')}
              </button>
            </div>
          </div>
        ) : null}

        {state.error !== '' ? (
          <div className="settings-note error" role="alert">
            {state.error}
          </div>
        ) : null}

        {nativeAvailable ? (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
              gap: 14,
              alignItems: 'start',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
              <div style={CARD_STYLE}>
                <div style={SECTION_TITLE_STYLE}>{t('preview.title')}</div>
                <div style={PREVIEW_WRAP_STYLE}>
                  <canvas ref={canvasRef} width={640} height={360} style={PREVIEW_CANVAS_STYLE} />
                  {!state.capture.active ? <div style={PREVIEW_EMPTY_STYLE}>{t('preview.idle')}</div> : null}
                </div>
              </div>

              <div style={CARD_STYLE}>
                <div style={SECTION_TITLE_STYLE}>{t('capture.title')}</div>
                {state.capture.active ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={ROW_STYLE}>
                      <span>{t('capture.resolution', { width: state.capture.width, height: state.capture.height })}</span>
                      <span style={MUTED_STYLE}>{t('capture.fps', { fps: state.capture.fps })}</span>
                    </div>
                    <div style={MUTED_STYLE}>
                      {t('capture.codec', { codec: state.capture.codec === '' ? '—' : state.capture.codec })}
                      {' · '}
                      {t('capture.frames', {
                        frames: state.capture.encodedFrames,
                        bytes: formatBytes(state.capture.encodedBytes),
                      })}
                    </div>
                    {state.capture.encoderError !== '' ? (
                      <div style={{ ...MUTED_STYLE, color: 'var(--dsc-yellow, #e0a800)' }}>
                        {t('capture.encoderError', { error: state.capture.encoderError })}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div style={MUTED_STYLE}>{t('capture.idle')}</div>
                )}
              </div>

              <div style={CARD_STYLE}>
                <div style={SECTION_TITLE_STYLE}>{t('status.planner', { planner: host?.planner ?? '—', provider: host?.provider || '—', model: host?.model || '—' })}</div>
                {host !== null && !host.configured ? (
                  <div style={{ ...MUTED_STYLE, color: 'var(--dsc-red, #d1242f)' }}>
                    {t('status.unconfigured', { problem: host.problem ?? '?' })}
                  </div>
                ) : null}
                <div style={MUTED_STYLE}>{allowText}</div>
                <div style={MUTED_STYLE}>{t('status.koffi', { state: koffiState })}</div>
                {host !== null ? (
                  <div style={MUTED_STYLE}>
                    {t('status.actions', { executed: host.actionsExecuted })}
                  </div>
                ) : null}
                {display !== null ? (
                  <div style={MUTED_STYLE}>{t('status.shortcut', { shortcut: display.stopShortcut })}</div>
                ) : null}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 }}>
              {pending !== null ? (
                <div style={{ ...CARD_STYLE, borderColor: 'var(--dsc-yellow, #e0a800)' }}>
                  <div style={SECTION_TITLE_STYLE}>{t('confirm.title')}</div>
                  <div>{t('confirm.reason', { reason: pending.reason })}</div>
                  <div style={MUTED_STYLE}>{t('confirm.actionsTitle')}</div>
                  <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {pending.actions.map((action, index) => (
                      <li key={index}>{describeLiveAction(action, t)}</li>
                    ))}
                  </ul>
                  <div style={ROW_STYLE}>
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy}
                      onClick={() => {
                        void liveController.confirm(true)
                      }}
                    >
                      {busy ? t('confirm.approving') : t('confirm.approve')}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busy}
                      onClick={() => {
                        void liveController.confirm(false)
                      }}
                    >
                      {t('confirm.reject')}
                    </button>
                  </div>
                </div>
              ) : null}

              <div style={CARD_STYLE}>
                <textarea
                  className="setting-input"
                  style={{ minHeight: 78, resize: 'vertical', lineHeight: 1.5 }}
                  placeholder={active ? t('composer.placeholder') : t('error.notActive')}
                  value={instruction}
                  disabled={!active || busy}
                  onChange={(event) => setInstruction(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      submit(false)
                    }
                  }}
                />
                <div style={ROW_STYLE}>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={!active || busy || instruction.trim() === ''}
                    onClick={() => submit(false)}
                  >
                    {busy ? t('composer.sending') : t('composer.send')}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={!active || busy}
                    onClick={() => submit(true)}
                  >
                    {t('composer.observe')}
                  </button>
                </div>
                <div style={MUTED_STYLE}>{t('composer.hint')}</div>
              </div>

              <div style={CARD_STYLE}>
                <div style={SECTION_TITLE_STYLE}>{t('log.title')}</div>
                {state.log.length === 0 ? (
                  <div style={MUTED_STYLE}>{t('log.empty')}</div>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      maxHeight: 280,
                      overflowY: 'auto',
                      paddingRight: 4,
                    }}
                  >
                    {state.log.map((entry) => (
                      <div key={entry.id} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                        <span
                          style={{
                            flex: '0 0 auto',
                            minWidth: 34,
                            fontSize: 'var(--dsc-fs-caption, 12px)',
                            fontWeight: 600,
                            color: ROLE_COLOR[entry.role] ?? 'var(--dsc-text-secondary)',
                          }}
                        >
                          {roleLabel(entry.role)}
                        </span>
                        <span
                          style={{
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            lineHeight: 1.45,
                          }}
                        >
                          {entry.text}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : null}

        <div style={{ ...MUTED_STYLE, marginTop: 12 }}>{t('note.settings')}</div>
      </div>
    </div>
  )
}
