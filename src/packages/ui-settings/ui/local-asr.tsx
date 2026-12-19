/**
 * 设置 → 语音输入 → 本地语音识别（宿主分区 `local-asr` 声明 `parent: 'voice'`）：
 * SenseVoiceSmall 模型的状态、下载进度与安装 / 取消。
 *
 * 数据走三个宿主方法：`localAsrStatus`（每 500ms 轮询）、`localAsrPrepare`（后台开始下载）、
 * `localAsrCancel`。面板只负责画状态与按钮；下载、校验、子进程回收都在宿主插件里。
 *
 * @module dsc-ui-shell/plugins/settings/local-asr
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { createT, getHostNative, useHostChannel, type LocalAsrStatusView, type SettingsMutation } from '@dsc/ui'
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

/** 本地语音识别设置面板（`SettingsSectionSpec.custom`，嵌入语音输入页末尾）。 */
export function LocalAsrPanel(): ReactNode {
  const channel = useHostChannel()
  const [status, setStatus] = useState<LocalAsrStatusView | null>(null)
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [modelDirDraft, setModelDirDraft] = useState<string | null>(null)
  const [vadPathDraft, setVadPathDraft] = useState<string | null>(null)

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

  /** 保存模型缓存目录 / VAD 文件路径；空串由宿主解释为恢复默认路径。 */
  const savePath = (
    key: 'modelDirectory' | 'vadModelPath',
    raw: string,
    current: string,
  ): void => {
    if (busy) return
    const value = raw.trim()
    const resetDraft = (): void => {
      if (key === 'modelDirectory') setModelDirDraft(null)
      else setVadPathDraft(null)
    }
    if (value === current) {
      resetDraft()
      return
    }
    setNote(null)
    setBusy(true)
    void (async () => {
      try {
        const result = await channel.invoke<SettingsMutation>('setSettingValue', ['local-asr', key, value])
        if (!result.ok) {
          setNote({
            tone: 'error',
            text: t('localAsr.opFailed', { message: result.error ?? t('localAsr.unknownReason') }),
          })
          return
        }
        const next = await channel.invoke<LocalAsrStatusView>('localAsrStatus')
        setStatus(next)
        resetDraft()
        setNote({ tone: 'ok', text: t('localAsr.pathSaved') })
      } catch (error: unknown) {
        setNote({ tone: 'error', text: t('localAsr.opFailed', { message: humanErrorText(error).text }) })
      } finally {
        setBusy(false)
      }
    })()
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
  const pickPath = (key: 'modelDirectory' | 'vadModelPath', mode: 'file' | 'directory'): void => {
    if (busy) return
    const native = getHostNative()
    if (!native.available) {
      setNote({ tone: 'error', text: t('settings.ui.pickPathNoBridge') })
      return
    }
    const picking =
      mode === 'directory' ? native.invoke<string>('pickDirectory') : native.invoke<string>('pickFile')
    void picking
      .then((picked) => {
        if (typeof picked !== 'string' || picked === '') return
        if (key === 'modelDirectory') setModelDirDraft(picked)
        else setVadPathDraft(picked)
        savePath(key, picked, key === 'modelDirectory' ? status.modelDir : status.vadPath ?? '')
      })
      .catch((error: unknown) => {
        setNote({ tone: 'error', text: t('settings.ui.pickPathFailed', { message: humanErrorText(error).text }) })
      })
  }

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
        <div
          className="setting-control local-asr-actions"
          style={{ alignItems: 'center', flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}
        >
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
          <div className="setting-label">{t('localAsr.modelDir.label')}</div>
          <div className="setting-help">{t('localAsr.modelDir.help')}</div>
        </div>
        <div
          className="setting-control"
          style={{ alignItems: 'center', flexDirection: 'row', gap: 6 }}
        >
          <input
            className="setting-input mono"
            style={{ flex: '1 1 auto', minWidth: 0 }}
            aria-label={t('localAsr.modelDir.label')}
            value={modelDirDraft ?? status.modelDir}
            disabled={preparing || !status.pluginRunning}
            onChange={(event) => {
              setModelDirDraft(event.target.value)
            }}
            onBlur={() => {
              savePath('modelDirectory', modelDirDraft ?? status.modelDir, status.modelDir)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <button
            type="button"
            className="btn-ghost"
            disabled={preparing || busy || !status.pluginRunning}
            onClick={() => {
              pickPath('modelDirectory', 'directory')
            }}
          >
            {t('settings.ui.chooseDirectory')}
          </button>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-text">
          <div className="setting-label">{t('localAsr.vadPath.label')}</div>
          <div className="setting-help">{t('localAsr.vadPath.help')}</div>
        </div>
        <div
          className="setting-control"
          style={{ alignItems: 'center', flexDirection: 'row', gap: 6 }}
        >
          <input
            className="setting-input mono"
            style={{ flex: '1 1 auto', minWidth: 0 }}
            aria-label={t('localAsr.vadPath.label')}
            value={vadPathDraft ?? status.vadPath ?? ''}
            disabled={preparing || !status.pluginRunning}
            onChange={(event) => {
              setVadPathDraft(event.target.value)
            }}
            onBlur={() => {
              savePath('vadModelPath', vadPathDraft ?? status.vadPath ?? '', status.vadPath ?? '')
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
          <button
            type="button"
            className="btn-ghost"
            disabled={preparing || busy || !status.pluginRunning}
            onClick={() => {
              pickPath('vadModelPath', 'file')
            }}
          >
            {t('settings.ui.chooseFile')}
          </button>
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
