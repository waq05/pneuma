/**
 * 工具入参的两种收口：路径收成绝对路径、必填字符串当场校验。
 *
 * `fs-tools` 与 `image-tool` 各抄过一份，逐字相同。抄两份的代价不是体积，
 * 是报错文案会分叉——模型看到的 `path 必须是非空字符串` 如果在一个工具里变成别的说法，
 * 它下次猜的参数形状就跟着变。
 *
 * @module dsc/core/tools/path-args
 */
import { isAbsolute, resolve } from 'node:path'

/** 把工具收到的 `path` 参数收成绝对路径；空串、纯空白与非字符串当场报错。首尾空白先 trim，与守卫链认路径的口径一致。 */
export function absPath(cwd: string, value: unknown): string {
  if (typeof value !== 'string') throw new Error('path 必须是非空字符串')
  const text = value.trim()
  if (text === '') throw new Error('path 必须是非空字符串')
  return isAbsolute(text) ? text : resolve(cwd, text)
}

/** 必填字符串参数；缺了就用调用方给的字段名报错。 */
export function stringArg(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error(`${name} 必须是字符串`)
  return value
}
