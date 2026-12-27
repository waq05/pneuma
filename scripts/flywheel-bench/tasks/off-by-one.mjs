/**
 * 任务：修一个 off-by-one。
 *
 * 为什么拿它当第一题：它是「模型明明会写、但边界写错」的典型，判分只看行为不看写法，
 * 不会因为模型把 `- 1` 改成别的等价写法而误判。
 */
export default {
  id: 'off-by-one',
  suite: 'smoke',
  prompt: [
    '`sum.mjs` 里的 `sum` 少加了最后一个元素：`sum([1, 2, 3])` 现在返回 3，应该返回 6。',
    '修好它，别改函数签名，也别碰其他文件。',
  ].join('\n'),
  seed: {
    'sum.mjs': [
      'export function sum(values) {',
      '  let total = 0',
      '  for (let index = 0; index < values.length - 1; index += 1) total += values[index]',
      '  return total',
      '}',
      '',
    ].join('\n'),
  },
  solution: {
    'sum.mjs': [
      'export function sum(values) {',
      '  let total = 0',
      '  for (const value of values) total += value',
      '  return total',
      '}',
      '',
    ].join('\n'),
  },
  async check({ load }) {
    const module = await load('sum.mjs')
    if (typeof module.sum !== 'function') {
      return { status: 'model_failed', detail: 'sum.mjs 没有导出 sum 函数' }
    }
    const cases = [
      [[1, 2, 3], 6],
      [[], 0],
      [[5], 5],
      [[-1, 1], 0],
    ]
    for (const [input, expected] of cases) {
      const actual = module.sum(input)
      if (actual !== expected) {
        return { status: 'model_failed', detail: `sum(${JSON.stringify(input)}) 返回 ${String(actual)}，应为 ${String(expected)}` }
      }
    }
    return { status: 'resolved', detail: '四个用例都对（含空数组与单元素）' }
  },
}
