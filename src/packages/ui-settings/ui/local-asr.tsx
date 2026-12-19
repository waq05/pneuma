/**
 * 设置 → 本地语音识别：SenseVoiceSmall 模型的状态、下载进度与安装 / 取消。
 *
 * 数据走三个宿主方法：`localAsrStatus`（每 500ms 轮询）、`localAsrPrepare`（后台开始下载）、
 * `localAsrCancel`。面板只负责画状态与按钮；下载、校验、子进程回收都在宿主插件里。
 *
 * @module dsc-ui-shell/plugins/settings/local-asr
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { createT, useHostChannel, type LocalAsrStatusView } from '@dsc/ui'
import { errText as text, humanErrorText } from '@dsc/ui-primitives'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 轮询间隔：下载进度每 100ms 上报，面板 500ms 取一次足够顺滑又不会压垮界面通道。 */
const POLL_MS = 500

/** 把状态机翻成一句给用户看的话。 */
function phaseText(status: LocalAsrStatusView): string {
  switch (status.phase) {
    case 'ready':
    case 'standby':
      return t('localAsr.state.ready')
    case 'checking':
      return t('localAsr.state.checking')
    case 'downloading':
      return t('localAsr.state.downloading', { resource: status.resource ?? '' })
    case 'verifying':
      return t('localAsr.state.verifying')
    case 'loading':
      return t('localAsr.state.loading')
    case 'cancelled':
      return t('localAsr.state.cancelled')
    case 'failed':
      return t('localAsr.state.failed')
    default:
      return t('localAsr.state.unprepared')
  }
}

function fmtBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return '—'
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${String(Math.round(value))} B`
}

/** 本地语音识别设置面板（`SettingsSectionSpec.custom` 的结构化页面）。 */
export function LocalAsrPanel(): ReactNode {
  const channel = useHostChannel()
  const [status, setStatus] = useState<LocalAsrStatusView | null>(null)
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback((): void => {
    void channel
      .invoke<LocalAsrStatusView>('localAsrStatus')
      .then((next) => {
        setStatus(next)
      })
      .catch((error: unknown) => {
        setNote({ tone: 'error', text: t('localAsr.loadFailed', { message: humanErrorText(error).text }) })
      })
  }, [channel])

  useEffect(() => {
    let alive = true
    const tick = (): void => {
      void channel
        .invoke<LocalAsrStatusView>('localAsrStatus')
        .then((next) => {
          if (alive) setStatus(next)
        })
        .catch((error: unknown) => {
          if (alive) {
            setNote({ tone: 'error', text: t('localAsr.loadFailed', { message: humanErrorText(error).text }) })
          }
        })
    }
    tick()
    const timer = window.setInterval(tick, POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [channel])

  const startPrepare = (): void => {
    setNote(null)
    setBusy(true)
    void channel
      .invoke<LocalAsrStatusView>('localAsrPrepare', [])
      .then((next) => {
        setStatus(next)
        setNote({ tone: 'ok', text: t('localAsr.started') })
      })
      .catch((error: unknown) => {
        setNote({ tone: 'error', text: t('localAsr.opFailed', { message: humanErrorText(error).text }) })
      })
      .finally(() => {
        setBusy(false)
      })
  }

  const cancelPrepare = (): void => {
    setNote(null)
    setBusy(true)
    void channel
      .invoke<LocalAsrStatusView>('localAsrCancel', [])
      .then((next) => {
        setStatus(next)
        setNote({ tone: 'ok', text: t('localAsr.cancelledNote') })
      })
      .catch((error: unknown) => {
        setNote({ tone: 'error', text: t('localAsr.opFailed', { message: humanErrorText(error).text }) })
      })
      .finally(() => {
        setBusy(false)
      })
  }

  if (status === null) {
    return (
      <div className="settings-fields settings-card local-asr">
        <div className="settings-empty">{t('localAsr.loading')}</div>
      </div>
    )
  }

  const preparing = status.preparing
  const ready = status.ready
  const percent = status.percent
  const showProgress = preparing && percent !== undefined

  return (
    <div className="settings-fields settings-card local-asr">
      {note === null ? null : (
        <div className={`settings-note${note.tone === 'error' ? ' error' : ''}`}>{note.text}</div>
      )}
      {status.pluginRunning ? null : (
        <div className="settings-note error">
          {t('localAsr.pluginMissing', { problem: status.problem ?? t('localAsr.unknownReason') })}
        </div>
      )}

      <div className="setting-row">
        <div className="setting-text">
          <div className="setting-label">{t('localAsr.status.label')}</div>
          <div className="setting-help">{phaseText(status)}</div>
          {status.problem === undefined || status.problem === '' ? null : (
            <div className="setting-help">{t('localAsr.problem', { problem: status.problem })}</div>
          )}
        </div>
        <div className="setting-control local-asr-actions">
          {preparing ? (
            <button
              type="button"
              className="btn-ghost"
              disabled={busy || !status.pluginRunning}
              onClick={() => {
                cancelPrepare()
              }}
            >
              {t('localAsr.cancel')}
            </button>
          ) : ready ? null : (
            <button
              type="button"
              className="btn-primary"
              disabled={busy || !status.pluginRunning}
              onClick={() => {
                startPrepare()
              }}
            >
              {t('localAsr.download')}
            </button>
          )}
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              setNote(null)
              load()
            }}
          >
            {t('localAsr.refresh')}
          </button>
        </div>
      </div>

      {showProgress ? (
        <div className="setting-row">
          <div className="setting-text">
            <div className="setting-label">
              {t('localAsr.progress.label', { percent: String(percent ?? 0) })}
            </div>
            <div className="setting-help">
              {t('localAsr.progress.detail', {
                completed: fmtBytes(status.completedBytes),
                total: fmtBytes(status.totalBytes),
              })}
            </div>
          </div>
          <div className="setting-control">
            <progress value={percent ?? 0} max={100} aria-label={t('localAsr.progress.aria')} />
          </div>
        </div>
      ) : null}

      <div className="setting-row">
        <div className="setting-text">
          <div className="setting-label">{t('localAsr.what.label')}</div>
          <div className="setting-help">{t('localAsr.what.help')}</div>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-text">
          <div className="setting-label">{t('localAsr.modelDir.label')}</div>
          <div className="setting-help">{status.modelDir}</div>
        </div>
      </div>

      {status.vadPath === undefined ? null : (
        <div className="setting-row">
          <div className="setting-text">
            <div className="setting-label">{t('localAsr.vadPath.label')}</div>
            <div className="setting-help">{status.vadPath}</div>
          </div>
        </div>
      )}

      <div className="setting-row">
        <div className="setting-text">
          <div className="setting-label">{t('localAsr.sources.label')}</div>
          <div className="setting-help">
            {status.downloadSources.length === 0
              ? t('localAsr.sources.none')
              : status.downloadSources.join(' · ')}
          </div>
          <div className="setting-help">{t('localAsr.sources.help')}</div>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-text">
          <div className="setting-label">{t('localAsr.languages.label')}</div>
          <div className="setting-help">{status.languages.join(' / ')}</div>
        </div>
      </div>
    </div>
  )
}
