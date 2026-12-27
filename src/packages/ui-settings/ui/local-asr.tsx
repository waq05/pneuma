/**
 * 设置 → 语音输入 → 本地语音识别（宿主分区 `local-asr` 声明 `parent: 'voice'`）：
 * SenseVoiceSmall 模型的状态、下载进度与安装 / 取消。
 *
 * 数据走三个宿主方法：`localAsrStatus`（过渡态 500ms、稳定后退避到 3 秒轮询；页面不可见时暂停）、
 * `localAsrPrepare`（后台开始下载）、`localAsrCancel`。面板只负责画状态与按钮；下载、校验、
 * 子进程回收都在宿主插件里。
 *
 * @module dsc-ui-shell/plugins/settings/local-asr
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  createT,
  getHostNative,
  useHostChannel,
  type LocalAsrPhase,
  type LocalAsrStatusView,
  type SettingsMutation,
} from '@dsc/ui'
import { errText as text, humanErrorText } from '@dsc/ui-primitives'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 过渡态轮询间隔：下载进度每 100ms 上报，面板 500ms 取一次足够顺滑又不会压垮界面通道。 */
const POLL_ACTIVE_MS = 500
/** 稳定态（未下载 / 就绪 / 失败 / 已取消）轮询间隔：退避到 3 秒，只保底发现状态变化。 */
const POLL_IDLE_MS = 3000

/** 需要高频轮询的阶段：正在检查、下载、校验或加载模型。 */
const ACTIVE_PHASES: ReadonlySet<LocalAsrPhase> = new Set(['checking', 'downloading', 'verifying', 'loading'])

function isTransitional(status: LocalAsrStatusView | null): boolean {
  return status === null || status.preparing || ACTIVE_PHASES.has(status.phase)
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * 两次状态是否等价。
 *
 * `manager.status()` 每次返回新对象与新数组；内容没变就不 setState，避免稳定态轮询
 * 每拍都让整块面板重渲染。
 */
function sameStatus(left: LocalAsrStatusView | null, right: LocalAsrStatusView): boolean {
  if (left === null) return false
  return (
    left.pluginRunning === right.pluginRunning &&
    left.phase === right.phase &&
    left.ready === right.ready &&
    left.preparing === right.preparing &&
    left.step === right.step &&
    left.resource === right.resource &&
    left.completedBytes === right.completedBytes &&
    left.totalBytes === right.totalBytes &&
    left.percent === right.percent &&
    left.modelDir === right.modelDir &&
    left.modelPath === right.modelPath &&
    left.vadPath === right.vadPath &&
    left.problem === right.problem &&
    sameStringList(left.languages, right.languages) &&
    sameStringList(left.downloadSources, right.downloadSources)
  )
}

/** 语音输入页上方的本地识别信息行只看这两项；变了才通知父页重取分区。 */
function infoSignature(status: LocalAsrStatusView): string {
  return `${String(status.ready)}|${status.problem ?? ''}`
}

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

/**
 * 本地语音识别设置面板（`SettingsSectionSpec.custom`，嵌入语音输入页末尾）。
 *
 * @param onChanged - 状态里的就绪/失败信息变化时通知父页重取分区（上方语音输入页的
 *   「本地模型」信息行由宿主 `fields()` 现算，不重取会一直停在「模型未就绪」）。
 */
export function LocalAsrPanel({ onChanged }: { onChanged?: () => void } = {}): ReactNode {
  const channel = useHostChannel()
  const [status, setStatus] = useState<LocalAsrStatusView | null>(null)
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [modelDirDraft, setModelDirDraft] = useState<string | null>(null)
  const [vadPathDraft, setVadPathDraft] = useState<string | null>(null)
  /** 轮询调度读它判断过渡态/稳定态（不依赖闭包里的旧 status）。 */
  const latestStatus = useRef<LocalAsrStatusView | null>(null)
  /** 由轮询 effect 挂上：从稳定态切到过渡态（如点了下载）时立刻恢复高频轮询。 */
  const kickPoll = useRef<(() => void) | null>(null)
  const onChangedRef = useRef(onChanged)
  const lastInfoSignature = useRef<string | null>(null)

  useEffect(() => {
    onChangedRef.current = onChanged
  }, [onChanged])

  /**
   * 收下一次状态：内容没变不 setState；就绪/失败信息变了才通知父页重取分区。
   *
   * 第一次拿到状态时只在「已就绪或有失败原因」时通知一次（可能父页先取到了旧快照），
   * 其余情况等真正变化再通知，避免刚打开页面就额外重取一轮分区。
   */
  const applyStatus = useCallback((next: LocalAsrStatusView): void => {
    const previous = latestStatus.current
    latestStatus.current = next
    setStatus((current) => (sameStatus(current, next) ? current : next))
    // 从稳定态进入过渡态：把还在等待的慢轮询叫醒，立刻按新状态排下一拍。
    if (isTransitional(next) && !isTransitional(previous)) kickPoll.current?.()
    const signature = infoSignature(next)
    if (lastInfoSignature.current === signature) return
    const first = lastInfoSignature.current === null
    lastInfoSignature.current = signature
    if (first && !next.ready && next.problem === undefined) return
    onChangedRef.current?.()
  }, [])

  const load = useCallback((): void => {
    void channel
      .invoke<LocalAsrStatusView>('localAsrStatus')
      .then((next) => {
        applyStatus(next)
      })
      .catch((error: unknown) => {
        setNote({ tone: 'error', text: t('localAsr.loadFailed', { message: humanErrorText(error).text }) })
      })
  }, [channel, applyStatus])

  useEffect(() => {
    let alive = true
    let timer: number | null = null
    let inFlight = false

    function clearTimer(): void {
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
    }

    function schedule(): void {
      if (!alive || document.hidden) return
      clearTimer()
      // 过渡态 500ms 高频跟进度；稳定后退避到 3 秒，不再每 500ms 拉起一次整页重算。
      const delay = isTransitional(latestStatus.current) ? POLL_ACTIVE_MS : POLL_IDLE_MS
      timer = window.setTimeout(() => {
        timer = null
        tick()
      }, delay)
    }

    function tick(): void {
      if (!alive || document.hidden || inFlight) return
      inFlight = true
      void channel
        .invoke<LocalAsrStatusView>('localAsrStatus')
        .then((next) => {
          if (alive) applyStatus(next)
        })
        .catch((error: unknown) => {
          if (alive) {
            setNote({ tone: 'error', text: t('localAsr.loadFailed', { message: humanErrorText(error).text }) })
          }
        })
        .finally(() => {
          inFlight = false
          schedule()
        })
    }

    function onVisibilityChange(): void {
      if (document.hidden) {
        clearTimer()
        return
      }
      // 重新可见：立刻取一次，再按当前状态安排下一拍。
      clearTimer()
      tick()
    }

    kickPoll.current = onVisibilityChange
    tick()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      alive = false
      kickPoll.current = null
      clearTimer()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [channel, applyStatus])

  const startPrepare = (): void => {
    setNote(null)
    setBusy(true)
    void channel
      .invoke<LocalAsrStatusView>('localAsrPrepare', [])
      .then((next) => {
        applyStatus(next)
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
        applyStatus(next)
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
        applyStatus(next)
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
