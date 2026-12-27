/**
 * S3 启动分段：在 `createKernel()` 前后用 Node 内置 CPU profiler 采样，把 B1 的
 * 会话启动拆成可归因的几段（插件热更扫描、manifest/registry、动态 import、apply、
 * 配置读取、会话就绪等）。
 *
 * ## 口径
 *
 * - 与 B1 同一入口、同一隔离主目录、同一假端点；差别是计时区间同时开着
 *   `inspector.Profiler`（只覆盖 `createKernel()` 这一段，不含进程与模块导入）。
 *   `value` 是**带 CPU 采样的启动墙钟**，与 B1 同向但不做绝对值对齐；采样本身有
 *   少量开销，`profileMs` 也可能略大于墙钟（采样窗口跨过起止边界）。
 * - `value` = `createKernel()` 墙钟毫秒，与 B1 同义；`detail.breakdownMs` 是按采样
 *   栈归因的 CPU 毫秒（CPU 采样不含纯等待 I/O，所以各段之和通常小于墙钟）。
 * - 分类按祖先栈优先级取：热更扫描 > 配置 > manifest/registry > 动态 import >
 *   apply > 其余 loader > 会话 > cordis > 通用模块加载 > fs > 其它。同一次采样只
 *   进一个桶，不重复计数；粗分出「哪一段值得动」用，不替代逐函数 profile 细看。
 *
 * @module tests/bench/s3-startup-phases
 */
import { Session } from 'node:inspector'
import { rmSync } from 'node:fs'
import { createTempHome, disposeKernel, emitResult, fail, libUrl, prepareHome, testConfig } from './helpers.mjs'

const ID = 's3-startup-phases'
const LABEL = 'S3 启动分段'

/** inspector 的 `post` 回调转 Promise。 */
function post(session, method, params = {}) {
  return new Promise((resolvePost, rejectPost) => {
    session.post(method, params, (error, result) => {
      if (error !== null && error !== undefined) rejectPost(error)
      else resolvePost(result)
    })
  })
}

/** 帧的短名：去掉文件路径前缀，只留仓库内相对路径或 node 内置模块名。 */
function frameLabel(frame) {
  const url = String(frame.url ?? '').replace(/^.*\/dsc\//, '')
  const fn = frame.functionName || '(anon)'
  return url === '' ? fn : `${fn} @ ${url}:${(frame.lineNumber ?? 0) + 1}`
}

/** 按祖先栈做互斥分类；返回桶名。规则顺序就是优先级。 */
function classifyChain(chain) {
  const some = (predicate) => chain.some(predicate)
  const hasUrl = (part) => some((frame) => String(frame.url).includes(part))
  const hasFn = (names) => some((frame) => names.includes(frame.functionName))
  const isPluginLoader = hasUrl('lib/core/plugin-loader.js')
  const isModuleLoader = some((frame) => String(frame.url).startsWith('node:internal/modules'))

  if (
    hasUrl('lib/core/plugin-watch.js') ||
    hasFn(['startPluginHotUpdate', 'startPluginWatch', 'createPluginWatch', 'buildLibraryGraph', 'ensureGraph', 'listSourceFiles'])
  ) {
    return 'pluginWatch'
  }
  if (
    hasFn(['readConfig', 'readUiConfig', 'migrateFromDsh', 'languageOfConfigFile']) ||
    hasUrl('lib/core/config.js') ||
    hasUrl('lib/core/config-store.js') ||
    hasUrl('lib/core/plugin-locale.js') ||
    hasUrl('lib/core/migrate.js')
  ) {
    return 'config'
  }
  if (
    hasUrl('lib/core/plugin-registry.js') ||
    hasFn([
      'resolveBundleTarget',
      'resolvePackageRow',
      'manifestOfFile',
      'pluginDisplayOf',
      'readJsonObject',
      'readPatchFile',
      'applyPatchLayers',
      'readPluginEntries',
    ])
  ) {
    return 'pluginMeta'
  }
  if (
    hasFn(['importPluginModule', 'inspectPluginModule', 'importModuleDynamicallyCallback', 'defaultImportModuleDynamicallyForModule']) ||
    (isPluginLoader && isModuleLoader)
  ) {
    return 'pluginImport'
  }
  if (some((frame) => frame.functionName === 'apply' && String(frame.url).includes('lib/core/plugin-loader.js'))) {
    return 'pluginApply'
  }
  if (isPluginLoader) return 'pluginLoader'
  if (hasUrl('lib/packages/session/index.js') || hasUrl('lib/core/session.js')) return 'session'
  if (hasUrl('@deepseek-ai/cordis')) return 'cordis'
  if (isModuleLoader) return 'moduleLoader'
  if (
    hasUrl('node:fs') ||
    hasFn(['readFileUtf8', 'readdir', 'existsSync', 'open', 'openSync', 'lstat', 'stat', 'internalModuleStat', 'readPackageJSON'])
  ) {
    return 'fs'
  }
  return 'other'
}

/** 把 cpuprofile 折成分类毫秒表 + 最热的叶子帧列表。 */
function analyzeProfile(profile) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const parentOf = new Map()
  for (const node of profile.nodes) {
    for (const child of node.children ?? []) parentOf.set(child, node.id)
  }
  const selfUs = new Map()
  const samples = profile.samples ?? []
  const deltas = profile.timeDeltas ?? []
  for (let index = 0; index < samples.length; index += 1) {
    const id = samples[index]
    const delta = deltas[index] ?? 1000
    selfUs.set(id, (selfUs.get(id) ?? 0) + delta)
  }

  const buckets = new Map()
  const leafTotals = new Map()
  let totalUs = 0
  for (const [id, us] of selfUs) {
    const chain = []
    const seen = new Set()
    let current = id
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      const node = nodes.get(current)
      if (node === undefined) break
      chain.push(node.callFrame)
      current = parentOf.get(current)
    }
    if (chain.length === 0) continue
    totalUs += us
    const bucket = classifyChain(chain)
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + us)
    const leaf = frameLabel(chain[0])
    leafTotals.set(leaf, (leafTotals.get(leaf) ?? 0) + us)
  }

  const round = (us) => Math.round(us) / 1000
  const breakdownMs = {}
  for (const [bucket, us] of [...buckets].sort((left, right) => right[1] - left[1])) {
    breakdownMs[bucket] = round(us)
  }
  const topFrames = [...leafTotals]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 10)
    .map(([frame, us]) => ({ frame, ms: round(us) }))
  return { profileMs: round(totalUs), breakdownMs, topFrames }
}

createTempHome('dsc-bench-s3-')
prepareHome(process.env.HOME ?? process.env.USERPROFILE)
// createTempHome 已清理 DSC_HOME/DSC_PROFILE/DSC_HOT；这里再显式删一次 DSC_HOT 以防
// 调用方在之后重新注入（继承的 DSC_HOT=0 会跳过热更装配，让「启动更快」变成假象）。
delete process.env.DSC_HOT

const { createKernel, applicationRowFailures } = await import(libUrl('host/kernel.js'))
const config = testConfig('http://127.0.0.1:9')

let session = null
let ctx
let cleanup = true
try {
  session = new Session()
  session.connect()
  await post(session, 'Profiler.enable')
  await post(session, 'Profiler.start')

  const startedAt = performance.now()
  ctx = await createKernel({ config, resumeSessionPath: null, surface: 'none' })
  const elapsedMs = performance.now() - startedAt

  const stopped = await post(session, 'Profiler.stop')
  session.disconnect()
  session = null

  const current = ctx.session?.current?.()
  if (current === undefined || current === null || typeof current.filePath !== 'string' || current.filePath === '') {
    throw new Error('会话服务就绪后拿不到带 filePath 的会话')
  }
  if (typeof ctx.agent?.followup !== 'function') throw new Error('会话服务就绪后 ctx.agent.followup 不可用')
  if (typeof ctx.llm?.model !== 'string') throw new Error('内核装配后 llm 服务不可用')
  if (typeof ctx.tools?.list !== 'function') throw new Error('内核装配后 tools 服务不可用')
  if (typeof ctx.transcript?.getSnapshot !== 'function') throw new Error('内核装配后 transcript 服务不可用')
  const failures = applicationRowFailures()
  if (failures.length > 0) {
    throw new Error(`插件装配有 ${String(failures.length)} 行失败：${failures.map((item) => item.name).join('、')}`)
  }
  if (typeof stopped.profile !== 'object' || stopped.profile === null) throw new Error('Profiler.stop 没返回 profile')

  const analysis = analyzeProfile(stopped.profile)
  if (!(analysis.profileMs > 0) || Object.keys(analysis.breakdownMs).length === 0) {
    throw new Error(`Profiler 没有采到分段数据：profileMs=${String(analysis.profileMs)}`)
  }
  emitResult({
    id: ID,
    label: LABEL,
    metric: 'ms',
    value: Math.round(elapsedMs * 1000) / 1000,
    detail: {
      elapsedMs: Math.round(elapsedMs * 1000) / 1000,
      ...analysis,
    },
  })
} catch (error) {
  cleanup = false
  fail(`${LABEL}：${error instanceof Error ? error.message : String(error)}`)
} finally {
  if (session !== null) {
    try {
      session.disconnect()
    } catch {
      // 已断开就不管
    }
  }
  if (ctx !== undefined) await disposeKernel(ctx)
  if (cleanup) {
    const home = process.env.HOME ?? process.env.USERPROFILE
    if (home !== undefined) {
      try {
        rmSync(home, { recursive: true, force: true })
      } catch {
        // 清理失败不影响测量结果
      }
    }
  }
}
