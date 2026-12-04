/**
 * 更新弹窗（`update-dialog.tsx`）的渲染段（ui 层，真渲染 + 假原生桥）。
 *
 * 钉住的是这一整条链，而不是组件内部实现：
 * - 「检查更新」打开即强制查一次（`checkUpdate` 带 `force=true`）；
 * - 已是最新画「已是最新版本 + 当前版本」，有新版画版本号与「立即更新」；
 * - 点「立即更新」调 `downloadUpdate`，`update-progress` 到了画百分比与体积；
 * - 下载完成后出现「立即退出并安装」「稍后安装」两颗按钮；
 * - 下载失败 / 安装失败都画原因并给「重试」，重试重走对应那一步；
 * - 没有原生桥（浏览器页签）只说「回桌面版」，不假装能装、不调任何操作。
 *
 * @module dsc-ui-primitives/ui/update-dialog.spec
 */
import { afterEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { UpdateDialog } from './update-dialog.js'

interface Bridge {
  calls: { op: string; args: unknown[] }[]
  emit(event: string, data: unknown): void
  offs: Record<string, number>
}

/** 装一座假原生桥（桌面窗口 preload 暴露的形状）。 */
function installBridge(replies: Record<string, () => Promise<unknown>> = {}): Bridge {
  const listeners = new Map<string, (data: unknown) => void>()
  const offs: Record<string, number> = {}
  const calls: { op: string; args: unknown[] }[] = []
  ;(globalThis as { dscNative?: unknown }).dscNative = {
    version: 1,
    call: (op: string, args: unknown[] = []) => {
      calls.push({ op, args })
      return (replies[op] ?? (() => Promise.resolve({ ok: true })))()
    },
    on: (event: string, listener: (data: unknown) => void) => {
      listeners.set(event, listener)
      return () => {
        offs[event] = (offs[event] ?? 0) + 1
      }
    },
  }
  return {
    calls,
    offs,
    emit(event, data) {
      listeners.get(event)?.(data)
    },
  }
}

const flush = (): Promise<void> =>
  act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

const query = (selector: string): HTMLElement | null => document.querySelector(selector)

/** 按文案找按钮（弹窗按钮文案是稳定契约，类名不是）。 */
const buttonOf = (text: string): HTMLButtonElement | null => {
  const found = [...document.querySelectorAll('button')].find((node) => node.textContent === text)
  return found instanceof HTMLButtonElement ? found : null
}

afterEach(() => {
  cleanup()
  delete (globalThis as { dscNative?: unknown }).dscNative
})

describe('打开即检查：三种结论各画各的', () => {
  test('有新版：强制查一次，画版本号 / 体积 / 「立即更新」', async () => {
    const bridge = installBridge({
      checkUpdate: () =>
        Promise.resolve({ status: 'available', current: '1.0.0', version: '1.2.3', assetName: 'pneuma-setup-1.2.3.exe', size: 2 * 1024 * 1024 }),
    })
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    expect(bridge.calls.some((call) => call.op === 'checkUpdate' && call.args[0] === true)).toBe(true)
    expect(query('.update-title')?.textContent).toBe('发现新版本')
    expect(query('.update-sub')?.textContent).toContain('1.2.3')
    expect(query('.update-meta')?.textContent).toContain('2 MB')
    expect(buttonOf('立即更新')).toBeTruthy()
  })

  test('已是最新：画「已是最新版本 + 当前版本」，只留「确定」', async () => {
    installBridge({ checkUpdate: () => Promise.resolve({ status: 'latest', current: '1.0.0', version: '1.0.0' }) })
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    expect(query('.update-title')?.textContent).toBe('已是最新版本')
    expect(query('.update-sub')?.textContent).toBe('当前版本：1.0.0')
    expect(buttonOf('确定')).toBeTruthy()
    expect(buttonOf('立即更新')).toBeNull()
  })

  test('检查失败：画原因与「重试」，重试再查一次', async () => {
    const bridge = installBridge({
      checkUpdate: () => Promise.resolve({ status: 'error', current: '1.0.0', error: '更新源返回 503' }),
    })
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    expect(query('.update-error-text')?.textContent).toBe('更新源返回 503')
    const before = bridge.calls.filter((call) => call.op === 'checkUpdate').length
    await act(async () => {
      fireEvent.click(buttonOf('重试') as HTMLButtonElement)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(bridge.calls.filter((call) => call.op === 'checkUpdate').length).toBe(before + 1)
  })
})

describe('下载：进度可见，失败能重试', () => {
  test('点「立即更新」走 downloadUpdate；进度事件画百分比与体积；完成后两颗按钮都在', async () => {
    let finish: (value: unknown) => void = () => undefined
    const bridge = installBridge({
      checkUpdate: () => Promise.resolve({ status: 'available', current: '1.0.0', version: '1.2.3', assetName: 'pneuma-setup-1.2.3.exe' }),
      downloadUpdate: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    })
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    await act(async () => {
      fireEvent.click(buttonOf('立即更新') as HTMLButtonElement)
      await Promise.resolve()
    })
    expect(bridge.calls.some((call) => call.op === 'downloadUpdate')).toBe(true)
    expect(query('.update-title')?.textContent).toBe('正在下载更新')
    await act(async () => {
      bridge.emit('update-progress', { received: 512, total: 1024, percent: 50 })
      await Promise.resolve()
    })
    expect(query('.update-progress')?.getAttribute('aria-valuenow')).toBe('50')
    expect(query('.update-meta')?.textContent).toContain('50%')
    await act(async () => {
      finish({ ok: true })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(query('.update-title')?.textContent).toBe('更新已就绪')
    expect(buttonOf('立即退出并安装')).toBeTruthy()
    expect(buttonOf('稍后安装')).toBeTruthy()
  })

  test('下载失败：画原因与「重试」，重试重走 downloadUpdate', async () => {
    let rounds = 0
    const bridge = installBridge({
      checkUpdate: () => Promise.resolve({ status: 'available', current: '1.0.0', version: '1.2.3', assetName: 'pneuma-setup-1.2.3.exe' }),
      downloadUpdate: () => {
        rounds += 1
        return Promise.resolve({ ok: false, error: '下载失败：网络断了' })
      },
    })
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    await act(async () => {
      fireEvent.click(buttonOf('立即更新') as HTMLButtonElement)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(query('.update-error-text')?.textContent).toBe('下载失败：网络断了')
    await act(async () => {
      fireEvent.click(buttonOf('重试') as HTMLButtonElement)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(rounds).toBe(2)
    expect(bridge.calls.filter((call) => call.op === 'downloadUpdate')).toHaveLength(2)
  })

  test('挑不出安装器：给「打开发布页」，点它调 openExternal', async () => {
    const bridge = installBridge({
      checkUpdate: () =>
        Promise.resolve({
          status: 'available',
          current: '1.0.0',
          version: '1.2.3',
          pageUrl: 'https://example.test/releases',
        }),
      openExternal: () => Promise.resolve(undefined),
    })
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    expect(query('.update-hint')?.textContent).toContain('没有可自动下载')
    expect(buttonOf('立即更新')).toBeNull()
    await act(async () => {
      fireEvent.click(buttonOf('打开发布页') as HTMLButtonElement)
      await Promise.resolve()
    })
    expect(
      bridge.calls.some((call) => call.op === 'openExternal' && call.args[0] === 'https://example.test/releases'),
    ).toBe(true)
  })

  test('下载时发现已是最新：退回「已是最新版本」，不画红卡', async () => {
    installBridge({
      checkUpdate: () =>
        Promise.resolve({ status: 'available', current: '1.0.0', version: '1.2.3', assetName: 'pneuma-setup-1.2.3.exe' }),
      downloadUpdate: () => Promise.resolve({ ok: false, error: '已是最新（1.0.0）', latest: '1.0.0' }),
    })
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    await act(async () => {
      fireEvent.click(buttonOf('立即更新') as HTMLButtonElement)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(query('.update-title')?.textContent).toBe('已是最新版本')
    expect(query('.update-error-text')).toBeNull()
  })
})

describe('安装：立即退出并安装 / 稍后安装', () => {
  test('已下载：直接是就绪态；点「立即退出并安装」走 applyUpdate', async () => {
    const bridge = installBridge({
      applyUpdate: () => Promise.resolve({ ok: true }),
    })
    render(
      <UpdateDialog
        initial={{
          status: 'available',
          current: '1.0.0',
          version: '1.2.3',
          downloaded: true,
        }}
        onClose={() => undefined}
      />,
    )
    await flush()
    expect(query('.update-title')?.textContent).toBe('更新已就绪')
    await act(async () => {
      fireEvent.click(buttonOf('立即退出并安装') as HTMLButtonElement)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(bridge.calls.some((call) => call.op === 'applyUpdate')).toBe(true)
    // 成功之后应用会被主进程退出：界面留在「正在启动安装程序」，不再弹回就绪。
    expect(query('.update-title')?.textContent).toBe('正在启动安装程序')
  })

  test('安装失败：画原因与「重试」，重试再走 applyUpdate', async () => {
    let rounds = 0
    const bridge = installBridge({
      applyUpdate: () => {
        rounds += 1
        return Promise.resolve({ ok: false, error: '启动安装程序失败：拒绝访问' })
      },
    })
    render(
      <UpdateDialog
        initial={{ status: 'available', current: '1.0.0', version: '1.2.3', downloaded: true }}
        onClose={() => undefined}
      />,
    )
    await flush()
    await act(async () => {
      fireEvent.click(buttonOf('立即退出并安装') as HTMLButtonElement)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(query('.update-error-text')?.textContent).toBe('启动安装程序失败：拒绝访问')
    await act(async () => {
      fireEvent.click(buttonOf('重试') as HTMLButtonElement)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(rounds).toBe(2)
    expect(bridge.calls.filter((call) => call.op === 'applyUpdate')).toHaveLength(2)
  })

  test('「稍后安装」只关窗，不调 applyUpdate', async () => {
    const bridge = installBridge({})
    const onClose = vi.fn()
    render(
      <UpdateDialog
        initial={{ status: 'available', current: '1.0.0', version: '1.2.3', downloaded: true }}
        onClose={onClose}
      />,
    )
    await flush()
    await act(async () => {
      fireEvent.click(buttonOf('稍后安装') as HTMLButtonElement)
      await Promise.resolve()
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(bridge.calls.some((call) => call.op === 'applyUpdate')).toBe(false)
  })
})

describe('降级：没有原生桥', () => {
  test('只说「回桌面版更新」，不调任何操作', async () => {
    render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    expect(query('.update-error-text')?.textContent).toContain('桌面版')
    expect(buttonOf('关闭')).toBeTruthy()
  })
})

describe('订阅：开了就挂、关了要退', () => {
  test('卸载时 update-status 与 update-progress 各退一次', async () => {
    const bridge = installBridge({})
    const { unmount } = render(<UpdateDialog autoCheck onClose={() => undefined} />)
    await flush()
    unmount()
    expect(bridge.offs['update-status']).toBe(1)
    expect(bridge.offs['update-progress']).toBe(1)
  })
})
