/**
 * 实时看屏胶囊窗口的 preload（只服务 `live-capsule.ts` 建的胶囊窗口）。
 *
 * 暴露极窄的 `window.liveCapsule`：接收主进程推来的状态、回传用户动作。胶囊页面不碰
 * Node、不拿宿主通道；动作名与载荷由主进程再校验后才转给主窗口渲染层。
 *
 * @module desktop/preload/live-capsule
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

const api = {
  version: 1,
  /** 订阅胶囊状态；返回退订函数。 */
  onState(listener: (state: unknown) => void): () => void {
    const handler = (_event: IpcRendererEvent, state: unknown): void => listener(state)
    ipcRenderer.on('live-capsule-state', handler)
    return () => {
      ipcRenderer.removeListener('live-capsule-state', handler)
    }
  },
  /** 发一个胶囊动作（submit / observe / stop / confirm / reject / mic-toggle / overlay-toggle / expand / collapse / settings / clear）。 */
  action(action: string, payload?: Record<string, unknown>): void {
    ipcRenderer.send('live-capsule-action', { ...(payload ?? {}), action })
  },
  /** 页面脚本就绪，请主进程补推当前状态。 */
  ready(): void {
    ipcRenderer.send('live-capsule-ready')
  },
}

contextBridge.exposeInMainWorld('liveCapsule', api)

export type LiveCapsuleBridge = typeof api
