/**
 * 内置界面单元：实时看屏（侧栏用户条开关；无独立页面）。
 *
 * 点击侧栏开关 = 开始/停止会话；运行期间的界面是桌面胶囊与透明叠加层（由桌面主进程
 * 创建，控制器通过 `liveCapsule` 原生操作同步状态、通过 `live-capsule-action` 事件收
 * 胶囊动作）。这里只注册一个侧栏按钮组件，并把宿主通道（SSE `event: live`）绑给模块级
 * `liveController`。
 *
 * @module pneuma/ui-live/ui/ui.tsx
 */
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import {
  IconActivity,
  SIDEBAR_USER_ACTION_SLOT,
  defineUiPlugin,
  getHostNative,
  toastErr,
  useHostChannel,
} from '@dsc/ui'
import { liveController, type LiveUiState } from './controller'
import { t } from './i18n'
import { describeLiveAction } from './protocol'

export default defineUiPlugin({
  name: t('plugin.name'),
  apply(ui) {
    liveController.configure((method, args) => ui.runtime.invoke(method, args))
    const native = getHostNative()
    const offStop = native.on('live-stop-requested', () => {
      void liveController.stop()
    })
    const offCapsule = native.on('live-capsule-action', (payload) => {
      liveController.onCapsuleAction(payload)
    })
    ui.slots.register(SIDEBAR_USER_ACTION_SLOT, { id: 'live.entry', order: 10 }, EntryRow)
    return () => {
      offStop()
      offCapsule()
      liveController.dispose()
    }
  },
})

/** 侧栏用户条右侧的小按钮：一键开始 / 停止实时看屏，不切页。 */
function EntryRow(): ReactNode {
  const channel = useHostChannel()
  const state = useSyncExternalStore(liveController.subscribe, liveController.getState, liveController.getState)
  const errorRef = useRef('')

  useEffect(() => {
    liveController.bindChannel({
      invoke: (method, args, options) => channel.invoke(method, args, options),
      onLive: (listener) => channel.onLive?.(listener) ?? (() => undefined),
    })
  }, [channel])

  useEffect(() => {
    if (state.error !== '' && state.error !== errorRef.current) {
      errorRef.current = state.error
      toastErr(state.error)
    }
    if (state.error === '') errorRef.current = ''
  }, [state.error])

  const phase = state.phase
  const live = phase === 'active' || phase === 'starting' || state.capture.active
  const label =
    phase === 'starting'
      ? t('entry.starting')
      : phase === 'stopping'
        ? t('entry.stopping')
        : phase === 'active'
          ? t('entry.stop')
          : phase === 'idle' && state.wakeListening
            ? t('entry.startWake', { phrase: state.wakeWordPhrase })
            : phase === 'idle' && state.wakeProblem !== ''
              ? t('entry.wakeProblem', { problem: state.wakeProblem })
              : t('entry.start')
  const disabled = phase === 'stopping'
  return (
    <button
      type="button"
      className={`sidebar-user-action${live ? ' live' : ''}${phase === 'idle' && state.wakeListening ? ' wake' : ''}`}
      aria-pressed={phase === 'active'}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => {
        if (phase === 'active' || phase === 'starting') void liveController.stop()
        else if (phase === 'idle' || phase === 'error') void liveController.start()
      }}
    >
      <IconActivity size={16} />
      {live ? (
        <span className="sidebar-user-action-badge is-dot" aria-label={t('entry.badge')} />
      ) : phase === 'idle' && state.wakeListening ? (
        <span className="sidebar-user-action-badge is-dot is-wake" aria-label={t('entry.wakeBadge')} />
      ) : null}
    </button>
  )
}

/** 提供给测试/诊断：把当前状态投影成一句可读摘要（不使用页面渲染）。 */
export function describeLiveUiState(state: LiveUiState): string {
  const pending = state.pending === null ? '' : describeLiveAction(state.pending.actions[0] ?? { type: 'wait' }, t)
  return `${state.phase} ${state.mode} ${state.provider}/${state.model}${pending === '' ? '' : ` pending:${pending}`}`
}
