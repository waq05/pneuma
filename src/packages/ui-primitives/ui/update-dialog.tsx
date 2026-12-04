/**
 * 更新弹窗（UpdateDialog）——「检查更新」与侧栏「更新」两个入口共用的那一张卡。
 *
 * ## 为什么要有这个弹窗
 *
 * 旧做法是：关于页点「检查更新」→ 页面底部冒一行说明 + 一颗「立即更新」→ 点下去
 * `installUpdate` 一条龙下载、起安装程序、退出应用。两处藏着：下载过程只有按钮文字里的
 * 百分比，下载完应用直接消失，用户既看不清进度，也没有「现在装还是稍后装」的选择。
 *
 * 这一份把整条链画成七个状态：
 *   - `checking`：正在问更新源；
 *   - `latest`：已是最新（照 dsh 那张「已是新版本 + 当前版本」的卡）；
 *   - `available`：有新版，给「立即更新」；挑不出安装器时给「打开发布页」；
 *   - `downloading`：进度条 + 百分比 + 已下/总量；
 *   - `ready`：下载完成，给「立即退出并安装」与「稍后安装」；
 *   - `installing`：已让主进程起安装程序，应用马上就退；
 *   - `error`：下载失败 / 安装失败 / 检查失败，给「重试」与（有发布页时）「打开发布页」。
 *
 * ## 下载与安装为什么要分两步
 *
 * 主进程把「下载」和「安装」拆成 `downloadUpdate` / `applyUpdate` 两条原生桥操作
 * （见 `desktop/electron/main/update.ts`）。合成一条的话，下载完没有停下来的时机，
 * 「稍后安装」这个选项根本存在不了；拆开之后「稍后安装」就是关弹窗——安装包留在
 * `userData/updates/` 里，下次打开弹窗直接是 `ready` 态。
 *
 * ## 边界
 *
 * 浏览器页签与远程页面没有原生桥：这里只画一句「回桌面版更新」，不假装能装。
 * 弹窗用 `createPortal` 挂到 `document.body`——设置面板那串祖先里有 `overflow: hidden`
 * 与 `backdrop-filter`，挂进面板会被它们裁掉（与 PairModal 同一理由）。
 *
 * @module dsc-ui-shell/ui-primitives/update-dialog
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { createT } from '@dsc/ui-core'
import { IconClose } from './icons'
import { useDialogFocus } from './dialog-focus'
import { useHostNative } from './native'
import { formatBytes } from './sizes'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui-core` 的 `createT`）。 */
const t = createT({ zh, en })

/** 主进程推上来的更新状态（形状与 `NATIVE_EVENTS` 的 `update-status` 一致）。 */
export interface UpdateStatusView {
  status: 'idle' | 'checking' | 'latest' | 'available' | 'error'
  /** 本地版本（界面画「当前版本 x」用）。 */
  current?: string
  /** 更新源上的最新版本号。 */
  version?: string
  /** 发布页地址（挑不出安装器时界面给一条出路）。 */
  pageUrl?: string
  /** 挑得出的安装器名字与大小。 */
  assetName?: string
  size?: number
  /** 安装包已经落在盘上（「稍后安装」之后再打开弹窗直接是「立即退出并安装」）。 */
  downloaded?: boolean
  /** 问不到时给用户看的一句话。 */
  error?: string
}

/** 下载进度（`update-progress`）。 */
export interface UpdateProgressView {
  received: number
  total: number
  percent: number | null
}

/** 弹窗自己的状态机；与主进程那五档不是一回事（多了下载中 / 就绪 / 安装中）。 */
export type UpdatePhase = 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'

/** 打开时由已有状态推出第一帧；没给状态就当「要检查」。 */
function firstPhase(initial: UpdateStatusView | null): UpdatePhase {
  if (initial === null) return 'checking'
  if (initial.status === 'available') return initial.downloaded === true ? 'ready' : 'available'
  if (initial.status === 'latest') return 'latest'
  if (initial.status === 'error') return 'error'
  return 'checking'
}

/** 把任意抛错说成一句人话。 */
function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export interface UpdateDialogProps {
  /** 打开时已经知道的状态（侧栏那颗按钮传当前值；「检查更新」按钮不传 = 自己现问）。 */
  initial?: UpdateStatusView | null
  /** 打开就强制问一次更新源（「检查更新」按钮传 true；侧栏入口不传）。 */
  autoCheck?: boolean
  /** 关闭（X、Esc、遮罩、稍后安装、取消都走它）。 */
  onClose(): void
}

/**
 * 更新弹窗。
 *
 * @param props.initial 已有状态（可空）
 * @param props.autoCheck 打开即强制检查
 * @param props.onClose 关闭回调
 */
export function UpdateDialog(props: UpdateDialogProps): ReactNode {
  const native = useHostNative()
  const [status, setStatus] = useState<UpdateStatusView | null>(props.initial ?? null)
  const [phase, setPhase] = useState<UpdatePhase>(() => firstPhase(props.initial ?? null))
  const [progress, setProgress] = useState<UpdateProgressView | null>(null)
  const [error, setError] = useState(() => (props.initial?.status === 'error' ? props.initial.error ?? '' : ''))
  /** 出错时「重试」该重哪一步。 */
  const [retry, setRetry] = useState<'check' | 'download' | 'apply' | 'page'>('check')
  // 事件回调里要读「现在是什么阶段」，用 ref 取最新值，避免把订阅写成每次渲染重挂。
  const phaseRef = useRef<UpdatePhase>(phase)
  phaseRef.current = phase

  const close = useCallback((): void => {
    // 安装程序已经交给系统了：这时关窗只会让人以为装到一半取消，干脆不让关。
    if (phaseRef.current === 'installing') return
    props.onClose()
  }, [props])

  const { ref } = useDialogFocus(true, close)

  // 初始焦点落在卡本身（不是关闭钮）：与 PairModal 同一口径。若让 hook 停在第一个
  // 可聚焦元素上，打开的一瞬间关闭钮就带一圈焦点环，看着像它被选中了。
  useEffect(() => {
    ref.current?.focus()
  }, [ref])

  /** 把主进程推来的状态翻译成弹窗阶段；正在下载 / 安装时由调用方先挡掉。 */
  const applyStatus = useCallback((next: UpdateStatusView): void => {
    setStatus(next)
    if (next.status === 'available') {
      setPhase(next.downloaded === true ? 'ready' : 'available')
    } else if (next.status === 'latest') {
      setPhase('latest')
    } else if (next.status === 'error') {
      setError(next.error ?? '')
      setRetry('check')
      setPhase('error')
    } else if (next.status === 'checking') {
      setPhase('checking')
    }
  }, [])

  /** 问一次更新源（强制；不受「自动检查」档位影响）。 */
  const check = useCallback((): void => {
    if (!native.available) {
      setError(t('primitives.update.noBridge'))
      setPhase('error')
      setRetry('check')
      return
    }
    setPhase('checking')
    setProgress(null)
    setError('')
    void native
      .invoke<UpdateStatusView>('checkUpdate', [true])
      .then(applyStatus)
      .catch((reason: unknown) => {
        setError(t('primitives.update.failedDetail', { message: messageOf(reason) }))
        setRetry('check')
        setPhase('error')
      })
  }, [native, applyStatus])

  /** 开始下载：进度经 `update-progress` 推上来，这里只管状态与失败出口。 */
  const download = useCallback((): void => {
    if (!native.available) {
      setError(t('primitives.update.noBridge'))
      setRetry('download')
      setPhase('error')
      return
    }
    setPhase('downloading')
    setProgress(null)
    setError('')
    void native
      .invoke<{ ok: boolean; error?: string; latest?: string }>('downloadUpdate')
      .then((result) => {
        if (result.ok) {
          setPhase('ready')
          // 收尾那帧进度可能比结果晚到：统一补成 100，别让进度条停在 97。
          setProgress((current) => ({
            received: current?.received ?? 0,
            total: current?.total ?? 0,
            percent: 100,
          }))
          return
        }
        // 检查之后有人发了新版又撤了：主进程回 `latest`，这里退回「已是最新」，
        // 不画一张「更新没完成」的红卡让人对着「重试」干瞪眼。
        if (result.latest !== undefined) {
          setStatus({ status: 'latest', current: result.latest, version: result.latest })
          setPhase('latest')
          return
        }
        setError(result.error ?? t('primitives.update.errorUnknown'))
        setRetry('download')
        setPhase('error')
      })
      .catch((reason: unknown) => {
        setError(t('primitives.update.failedDetail', { message: messageOf(reason) }))
        setRetry('download')
        setPhase('error')
      })
  }, [native])

  /** 启动安装程序；成功之后主进程会自己退出，界面不用主动关。 */
  const install = useCallback((): void => {
    if (!native.available) {
      setError(t('primitives.update.noBridge'))
      setRetry('apply')
      setPhase('error')
      return
    }
    setPhase('installing')
    setError('')
    void native
      .invoke<{ ok: boolean; error?: string }>('applyUpdate')
      .then((result) => {
        if (result.ok) return
        setError(result.error ?? t('primitives.update.errorUnknown'))
        setRetry('apply')
        setPhase('error')
      })
      .catch((reason: unknown) => {
        setError(t('primitives.update.failedDetail', { message: messageOf(reason) }))
        setRetry('apply')
        setPhase('error')
      })
  }, [native])

  /** 打开发布页：挑不出安装器（自托管源没有 assets / 资产名不合规）时唯一的出路。 */
  const openPage = useCallback((): void => {
    const url = status?.pageUrl ?? ''
    if (url === '') return
    if (!native.available) {
      setError(t('primitives.update.noBridge'))
      setRetry('check')
      setPhase('error')
      return
    }
    void native.invoke('openExternal', [url]).catch((reason: unknown) => {
      setError(t('primitives.update.openPageFailed', { message: messageOf(reason) }))
      setRetry('page')
      setPhase('error')
    })
  }, [native, status])

  // 安装程序起没起来、应用退不退，界面只能等。等超过 10 秒还没退，就给回一条能重试的
  // 错误：否则这张卡三条出口全被拦住（关闭被禁用、没有其它按钮），只能杀进程。
  useEffect(() => {
    if (phase !== 'installing') return undefined
    const timer = window.setTimeout(() => {
      setError(t('primitives.update.installStalled'))
      setRetry('apply')
      setPhase('error')
    }, 10_000)
    return () => window.clearTimeout(timer)
  }, [phase])

  useEffect(() => {
    if (!native.available) return undefined
    const offStatus = native.on('update-status', (data) => {
      const next = data as UpdateStatusView
      setStatus(next)
      // 下载 / 安装进行中时，后台排期推来的旧结论不该把界面拽回「有新版」。
      if (phaseRef.current === 'downloading' || phaseRef.current === 'installing') return
      applyStatus(next)
    })
    const offProgress = native.on('update-progress', (data) => {
      setProgress(data as UpdateProgressView)
    })
    return () => {
      offStatus()
      offProgress()
    }
  }, [native, applyStatus])

  // 打开即检查：放在订阅之后，免得第一帧结果推过来时还没人在听。
  useEffect(() => {
    if (props.autoCheck !== true) return
    check()
  }, [props.autoCheck, check])

  const current = status?.current ?? ''
  const version = status?.version ?? ''
  const size = status?.size ?? 0
  /** 这一版有没有可自动下载的安装器（没有就只能去发布页手动下）。 */
  const hasInstaller = (status?.assetName ?? '') !== ''
  /** 有没有发布页可打开（自托管源可能连 pageUrl 都没给）。 */
  const hasPage = (status?.pageUrl ?? '') !== ''

  /** 标题 / 副标题 / 正文三块，按阶段各写各的。 */
  let title = t('primitives.update.title')
  let subtitle = ''
  let body: ReactNode = null

  if (phase === 'checking') {
    subtitle = t('primitives.update.checkingBody')
    body = (
      <div className="update-progress" data-indeterminate="true" role="progressbar" aria-busy="true">
        <div className="update-progress-fill" />
      </div>
    )
  } else if (phase === 'latest') {
    title = t('primitives.update.latestTitle')
    subtitle = current === '' ? '' : t('primitives.update.currentVersion', { version: current })
  } else if (phase === 'available') {
    title = t('primitives.update.availableTitle')
    subtitle = t('primitives.update.availableBody', { version, current })
    body = (
      <>
        {size > 0 ? <p className="update-meta">{t('primitives.update.size', { size: formatBytes(size) })}</p> : null}
        <p className="update-hint">
          {hasInstaller ? t('primitives.update.availableHint') : t('primitives.update.noInstaller')}
        </p>
      </>
    )
  } else if (phase === 'downloading') {
    title = t('primitives.update.downloadingTitle')
    subtitle = t('primitives.update.downloadingBody', { version })
    const percent = progress?.percent ?? null
    body = (
      <>
        <div
          className="update-progress"
          data-indeterminate={percent === null ? 'true' : 'false'}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
        >
          <div className="update-progress-fill" style={percent === null ? undefined : { width: `${String(percent)}%` }} />
        </div>
        <p className="update-meta">
          {progress === null
            ? t('primitives.update.progressStarting')
            : percent === null
              ? t('primitives.update.progressUnknown', { received: formatBytes(progress.received) })
              : progress.total > 0
                ? t('primitives.update.progress', {
                    percent: String(percent),
                    received: formatBytes(progress.received),
                    total: formatBytes(progress.total),
                  })
                : t('primitives.update.progressBare', { percent: String(percent) })}
        </p>
        <p className="update-hint">{t('primitives.update.downloadingHint')}</p>
      </>
    )
  } else if (phase === 'ready') {
    title = t('primitives.update.readyTitle')
    subtitle = t('primitives.update.readyBody', { version })
    body = <p className="update-hint">{t('primitives.update.readyHint')}</p>
  } else if (phase === 'installing') {
    title = t('primitives.update.installingTitle')
    subtitle = t('primitives.update.installingBody')
  } else {
    title = t('primitives.update.errorTitle')
    body = <p className="update-error-text">{error === '' ? t('primitives.update.errorUnknown') : error}</p>
  }

  const busy = phase === 'downloading' || phase === 'installing'

  return createPortal(
    <div
      className="dsc-overlay update-modal"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        className="dsc-overlay__card update-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-title"
        tabIndex={-1}
        ref={ref}
      >
        <div className="update-head">
          <div className="update-head-text">
            <h3 className="update-title" id="update-title">
              {title}
            </h3>
            {subtitle === '' ? null : <p className="update-sub">{subtitle}</p>}
          </div>
          <button
            type="button"
            className="icon-btn"
            data-tip={t('primitives.update.close')}
            aria-label={t('primitives.update.close')}
            disabled={phase === 'installing'}
            onClick={close}
          >
            <IconClose size={16} />
          </button>
        </div>

        {body === null ? null : <div className="update-body">{body}</div>}

        <div className="update-actions">
          {phase === 'checking' ? (
            <button type="button" className="btn-ghost" onClick={close}>
              {t('primitives.update.cancel')}
            </button>
          ) : null}
          {phase === 'latest' ? (
            <button type="button" className="btn-primary" onClick={close}>
              {t('primitives.update.ok')}
            </button>
          ) : null}
          {phase === 'available' ? (
            <>
              <button type="button" className="btn-ghost" onClick={close}>
                {t('primitives.update.later')}
              </button>
              {hasInstaller ? (
                <button type="button" className="btn-primary" onClick={download}>
                  {t('primitives.update.updateNow')}
                </button>
              ) : (
                <button type="button" className="btn-primary" disabled={!hasPage} onClick={openPage}>
                  {t('primitives.update.openPage')}
                </button>
              )}
            </>
          ) : null}
          {phase === 'downloading' ? (
            <button type="button" className="btn-ghost" onClick={close}>
              {t('primitives.update.close')}
            </button>
          ) : null}
          {phase === 'ready' ? (
            <>
              <button type="button" className="btn-ghost" onClick={close}>
                {t('primitives.update.downloadLater')}
              </button>
              <button type="button" className="btn-primary" onClick={install}>
                {t('primitives.update.installNow')}
              </button>
            </>
          ) : null}
          {phase === 'installing' ? (
            <button type="button" className="btn-primary" disabled>
              {t('primitives.update.installingAction')}
            </button>
          ) : null}
          {phase === 'error' ? (
            <>
              {hasPage ? (
                <button type="button" className="btn-ghost" onClick={openPage}>
                  {t('primitives.update.openPage')}
                </button>
              ) : null}
              <button type="button" className="btn-ghost" onClick={close}>
                {t('primitives.update.close')}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={busy}
                onClick={() => {
                  if (retry === 'download') download()
                  else if (retry === 'apply') install()
                  else if (retry === 'page') openPage()
                  else check()
                }}
              >
                {t('primitives.update.retry')}
              </button>
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}
