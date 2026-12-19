/**
 * 设置 → 语音输入 的「麦克风」那一行：设备下拉 + 允许按钮 + 试一下。
 *
 * ## 为什么这一行是壳自己画的，而不是宿主声明一个普通下拉
 *
 * 设备清单只存在于页面里（`navigator.mediaDevices.enumerateDevices()`）。宿主在 Node 里
 * 枚举不到，所以它在字段声明里只给一条「系统默认」，真正的选项由这里现枚举填进去。
 * 认的判据是「分区 id 是 voice 且字段 key 是 device」——与 info 行上按动作 id 相认是同一
 * 种做法（认不出就不画，旧壳遇到新宿主不会画出一颗点不动的按钮）。
 *
 * ## 为什么需要「允许并列出设备」
 *
 * 没拿到麦克风权限时，Chromium 照样返回 `audioinput` 条目，但 `label` 全是空串。空名字
 * 既显示不出来也没法存（存下来下次匹配不到），所以列表必须以「先允许一次」为前提。
 *
 * ## 为什么设备名当值，而不是 deviceId
 *
 * deviceId 由浏览器按 origin 派生，而界面服务的端口每次启动都不同（`webserver` 的
 * `pickPort` 缺省 0），origin 一变 deviceId 就失效；设备名跨 origin 稳定。同名设备只留
 * 第一个——这是这个取舍的代价，写在这里免得后人以为是漏了。
 *
 * @module dsc-ui-settings/ui/voice-device
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { classifyGetUserMediaError, createT } from '@dsc/ui'
import { Select } from '@dsc/ui-primitives'
import { SearchRow } from './search-target'
import zh from '../locale/ui.zh.json'
import en from '../locale/ui.en.json'

const t = createT({ zh, en })

/** 试音采多久：够听到几个音节，又不至于让人以为点坏了。 */
export const MIC_TEST_MS = 1500

/**
 * 试音的静音线（满量程 1，约 -50 dBFS）：
 * 比「录音太轻」那条线更宽松也无妨——这里只回答「这个设备到底出不出声」。
 */
export const MIC_TEST_QUIET_PEAK = 0.00316

/** 下拉选项（与设置字段的 `SettingsOption` 同形，省一次转换）。 */
export interface MicOption {
  value: string
  label: string
}

/** 列表里的一项设备（只取这里要用的两个字段，测试好造假）。 */
export interface MicDeviceLike {
  label: string
}

/**
 * 把枚举结果变成下拉选项。
 *
 * 规则三条：
 *   1. 第一项永远是「系统默认」（空值）；
 *   2. 没名字的设备（未授权）不进选项——选了也存不下；
 *   3. 当前选中的设备名不在列表里时补一条并标「不在线」，否则下拉会显示空白，
 *      用户以为自己没选过。
 *
 * @param devices - `enumerateDevices()` 里 `kind === 'audioinput'` 的那些
 * @param selected - 当前存着的设备名（空串 = 系统默认）
 */
export function micOptions(devices: readonly MicDeviceLike[], selected: string): MicOption[] {
  const options: MicOption[] = [{ value: '', label: t('voice.device.auto') }]
  for (const device of devices) {
    const label = device.label.trim()
    if (label === '') continue
    if (options.some((option) => option.value === label)) continue
    options.push({ value: label, label })
  }
  if (selected !== '' && !options.some((option) => option.value === selected)) {
    options.push({ value: selected, label: t('voice.device.gone', { device: selected }) })
  }
  return options
}

/**
 * 设备到底有没有名字：全空说明还没授权（Chromium 的隐私限制）。
 *
 * 一个设备都没有时返回 false——那是「没有麦克风」，该说「找不到设备」，不是「去允许」。
 */
export function needsMicPermission(devices: readonly MicDeviceLike[]): boolean {
  return devices.length > 0 && devices.every((device) => device.label.trim() === '')
}

/** 试音结果：要么给峰值，要么给一句分类（分类沿用录音那条 `classifyGetUserMediaError`）。 */
export type MicTestResult = { ok: true; peak: number } | { ok: false; code: string }

/** 浏览器有没有这套接口（非安全上下文的页面上 `mediaDevices` 是 undefined）。 */
function mediaDevices(): MediaDevices | null {
  const media = navigator.mediaDevices
  return media === undefined || typeof media.enumerateDevices !== 'function' ? null : media
}

/** 只留输入设备。 */
async function listAudioInputs(): Promise<MediaDeviceInfo[]> {
  const media = mediaDevices()
  if (media === null) throw new Error(t('voice.unsupported'))
  const devices = await media.enumerateDevices()
  return devices.filter((device) => device.kind === 'audioinput')
}

/**
 * 按设备名打开一次麦克风、采 {@link MIC_TEST_MS} 毫秒、报峰值。
 *
 * 为什么先 enumerate 再开：`getUserMedia` 的 `deviceId` 只认 ID，而配置里存的是名字。
 * 名字找不到就原样throws `NotFoundError`（等价于「这个设备不在线」），由调用方分类。
 *
 * 用 `AnalyserNode` 而不是 AudioWorklet：这里只要一个峰值，起一个 worklet 又要拼 Blob
 * 又要等模块加载，成本远超收益。
 */
export async function testMic(deviceLabel: string): Promise<MicTestResult> {
  const inputs = await listAudioInputs()
  const target = deviceLabel === '' ? undefined : inputs.find((device) => device.label.trim() === deviceLabel)
  if (deviceLabel !== '' && target === undefined) return { ok: false, code: 'NotFoundError' }
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: target === undefined ? true : { deviceId: { exact: target.deviceId } },
    })
  } catch (error: unknown) {
    const name = error instanceof DOMException || error instanceof Error ? error.name : ''
    return { ok: false, code: classifyGetUserMediaError(name) }
  }
  const context = new AudioContext()
  try {
    const analyser = context.createAnalyser()
    analyser.fftSize = 2048
    context.createMediaStreamSource(stream).connect(analyser)
    const buffer = new Float32Array(analyser.fftSize)
    let peak = 0
    const deadline = Date.now() + MIC_TEST_MS
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100)
      })
      analyser.getFloatTimeDomainData(buffer)
      for (const value of buffer) {
        const abs = value < 0 ? -value : value
        if (abs > peak) peak = abs
      }
    }
    return { ok: true, peak }
  } finally {
    for (const track of stream.getTracks()) track.stop()
    void context.close().catch(() => undefined)
  }
}

/** 试音结果 → 一句给用户的话。分类不在这里解析错误文案，只按码分流。 */
export function micTestText(result: MicTestResult): { tone: 'ok' | 'error'; text: string } {
  if (result.ok) {
    const db = result.peak <= 0 ? '-∞' : String(Math.round(20 * Math.log10(result.peak)))
    return result.peak < MIC_TEST_QUIET_PEAK
      ? { tone: 'error', text: t('voice.testQuiet', { db }) }
      : { tone: 'ok', text: t('voice.testOk', { db }) }
  }
  if (result.code === 'permission_denied') return { tone: 'error', text: t('voice.testPermission') }
  if (result.code === 'device_missing') return { tone: 'error', text: t('voice.testMissing') }
  if (result.code === 'device_busy') return { tone: 'error', text: t('voice.testBusy') }
  return { tone: 'error', text: t('voice.testFailed', { message: result.code }) }
}

/** 麦克风这一行的 props。 */
export interface VoiceDeviceRowProps {
  /** 搜索定位用的稳定行 id（与搜索索引一致；单独渲染时可省略）。 */
  searchId?: string
  label: string
  help?: string
  /** 当前存着的设备名（空串 = 系统默认）。 */
  value: string
  /** 选中一个设备（名字；空串 = 回到系统默认）。 */
  onPick: (device: string) => void
  /** 把试音结果写到设置面板底部那一行。 */
  onNote: (note: { tone: 'ok' | 'error'; text: string } | null) => void
}

/** 麦克风下拉那一行（壳认得 `voice` 分区的 `device` 字段时画这一份）。 */
export function VoiceDeviceRow(props: VoiceDeviceRowProps): ReactNode {
  const [devices, setDevices] = useState<MicDeviceInfoLite[]>([])
  const [busy, setBusy] = useState<'list' | 'test' | null>(null)
  const [error, setError] = useState('')
  /** 卸载后不再 setState（试音要 1.5 秒，用户可能中途走开）。 */
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const list = useCallback((askPermission: boolean): void => {
    setBusy('list')
    setError('')
    void (async () => {
      try {
        // 先要权限：不要的话回读到的 label 全是空串，列表等于空的。
        if (askPermission) {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
          for (const track of stream.getTracks()) track.stop()
        }
        const inputs = await listAudioInputs()
        if (!aliveRef.current) return
        setDevices(inputs.map((device) => ({ label: device.label })))
      } catch (caught: unknown) {
        if (!aliveRef.current) return
        const name = caught instanceof DOMException || caught instanceof Error ? caught.name : ''
        const message = caught instanceof Error ? caught.message : String(caught)
        // 权限被拒是常见结果，不当红色错误刷屏：把「去允许」那句话留在原地即可。
        setError(classifyGetUserMediaError(name) === 'permission_denied' ? '' : message)
      } finally {
        if (aliveRef.current) setBusy(null)
      }
    })()
  }, [])

  // 挂载时先无条件枚举一次：授权过的机器上一打开就有设备名，没过权限的会露出「允许」按钮。
  useEffect(() => {
    list(false)
  }, [list])

  // 插拔设备时重列（USB 麦克风、蓝牙耳机）。
  useEffect(() => {
    const media = mediaDevices()
    if (media === null) return
    const onChange = (): void => {
      list(false)
    }
    media.addEventListener('devicechange', onChange)
    return () => {
      media.removeEventListener('devicechange', onChange)
    }
  }, [list])

  const runTest = (): void => {
    setBusy('test')
    props.onNote(null)
    void testMic(props.value)
      .then((result) => {
        if (aliveRef.current) props.onNote(micTestText(result))
      })
      .catch((caught: unknown) => {
        if (aliveRef.current) {
          props.onNote({ tone: 'error', text: t('voice.testFailed', { message: caught instanceof Error ? caught.message : String(caught) }) })
        }
      })
      .finally(() => {
        if (aliveRef.current) setBusy(null)
      })
  }

  const options = micOptions(devices, props.value)
  const askPermission = needsMicPermission(devices)
  return (
    <SearchRow id={props.searchId} className="setting-row">
      <div className="setting-text">
        <div className="setting-label">{props.label}</div>
        {props.help === undefined ? null : <div className="setting-help">{props.help}</div>}
        {error === '' ? null : <div className="setting-help">{error}</div>}
        {askPermission ? <div className="setting-help">{t('voice.needPermission')}</div> : null}
      </div>
      <div className="setting-control">
        <Select
          className="setting-select"
          ariaLabel={props.label}
          value={props.value}
          options={options}
          onPick={(next) => {
            if (next !== props.value) props.onPick(next)
          }}
        />
        {askPermission ? (
          <button type="button" className="text-btn" disabled={busy !== null} onClick={() => list(true)}>
            {t('voice.allow')}
          </button>
        ) : null}
        <button type="button" className="text-btn" disabled={busy !== null} onClick={runTest}>
          {busy === 'test' ? t('voice.testing') : t('voice.test')}
        </button>
      </div>
    </SearchRow>
  )
}

/** 只记 label 的输入设备（`MediaDeviceInfo` 太大，也没必要把 deviceId 带进 state）。 */
interface MicDeviceInfoLite {
  label: string
}
