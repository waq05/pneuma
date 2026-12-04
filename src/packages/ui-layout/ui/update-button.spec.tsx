/**
 * 品牌行「更新」按钮（`update-button.tsx`）的渲染段（ui 层，真渲染）。
 *
 * 来源：`scripts/ui-update-button-test.mjs` 整条（缺口清单 B37）。原探针钉 `update-button.tsx`
 * 的源码文本、`app.tsx` 的 `<UpdateButton />` 位置与产物；这里真渲染组件 + 假原生桥：
 * - 只有 `available` 才出现；浏览器 / 远程（没有桥）整块不渲染；
 * - 挂载时问一次 `checkUpdate`，同时订阅 `update-status`（两种取数都要）；
 * - 点下去开的是共享的更新弹窗，不直接调 `installUpdate` / `downloadUpdate`
 *   （弹窗自己的状态机在 `ui-primitives/ui/update-dialog.spec.tsx`）；
 * - 卸载时订阅退掉。
 *
 * 不迁的：「挂在品牌行 Pneuma 右边、收起钮左边」是 `app.tsx` 的 JSX 顺序文本钉（渲染整屏
 * 才能验，收益低于成本）；第 [6] 段产物审计与第 [7] 段 CSS（`no-drag` / 令牌）归产物批与
 * shots。第 [5] 段设置页「关于」的立即更新入口是另一个组件，行为在设置侧，未在本批白名单。
 *
 * @module dsc-ui-layout/ui/update-button.spec
 */
import { afterEach, describe, expect, test } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { UpdateButton } from './update-button.js'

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

const query = (container: HTMLElement): HTMLButtonElement | null =>
  container.querySelector('.update-btn') as HTMLButtonElement | null

const flush = (): Promise<void> =>
  act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

afterEach(() => {
  cleanup()
  delete (globalThis as { dscNative?: unknown }).dscNative
})

describe('只有真有新版才出现（[1][2]）', () => {
  test('没有原生桥（浏览器 / 远程页）整块不渲染，也不问 checkUpdate', async () => {
    const { container } = render(<UpdateButton />)
    await flush()
    expect(query(container)).toBeNull()
  })

  test('桥在但状态不是 available：不出现', async () => {
    const bridge = installBridge({ checkUpdate: () => Promise.resolve({ status: 'latest' }) })
    const { container } = render(<UpdateButton />)
    await flush()
    expect(query(container)).toBeNull()
    expect(bridge.calls.some((call) => call.op === 'checkUpdate')).toBe(true)
  })

  test('available：按钮出现，带版本号与「更新」文案', async () => {
    installBridge({ checkUpdate: () => Promise.resolve({ status: 'available', version: '1.2.3', size: 2_500_000 }) })
    const { container } = render(<UpdateButton />)
    await flush()
    const button = query(container)
    expect(button).toBeTruthy()
    expect(button?.getAttribute('data-update-version')).toBe('1.2.3')
    expect(button?.textContent).toBe('更新')
    expect(button?.getAttribute('title')).toContain('1.2.3')
    expect(button?.getAttribute('title')).toContain('2.4 MB')
  })
})

describe('两种取数都要：问一次 + 订阅（[3]）', () => {
  test('挂载时问过一次；之后 update-status 推来 available 也能出现', async () => {
    const bridge = installBridge({ checkUpdate: () => Promise.resolve({ status: 'latest' }) })
    const { container } = render(<UpdateButton />)
    await flush()
    expect(query(container)).toBeNull()
    await act(async () => {
      bridge.emit('update-status', { status: 'available', version: '9.9.9' })
      await Promise.resolve()
    })
    expect(query(container)?.getAttribute('data-update-version')).toBe('9.9.9')
  })

  test('卸载时订阅退掉', async () => {
    const bridge = installBridge({ checkUpdate: () => Promise.resolve({ status: 'latest' }) })
    const { unmount } = render(<UpdateButton />)
    await flush()
    unmount()
    expect(bridge.offs['update-status']).toBe(1)
  })
})

describe('点击开更新弹窗，不直接下载（[4]）', () => {
  test('点下去只开窗：不调 installUpdate / downloadUpdate，窗里有「立即更新」', async () => {
    const bridge = installBridge({
      checkUpdate: () => Promise.resolve({ status: 'available', current: '1.0.0', version: '1.2.3', assetName: 'pneuma-setup-1.2.3.exe', size: 2_500_000 }),
    })
    const { container } = render(<UpdateButton />)
    await flush()
    await act(async () => {
      fireEvent.click(query(container) as HTMLButtonElement)
      await Promise.resolve()
    })
    expect(document.querySelector('.update-card')).toBeTruthy()
    expect(bridge.calls.some((call) => call.op === 'installUpdate' || call.op === 'downloadUpdate')).toBe(false)
    const labels = [...document.querySelectorAll('.update-actions button')].map((node) => node.textContent)
    expect(labels).toContain('立即更新')
  })

  test('关掉弹窗后按钮还在（状态没变）', async () => {
    installBridge({ checkUpdate: () => Promise.resolve({ status: 'available', version: '1.2.3' }) })
    const { container } = render(<UpdateButton />)
    await flush()
    await act(async () => {
      fireEvent.click(query(container) as HTMLButtonElement)
      await Promise.resolve()
    })
    const close = [...document.querySelectorAll('.update-card button')].find(
      (node) => node.getAttribute('aria-label') === '关闭',
    )
    await act(async () => {
      fireEvent.click(close as HTMLButtonElement)
      await Promise.resolve()
    })
    expect(document.querySelector('.update-card')).toBeNull()
    expect(query(container)).toBeTruthy()
  })
})
