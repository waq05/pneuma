/**
 * 生成 `src/packages/ui-settings/ui/search-pinyin-keys.json`：设置搜索用的拼音 key 预生成表。
 *
 * 为什么预生成而不是运行时 import `pinyin-pro`：设置插件的 web 产物是单文件 CJS 工厂
 * （`lib/ui/plugins/<id>/client.js`，由插件装载器交给受控 `require` 执行），动态 `import()`
 * 会被 Rollup 拆成额外的 chunk 并经 `require('./chunk.cjs')` 引入——装载器既不提供该模块、
 * 构建脚本也只复制 `client.js`，运行期只能降级。而把 `pinyin-pro` 内联回 `client.js`
 * 又会让约 500KB 词典随页面加载执行。这里只对设置标签/标题预生成 `[全拼, 首字母]` 两张
 * 小表，体积约几十 KB，运行时同步查表即可。
 *
 * 用法（改了设置标签/标题后重跑；`search.spec.ts` 有覆盖断言提醒）：
 *   node ui-shell/scripts/gen-settings-search-pinyin.mjs
 *
 * @module dsc-ui-shell/scripts/gen-settings-search-pinyin
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pinyin } from 'pinyin-pro'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const packagesDir = join(repoRoot, 'src', 'packages')
const uiSettingsDir = join(packagesDir, 'ui-settings')
const outFile = join(uiSettingsDir, 'ui', 'search-pinyin-keys.json')
const HAS_HAN = /\p{Script=Han}/u

/** 收集所有语言包中 `.label` / `.title` 结尾的中文值，以及虚拟页显式引用的 labelKey / titleKey。 */
function collectLabels() {
  const labels = new Set()
  const add = (value) => {
    if (typeof value === 'string' && HAS_HAN.test(value)) labels.add(value)
  }
  const flatten = (value, prefix, out) => {
    if (typeof value === 'string') {
      out.push([prefix, value])
      return out
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        flatten(inner, prefix === '' ? key : `${prefix}.${key}`, out)
      }
    }
    return out
  }
  for (const dir of readdirSync(packagesDir)) {
    const localeDir = join(packagesDir, dir, 'locale')
    if (!existsSync(localeDir)) continue
    for (const file of readdirSync(localeDir)) {
      if (!/zh\.json$/.test(file)) continue
      let doc
      try {
        doc = JSON.parse(readFileSync(join(localeDir, file), 'utf8'))
      } catch {
        continue
      }
      for (const [key, value] of flatten(doc, '', [])) {
        if (/(^|\.)(label|title)$/.test(key) || /labelKey|titleKey/.test(key)) add(value)
      }
    }
  }
  const uiSource = readFileSync(join(uiSettingsDir, 'ui', 'ui.tsx'), 'utf8')
  const zhLocale = JSON.parse(readFileSync(join(uiSettingsDir, 'locale', 'ui.zh.json'), 'utf8'))
  for (const match of uiSource.matchAll(/(?:labelKey|titleKey):\s*'([^']+)'/g)) {
    add(zhLocale[match[1]])
  }
  return [...labels].sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'))
}

const table = {}
for (const label of collectLabels()) {
  const syllables = pinyin(label, { toneType: 'none', type: 'array' })
  table[label] = [syllables.join('').toLowerCase(), syllables.map((part) => part[0] ?? '').join('').toLowerCase()]
}

writeFileSync(outFile, `${JSON.stringify(table, null, 2)}\n`, 'utf8')
console.log(`[gen-settings-search-pinyin] ${String(Object.keys(table).length)} 条标签 → ${outFile}`)
