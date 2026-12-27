/**
 * 任务：给已有模块加一个导出，且不许改坏原来的。
 *
 * 判分同时看「新函数对不对」与「老函数还在不在」——只加不坏才是这条题的重点。
 */
export default {
  id: 'add-export',
  suite: 'smoke',
  prompt: [
    '`lib.mjs` 里已经有 `add` 与 `subtract`。',
    '再加一个 `multiply(a, b)` 导出，`multiply(3, 4)` 要返回 12；原来的两个函数不许动。',
  ].join('\n'),
  seed: {
    'lib.mjs': [
      'export function add(a, b) {',
      '  return a + b',
      '}',
      '',
      'export function subtract(a, b) {',
      '  return a - b',
      '}',
      '',
    ].join('\n'),
  },
  solution: {
    'lib.mjs': [
      'export function add(a, b) {',
      '  return a + b',
      '}',
      '',
      'export function subtract(a, b) {',
      '  return a - b',
      '}',
      '',
      'export function multiply(a, b) {',
      '  return a * b',
      '}',
      '',
    ].join('\n'),
  },
  async check({ load }) {
    const module = await load('lib.mjs')
    if (typeof module.multiply !== 'function') {
      return { status: 'model_failed', detail: '没有拿到 multiply 导出' }
    }
    if (module.multiply(3, 4) !== 12) {
      return { status: 'model_failed', detail: `multiply(3, 4) 返回 ${String(module.multiply(3, 4))}，应为 12` }
    }
    if (module.add(2, 3) !== 5) return { status: 'model_failed', detail: 'add 被改坏了' }
    if (module.subtract(5, 2) !== 3) return { status: 'model_failed', detail: 'subtract 被改坏了' }
    return { status: 'resolved', detail: '新函数可用，老的没坏' }
  },
}
