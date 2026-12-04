/**
 * 品牌行右缘的更新按钮：**只在真有新版时出现**（侧栏左上角 `Pneuma` 右边那一颗）。
 *
 * ## 谁在问更新
 *
 * 检查与下载都在桌面主进程（`desktop/electron/main/update.ts`）——它才够得着网络与安装程序。
 * 这里只做两件事：挂载时问一次当前状态（`checkUpdate`），之后订阅 `update-status`。
 * **两件都要**：事件是「之后的变化」，错过开机那一次（那时页面还没建好）就再也没有了。
 *
 * ## 点击之后
 *
 * 开的是共享的 `UpdateDialog`（`@dsc/ui-primitives` 的 `update-dialog.tsx`）：检查、
 * 下载进度、「立即退出并安装 / 稍后安装」、失败重试都在那张卡里，与设置 → 关于的
 * 「检查更新」是同一份实现。这颗按钮自己不再下载、不再画百分比——两个入口各画一套状态，
 * 迟早出现「侧栏还在下载、弹窗说已就绪」这种互相打架的画面。
 *
 * 浏览器页签与远程页面里没有原生桥（`native.available === false`），整块不渲染——
 * 「检查更新」是桌面端的事，那些形态里连主进程都没有。
 *
 * @module dsc-ui-shell/update-button
 */
import { useEffect, useState, type ReactNode } from 'react'
import { UpdateDialog, useHostNative, type UpdateStatusView } from '@dsc/ui-primitives'
// 取词器与字典：本文件随布局插件的 bundle 走，`@dsc/ui` 在那个 bundle 里是 external
// （运行期拿壳里那一份），与 `ui.tsx` 同一理由。
import { createT } from '@dsc/ui'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

/** 本包的取词器：语言由启动图的 `host.language` 决定（见 `@dsc/ui` 的 `createT`）。 */
const t = createT({ zh, en })

/** 体积读数：MB 一位小数；不到 1MB 给 KB。未知（0）给空串。 */
function sizeText(bytes: number | undefined): string {
  if (bytes === undefined || bytes <= 0) return ''
  if (bytes < 1024 * 1024) return `${String(Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function UpdateButton(): ReactNode {
  const native = useHostNative()
  const [status, setStatus] = useState<UpdateStatusView | null>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!native.available) return undefined
    let alive = true
    void native
      .invoke<UpdateStatusView>('checkUpdate')
      .then((value) => {
        if (alive) setStatus(value)
      })
      .catch(() => {
        // 问不到就不显示按钮：这一条只在桌面窗口里成立，失败不该在品牌行留个红点。
      })
    const offStatus = native.on('update-status', (data) => {
      setStatus(data as UpdateStatusView)
    })
    return () => {
      alive = false
      offStatus()
    }
  }, [native])

  if (!native.available) return null

  const available = status !== null && status.status === 'available'
  // 弹窗自己开着时，后台状态可能先翻成「已最新 / 下载完成」：这时不能把已经打开的窗
  // 连同按钮一起连根拔掉，等用户关掉它再由下一帧决定。
  if (!available && !open) return null

  const version = status?.version ?? ''
  const size = sizeText(status?.size)
  const tip = t('layout.update.available', {
    version: version === '' ? '' : ` ${version}`,
    size: size === '' ? '' : t('layout.update.size', { size }),
  })

  return (
    <>
      {available ? (
        <button
          type="button"
          className="update-btn"
          data-update-version={version}
          data-tip={tip}
          title={tip}
          onClick={() => {
            setOpen(true)
          }}
        >
          {t('layout.update.action')}
        </button>
      ) : null}
      {open ? (
        <UpdateDialog
          initial={status}
          onClose={() => {
            setOpen(false)
          }}
        />
      ) : null}
    </>
  )
}
