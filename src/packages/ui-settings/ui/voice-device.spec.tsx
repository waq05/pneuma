/**
 * 设置 → 语音输入 → 麦克风那一行。
 *
 * jsdom 没有麦克风也没有 `AudioContext`，所以这一份把 `navigator.mediaDevices` 与
 * `AudioContext` 都换成假件：验的是「枚举 → 变选项 → 选中回写」「没授权时露出允许按钮」
 * 「试音的四种结果怎么落成文案」，不验真实声卡。
 *
 * @module dsc-ui-settings/ui/voice-device.spec
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createT } from '@dsc/ui'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'
import {
  MIC_TEST_MS,
  MIC_TEST_QUIET_PEAK,
  VoiceDeviceRow,
  micOptions,
  micTestText,
  needsMicPermission,
  testMic,
} from './voice-device'

const t = createT({ zh, en })

/** 装一份假的 `navigator.mediaDevices`；返回值是给断言用的两个 spy。 */
function installMediaDevices(
  devices: { label: string; deviceId?: string }[],
  options: { failGetUserMedia?: string } = {},
): { getUserMedia: ReturnType<typeof vi.fn>; enumerateDevices: ReturnType<typeof vi.fn> } {
  const getUserMedia = vi.fn(async (): Promise<unknown> => {
    if (options.failGetUserMedia !== undefined) {
      throw new DOMException('nope', options.failGetUserMedia)
    }
    return { getTracks: () => [{ stop: (): void => undefined }] }
  })
  const enumerateDevices = vi.fn(async () =>
    devices.map((device) => ({
      kind: 'audioinput',
      label: device.label,
      deviceId: device.deviceId ?? `id:${device.label}`,
    })),
  )
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      enumerateDevices,
      getUserMedia,
      addEventListener: (): void => undefined,
      removeEventListener: (): void => undefined,
    },
  })
  return { getUserMedia, enumerateDevices }
}

/** 假的 AudioContext：固定峰值，不碰真声卡。 */
function installAudioContext(peak: number): void {
  const analyser = {
    fftSize: 2048,
    getFloatTimeDomainData: (buffer: Float32Array): void => {
      buffer.fill(peak)
    },
  }
  class FakeAudioContext {
    createAnalyser(): typeof analyser {
      return analyser
    }
    createMediaStreamSource(): { connect: () => void } {
      return { connect: (): void => undefined }
    }
    close(): Promise<void> {
      return Promise.resolve()
    }
  }
  vi.stubGlobal('AudioContext', FakeAudioContext)
}

beforeEach(() => {
  // jsdom 没有 scrollIntoView：Select 打开浮层后会把高亮项滚进视口（真实浏览器行为）。
  ;(Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => undefined
})

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('micOptions：设备清单怎么变成下拉选项', () => {
  test('一个设备都没有：只剩系统默认', () => {
    expect(micOptions([], '')).toEqual([{ value: '', label: t('voice.device.auto') }])
  })

  test('有名字的设备按枚举顺序追加', () => {
    const options = micOptions([{ label: 'Built-in Mic' }, { label: 'USB Mic' }], '')
    expect(options.map((option) => option.value)).toEqual(['', 'Built-in Mic', 'USB Mic'])
  })

  test('没名字的设备不进选项：选了也存不下来', () => {
    const options = micOptions([{ label: '  ' }, { label: 'USB Mic' }], '')
    expect(options.map((option) => option.value)).toEqual(['', 'USB Mic'])
  })

  test('同名设备只留第一个', () => {
    const options = micOptions([{ label: 'USB Mic' }, { label: 'USB Mic' }], '')
    expect(options.filter((option) => option.value === 'USB Mic')).toHaveLength(1)
  })

  test('存着的设备不在线时补一条，标明不在线（否则下拉显示空白）', () => {
    const options = micOptions([{ label: 'Built-in Mic' }], 'Old USB Mic')
    expect(options.at(-1)?.value).toBe('Old USB Mic')
    expect(options.at(-1)?.label).toContain('Old USB Mic')
    expect(options.at(-1)?.label).not.toBe('Old USB Mic')
  })
})

describe('needsMicPermission：什么时候该请用户允许', () => {
  test('没有设备 ≠ 没权限', () => {
    expect(needsMicPermission([])).toBe(false)
  })

  test('设备全没名字 = 还没授权', () => {
    expect(needsMicPermission([{ label: '' }, { label: '  ' }])).toBe(true)
  })

  test('有一个有名字就说明授权过了', () => {
    expect(needsMicPermission([{ label: '' }, { label: 'USB Mic' }])).toBe(false)
  })
})

describe('micTestText：试音结果落成一句人话', () => {
  test('有声音：报峰值 dBFS，tone 是 ok', () => {
    const note = micTestText({ ok: true, peak: 0.5 })
    expect(note.tone).toBe('ok')
    expect(note.text).toContain('-6')
  })

  test('能打开但几乎没声：报得很低，tone 是 error', () => {
    const note = micTestText({ ok: true, peak: MIC_TEST_QUIET_PEAK / 2 })
    expect(note.tone).toBe('error')
  })

  test('值为 0 时不出现 -Infinity', () => {
    expect(micTestText({ ok: true, peak: 0 }).text).not.toContain('Infinity')
  })

  test('三种打不开各有一句，其余走兜底', () => {
    expect(micTestText({ ok: false, code: 'permission_denied' }).text).toBe(t('voice.testPermission'))
    expect(micTestText({ ok: false, code: 'device_missing' }).text).toBe(t('voice.testMissing'))
    expect(micTestText({ ok: false, code: 'device_busy' }).text).toBe(t('voice.testBusy'))
    expect(micTestText({ ok: false, code: 'weird' }).text).toContain('weird')
  })
})

describe('testMic：按名字找到设备再打开', () => {
  test('选中的设备名换成 deviceId 用 exact 打开，采满窗口后报峰值', async () => {
    const { getUserMedia } = installMediaDevices([{ label: 'USB Mic', deviceId: 'dev-2' }])
    installAudioContext(0.25)
    vi.useFakeTimers()
    const pending = testMic('USB Mic')
    await vi.advanceTimersByTimeAsync(MIC_TEST_MS + 200)
    const result = await pending
    expect(result).toEqual({ ok: true, peak: 0.25 })
    expect(getUserMedia).toHaveBeenCalledWith({ audio: { deviceId: { exact: 'dev-2' } } })
  })

  test('空设备名 = 系统默认，不加约束', async () => {
    const { getUserMedia } = installMediaDevices([{ label: 'USB Mic' }])
    installAudioContext(0.25)
    vi.useFakeTimers()
    const pending = testMic('')
    await vi.advanceTimersByTimeAsync(MIC_TEST_MS + 200)
    await pending
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
  })

  test('名字找不到：不调 getUserMedia，按「没设备」回', async () => {
    const { getUserMedia } = installMediaDevices([{ label: 'Built-in Mic' }])
    expect(await testMic('Gone Mic')).toEqual({ ok: false, code: 'NotFoundError' })
    expect(getUserMedia).not.toHaveBeenCalled()
  })

  test('打不开时按 DOMException 的名字分类', async () => {
    installMediaDevices([{ label: 'USB Mic' }], { failGetUserMedia: 'NotReadableError' })
    expect(await testMic('USB Mic')).toEqual({ ok: false, code: 'device_busy' })
  })
})

describe('VoiceDeviceRow：挂载与交互', () => {
  test('挂载就枚举一次，设备出现在下拉里', async () => {
    const { enumerateDevices } = installMediaDevices([{ label: 'Built-in Mic' }])
    const onPick = vi.fn()
    render(<VoiceDeviceRow label="麦克风" value="" onPick={onPick} onNote={vi.fn()} />)
    await waitFor(() => {
      expect(enumerateDevices).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByRole('combobox'))
    expect(await screen.findByRole('option', { name: /Built-in Mic/ })).toBeTruthy()
  })

  test('选一个设备就把设备名交给上层', async () => {
    installMediaDevices([{ label: 'Built-in Mic' }])
    const onPick = vi.fn()
    render(<VoiceDeviceRow label="麦克风" value="" onPick={onPick} onNote={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toBeTruthy()
    })
    await waitFor(() => {
      expect(screen.getByRole('combobox').textContent).toContain(t('voice.device.auto'))
    })
    fireEvent.click(screen.getByRole('combobox'))
    fireEvent.click(await screen.findByRole('option', { name: /Built-in Mic/ }))
    expect(onPick).toHaveBeenCalledWith('Built-in Mic')
  })

  test('设备全没名字时露出「允许并列出设备」，点它先要权限再重列', async () => {
    const { getUserMedia, enumerateDevices } = installMediaDevices([{ label: '' }])
    render(<VoiceDeviceRow label="麦克风" value="" onPick={vi.fn()} onNote={vi.fn()} />)
    const allow = await screen.findByRole('button', { name: t('voice.allow') })
    expect(enumerateDevices).toHaveBeenCalledTimes(1)
    fireEvent.click(allow)
    await waitFor(() => {
      expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
    })
    await waitFor(() => {
      expect(enumerateDevices).toHaveBeenCalledTimes(2)
    })
  })

  test('已经授权的机器上不出现「允许」按钮', async () => {
    installMediaDevices([{ label: 'Built-in Mic' }])
    render(<VoiceDeviceRow label="麦克风" value="" onPick={vi.fn()} onNote={vi.fn()} />)
    await waitFor(() => {
      expect(screen.getByRole('combobox')).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: t('voice.allow') })).toBeNull()
  })

  test('试一下：把结果交给面板底部那行', async () => {
    installMediaDevices([{ label: 'Built-in Mic' }], { failGetUserMedia: 'NotReadableError' })
    installAudioContext(0.1)
    const onNote = vi.fn()
    render(<VoiceDeviceRow label="麦克风" value="" onPick={vi.fn()} onNote={onNote} />)
    fireEvent.click(await screen.findByRole('button', { name: t('voice.test') }))
    await waitFor(() => {
      expect(onNote).toHaveBeenCalledWith({ tone: 'error', text: t('voice.testBusy') })
    })
  })
})
