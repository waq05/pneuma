/**
 * dsh 兼容解析钩子的代数戳与注册前置（`core/dsh-compat/resolve-hook.ts`）。
 *
 * 不在这里真的 import 插件（那会把全局 hooks 装进测试进程）；钉的是可观察的约定：
 * 代数从 0 起、每次换代 +1；缺应用根时注册要响亮失败；重复登记不抛。
 *
 * @module dsc/core/dsh-compat/resolve-hook.spec
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import {
  bumpGeneration,
  currentGeneration,
  ensureResolveHook,
  registerGenerationRoot,
  runtimeSpecifierUrl,
  setResolveHookAppRoot,
} from './resolve-hook.js'

describe('代数戳', () => {
  test('0 代是启动态，每次 bump +1', () => {
    expect(currentGeneration()).toBe(0)
    expect(bumpGeneration()).toBe(1)
    expect(currentGeneration()).toBe(1)
    expect(bumpGeneration()).toBe(2)
  })
})

describe('ensureResolveHook 的前置与幂等', () => {
  test('缺应用根：抛一句说清怎么办', () => {
    expect(() => ensureResolveHook([])).toThrow(/缺少应用安装目录/)
  })

  test('登记空目录不抛；注册一次之后再调只追加解析根', () => {
    const app = mkdtempSync(join(tmpdir(), 'dsc-resolve-hook-'))
    setResolveHookAppRoot(app)
    expect(() => registerGenerationRoot('')).not.toThrow()
    expect(() => registerGenerationRoot(join(app, 'lib', 'packages', 'x'))).not.toThrow()
    expect(() => ensureResolveHook([join(app, 'plugins')], app)).not.toThrow()
    expect(() => ensureResolveHook([join(app, 'other')], app)).not.toThrow()
  })
})

describe('runtimeSpecifierUrl 路径边界', () => {
  test('正常子路径映射到 lib 真实文件；.. / 反斜杠 / 绝对路径拒绝', () => {
    const app = mkdtempSync(join(tmpdir(), 'dsc-resolve-hook-url-'))
    const libDir = join(app, 'lib')
    const runtimeDir = join(libDir, 'node_modules', '@pneuma', 'runtime')
    mkdirSync(join(libDir, 'core'), { recursive: true })
    writeFileSync(join(libDir, 'core', 'x.js'), 'export {}\n')
    const mapped = runtimeSpecifierUrl('@pneuma/runtime/core/x.js', runtimeDir)
    expect(mapped).not.toBeNull()
    expect(fileURLToPath(mapped ?? '')).toBe(join(libDir, 'core', 'x.js'))
    expect(runtimeSpecifierUrl('@pneuma/runtime/core/../../secret.js', runtimeDir)).toBeNull()
    expect(runtimeSpecifierUrl('@pneuma/runtime/core/..\\..\\secret.js', runtimeDir)).toBeNull()
    expect(runtimeSpecifierUrl('@pneuma/runtime/../../secret.js', runtimeDir)).toBeNull()
    expect(runtimeSpecifierUrl('@pneuma/runtime//etc/passwd', runtimeDir)).toBeNull()
    expect(runtimeSpecifierUrl('@pneuma/runtime/C:/Windows/x.js', runtimeDir)).toBeNull()
  })
})
