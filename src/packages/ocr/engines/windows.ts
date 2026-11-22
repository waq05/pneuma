/**
 * windows 引擎：调系统自带的 WinRT `Windows.Media.Ocr`，一次 PowerShell 子进程，零 npm 依赖。
 *
 * 风格照 `src/packages/computer-use/desktop-control.ts`：`powershell.exe -NoProfile`
 * 起一个进程、把结果用 Base64 包成一行纯 ASCII 输出（中文经 stdout 会被控制台代码页
 * 转坏，Base64 是这里最省事的无损通道）。WinRT 的异步调用要在 Windows PowerShell 5.1
 * 里用 `System.WindowsRuntimeSystemExtensions.AsTask` 反射桥接，见 {@link POWERSHELL_BOOT}。
 *
 * `available()` 探测系统 OCR 语言包：没有语言包时 `Windows.Media.Ocr` 装了也没法识别，
 * 提示里直接给「设置 → 时间和语言 → 语言和区域」的装法。非 Windows 一律不可用。
 *
 * @module @pneuma/ocr/engines/windows
 */
import { spawn } from 'node:child_process'
import { errText } from '@pneuma/runtime/core/err-text.js'
import type { OcrEngine, OcrInput, OcrResult } from '../engines.js'

/** 一次 PowerShell 子进程的上限：OCR 大图会慢，给 60 秒。 */
const POWERSHELL_TIMEOUT_MS = 60_000

/** 语言包探测结果缓存多久（同一进程里设置页连点「测试」不必每次都起进程）。 */
const PROBE_CACHE_MS = 60_000

/** 跑一段 PowerShell 并拿 stdout（超时杀进程；signal 中断也杀）。 */
export type WindowsPowerShellRunner = (script: string, timeoutMs: number, signal: AbortSignal) => Promise<string>

/** 造 windows 引擎的依赖。 */
export interface WindowsEngineOptions {
  /** 设置页与通知里显示的名字。 */
  label: string
  /** 注入平台判断（测试用）；缺省 `process.platform`。 */
  platform?: () => string
  /** 注入 PowerShell 通道（测试用）；缺省 {@link runPowerShell}。 */
  runPowerShell?: WindowsPowerShellRunner
  /** 注入时钟（测试用）。 */
  now?: () => number
}

/** PowerShell 单引号字符串转义（单引号里写两个单引号）。 */
function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`
}

/**
 * WinRT + 异步桥接的前置脚本（探测与识别共用）。
 *
 * `AsTask` 是泛型方法，要按 WinRT 异步操作的结果类型 `MakeGenericMethod` 一次，
 * 所以先把所有用得到的类型都 `[Type,Assembly,ContentType=WindowsRuntime]` 载一遍。
 */
const POWERSHELL_BOOT = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($operation, $resultType) {
  $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $task.Wait(-1) | Out-Null
  $task.Result
}
function Emit([string]$payload) {
  $bytes = [Text.Encoding]::UTF8.GetBytes($payload)
  Write-Output ('OCRRESULT:' + [Convert]::ToBase64String($bytes))
}`

/** 探测脚本：输出本机可用的 OCR 语言标签（`OK|zh-Hans-CN|en-US`）。 */
const PROBE_SCRIPT = `${POWERSHELL_BOOT}
try {
  $tags = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
  Emit ('OK|' + ($tags -join '|'))
} catch {
  Emit ('ERR|' + $_.Exception.Message)
}`

/** 生成识别脚本：把图片路径与语言标签作为字面量嵌进脚本。 */
function recognizeScript(imagePath: string, languageTag: string): string {
  return `${POWERSHELL_BOOT}
try {
  $path = ${psQuote(imagePath)}
  $tag = ${psQuote(languageTag)}
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  if ($tag -ne '') {
    $language = New-Object Windows.Globalization.Language $tag
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
  } else {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($null -eq $engine) { throw '系统没有可用的 OCR 语言包' }
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @($result.Lines | ForEach-Object { $_.Text })
  Emit ('OK|' + ($lines -join [char]10))
} catch {
  Emit ('ERR|' + $_.Exception.Message)
}`
}

/** 解一行 `OCRRESULT:<base64>`；不是这个形状就抛错（子进程输出被别的日志污染时也能查）。 */
function decodePayload(stdout: string): { ok: boolean; data: string } {
  const line = stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith('OCRRESULT:'))
  if (line === undefined) {
    const preview = stdout.trim().slice(0, 300)
    throw new Error(`Windows OCR 没有返回结果（PowerShell 输出：${preview === '' ? '空' : preview}）`)
  }
  const text = Buffer.from(line.slice('OCRRESULT:'.length), 'base64').toString('utf8')
  const split = text.indexOf('|')
  if (split < 0) throw new Error(`Windows OCR 返回了认不出的结果：${text.slice(0, 300)}`)
  return { ok: text.slice(0, split) === 'OK', data: text.slice(split + 1) }
}

/** 跑一段 PowerShell 并取 stdout（照 desktop-control 的同名函数：超时/中断都杀进程）。 */
export function runPowerShell(script: string, timeoutMs: number, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true },
    )
    let out = ''
    let err = ''
    let settled = false
    const finish = (run: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      run()
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(() => reject(new Error(`Windows OCR 超时（${Math.round(timeoutMs / 1000)} 秒没返回）`)))
    }, timeoutMs)
    const onAbort = (): void => {
      child.kill()
      finish(() => reject(new Error('Windows OCR 已取消（用户中断了这一轮）')))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      finish(() => reject(new Error(`Windows OCR 起不了 PowerShell：${errText(error)}`)))
    })
    child.on('close', (code) => {
      finish(() => {
        if (code === 0 && out.trim() !== '') resolve(out)
        else if (code === 0) resolve(out)
        else reject(new Error(err.trim() !== '' ? err.trim() : `powershell 退出码 ${String(code)}`))
      })
    })
  })
}

/**
 * 按语言挑一个系统语言标签。
 *
 * @param lang - 设置里的 `auto` / `chi_sim` / `eng`
 * @param languages - `available()` 探到的标签（如 `zh-Hans-CN`、`en-US`）
 * @returns 空串 = 交给系统按用户首选语言挑（`auto`，或这个语言没有匹配的语言包）
 */
export function pickLanguageTag(lang: string | undefined, languages: readonly string[]): string {
  if (lang === 'chi_sim') {
    return (
      languages.find((tag) => /^zh/i.test(tag) && /hans|cn/i.test(tag)) ??
      languages.find((tag) => /^zh/i.test(tag)) ??
      ''
    )
  }
  if (lang === 'eng') return languages.find((tag) => /^en/i.test(tag)) ?? ''
  return ''
}

/** 没有可用语言包时的装法提示（设置页「测试」与回落通知共用）。 */
const INSTALL_HINT =
  '装法：设置 → 时间和语言 → 语言和区域 → 添加语言（中文或英文），在该语言的“可选功能”里勾上“光学字符识别 / OCR”，装完重开 numa'

/**
 * WinRT 中文 OCR 会在每个汉字之间插空格（`你 好 ， 识 图`）。
 * 只合并「汉字 / 中文标点」之间的空白：中英混排时英文单词之间的空格照旧保留。
 */
export function normalizeCjkSpacing(text: string): string {
  return text.replace(
    /([\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])[ \t]+(?=[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef])/g,
    '$1',
  )
}

/** 建 windows 引擎。非 Windows 或没有语言包时 `available()` 为假。 */
export function createWindowsEngine(options: WindowsEngineOptions): OcrEngine {
  const platform = options.platform ?? ((): string => process.platform)
  const run = options.runPowerShell ?? runPowerShell
  const now = options.now ?? Date.now
  /** 语言包探测缓存：{ 探测时刻, 标签清单 }；null = 还没探过。 */
  let probeCache: { at: number; tags: string[] } | null = null

  /** 探一次语言包（60 秒内复用）；进程起不来直接抛给调用方折成一句话。 */
  const probeLanguages = async (signal: AbortSignal): Promise<string[]> => {
    const cached = probeCache
    const at = now()
    if (cached !== null && at - cached.at < PROBE_CACHE_MS) return cached.tags
    const payload = decodePayload(await run(PROBE_SCRIPT, 20_000, signal))
    if (!payload.ok) throw new Error(payload.data)
    const tags = payload.data.split('|').filter((tag) => tag !== '')
    probeCache = { at, tags }
    return tags
  }

  return {
    id: 'windows',
    label: options.label,
    async available() {
      if (platform() !== 'win32') return false
      try {
        return (await probeLanguages(new AbortController().signal)).length > 0
      } catch {
        // 探测失败（PowerShell 被策略禁掉、WinRT 组件缺失）同样算不可用，原因留到
        // unavailableReason 里再说一遍——这里只回答「能不能用」。
        return false
      }
    },
    async unavailableReason() {
      if (platform() !== 'win32') return 'Windows 本地 OCR 只在 Windows 上可用（当前系统不是 Windows）'
      try {
        const tags = await probeLanguages(new AbortController().signal)
        if (tags.length === 0) return `系统没有装 OCR 语言包（Windows.Media.Ocr 可用但没有识别语言）。${INSTALL_HINT}`
        // 正常情况不该走到这里（available() 为真时不问原因）；被直接问到了就如实说。
        return `语言包正常（${tags.join('、')}）`
      } catch (error: unknown) {
        return `系统 OCR 起不来：${errText(error)}。${INSTALL_HINT}`
      }
    },
    async recognize(input: OcrInput, ctx): Promise<OcrResult> {
      const started = now()
      if (platform() !== 'win32') throw new Error('Windows 本地 OCR 只在 Windows 上可用')
      const tags = await probeLanguages(ctx.signal)
      if (tags.length === 0) throw new Error(`系统没有装 OCR 语言包。${INSTALL_HINT}`)
      const tag = pickLanguageTag(input.lang, tags)
      if (input.lang !== undefined && input.lang !== 'auto' && tag === '') {
        throw new Error(`系统没有装「${input.lang}」对应的 OCR 语言包（现有：${tags.join('、')}）。${INSTALL_HINT}`)
      }
      const payload = decodePayload(await run(recognizeScript(input.imagePath, tag), POWERSHELL_TIMEOUT_MS, ctx.signal))
      if (!payload.ok) throw new Error(`Windows OCR 失败：${payload.data}`)
      return {
        text: normalizeCjkSpacing(payload.data),
        engine: 'windows',
        ms: now() - started,
      }
    },
  }
}
