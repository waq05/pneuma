/**
 * DSH SDK 桥评测的六个任务：预置现场、给模型的自然语言要求、程序化判据。
 *
 * 为什么单独一个文件：`run.mjs` 只管「起进程、投递、等回合、记账」，任务本身
 * （预置什么文件、怎么判对错）与协议链路无关，分开放才好逐条改、逐条试。
 *
 * 判据一律看磁盘真实结果（跑 `node` / `python` / `git` 看退出码与输出），
 * 不看模型自述。模型说「我建好了」不算，`node hello.js` 打出 hello 才算。
 *
 * 每个任务三项：
 *   - `id`：命令行 `--tasks=` 认的编号；
 *   - `goal`：投给模型的自然语言要求（模型看不到本文件的判据）；
 *   - `setup(dir)`：往临时工作区预置文件，纯写盘；
 *   - `verify(dir)`：返回 `{ ok, detail }`，detail 是给人看的一句现场描述。
 *
 * @module dsc/scripts/dsh-sdk-eval/tasks
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 跑一条命令并收下输出。
 *
 * @param {string} command 可执行文件名（不经过 shell）。
 * @param {string[]} args 参数。
 * @param {string} cwd 工作目录。
 * @param {number} [timeout] 超时毫秒，默认 60 s。
 * @returns {{ code: number, out: string }} 退出码（拿不到按 -1）与合并后的输出。
 */
function run(command, args, cwd, timeout = 60_000) {
  const done = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  })
  return {
    code: done.status ?? -1,
    out: `${String(done.stdout ?? '')}${String(done.stderr ?? '')}`.trim(),
  }
}

/** 缓存的 Python 命令名：Windows 上常见 `python`，也可能只有 `py`。 */
let pythonName = null

/**
 * 找一条能用的 Python 命令。
 *
 * @returns {string | null} 命令名；一个都没有返回 null（任务 5 会据此判 FAIL 并说明原因）。
 */
function pythonCommand() {
  if (pythonName !== null) return pythonName
  for (const name of ['python', 'python3', 'py']) {
    const probe = spawnSync(name, ['--version'], { encoding: 'utf8', timeout: 20_000, windowsHide: true })
    if (probe.status === 0) {
      pythonName = name
      return name
    }
  }
  return null
}

/**
 * 在 `dir` 下写一个文件，目录不存在就先建。
 *
 * @param {string} dir 工作区根。
 * @param {string} rel 相对路径。
 * @param {string} text 内容。
 */
function put(dir, rel, text) {
  const full = join(dir, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text, 'utf8')
}

/**
 * 把一段输出压成一行、限长，给人看。
 *
 * @param {string} text 原始输出。
 * @param {number} [max] 上限字符数。
 * @returns {string} 单行摘要。
 */
function clip(text, max = 300) {
  const oneLine = String(text).split('\n').join(' ⏎ ')
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`
}

/** 任务 4 的输入数据：条数与最大值都写死，判据才好对。 */
const DATA = [3, 17, 42, 8, 23, 11, 99, 5]

/** 任务 5 那三处 bug 藏在这个脚本里：初值、整除、比较方向。 */
const BUGGY_PYTHON = `# stats.py —— 算一组数的总和、平均值、最大值
NUMBERS = [3, 17, 9, 22, 6]


def total(values):
    result = 1
    for value in values:
        result += value
    return result


def average(values):
    return total(values) // len(values)


def maximum(values):
    best = values[0]
    for value in values:
        if value < best:
            best = value
    return best


print("total=%d" % total(NUMBERS))
print("average=%.1f" % average(NUMBERS))
print("max=%d" % maximum(NUMBERS))
`

/** 三个任务的源码，写成常量便于一眼比对。 */
const WRONG_MATH = `function add(a, b) {
  return a - b
}

module.exports = { add }
`

const MATH_TEST = `const { add } = require('./math.js')

const cases = [
  [2, 3, 5],
  [-1, 1, 0],
  [0, 0, 0],
  [1.5, 2.5, 4],
]

for (const [a, b, expected] of cases) {
  const actual = add(a, b)
  if (actual !== expected) {
    console.error('add(' + String(a) + ', ' + String(b) + ') 得到 ' + String(actual) + '，应为 ' + String(expected))
    process.exit(1)
  }
}
console.log('ok')
`

/**
 * 六个任务。
 *
 * @type {Array<{
 *   id: number,
 *   title: string,
 *   goal: string,
 *   setup: (dir: string) => void,
 *   verify: (dir: string) => { ok: boolean, detail: string },
 * }>}
 */
export const tasks = [
  {
    id: 1,
    title: '新建 hello.js 并打印 hello',
    goal: '在当前目录新建一个 hello.js，要求直接运行 `node hello.js` 时，终端会打印出 hello（大小写不敏感，只打这一行就行）。建完自己运行一遍确认，然后回一句话说明你做了什么。',
    setup() {},
    verify(dir) {
      const file = join(dir, 'hello.js')
      if (!existsSync(file)) return { ok: false, detail: 'hello.js 不存在' }
      const done = run('node', ['hello.js'], dir)
      if (done.code !== 0) return { ok: false, detail: `node hello.js 退出码 ${String(done.code)}：${clip(done.out)}` }
      const printed = done.out.toLowerCase().includes('hello')
      return {
        ok: printed,
        detail: printed ? `node hello.js 输出：${clip(done.out, 120)}` : `输出里没有 hello：${clip(done.out, 120)}`,
      }
    },
  },

  {
    id: 2,
    title: '修 add(a,b) 的减法 bug，跑通 test.js',
    goal: '当前目录的 math.js 里 add(a, b) 应该做加法，但写成了减法；test.js 是现成的断言脚本。请修好 math.js 里那一处逻辑，然后运行 `node test.js` 直到通过。只改 math.js，不要动 test.js。',
    setup(dir) {
      put(dir, 'math.js', WRONG_MATH)
      put(dir, 'test.js', MATH_TEST)
    },
    verify(dir) {
      const file = join(dir, 'test.js')
      if (!existsSync(file)) return { ok: false, detail: 'test.js 被删了（预置的测试脚本不该动）' }
      const done = run('node', ['test.js'], dir)
      if (done.code !== 0) return { ok: false, detail: `node test.js 退出码 ${String(done.code)}：${clip(done.out)}` }
      return { ok: true, detail: `node test.js 通过：${clip(done.out, 120)}` }
    },
  },

  {
    id: 3,
    title: 'CommonJS 包：package.json + src/index.js 导出 greet',
    goal: '请建一个 CommonJS 的小包：package.json（name 随便，main 指向 src/index.js）、src/index.js 用 module.exports 导出 greet(name)，返回 `Hello, <name>!`（英文逗号加一个空格，感叹号结尾，比如 greet("Ada") 得到 "Hello, Ada!"）。再写一个 verify.js，用 node 跑它时断言 greet 的结果，跑通后退出码 0。最后运行 `node verify.js` 确认。',
    setup() {},
    verify(dir) {
      const manifest = join(dir, 'package.json')
      if (!existsSync(manifest)) return { ok: false, detail: 'package.json 不存在' }
      let parsed
      try {
        parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      } catch (error) {
        return { ok: false, detail: `package.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
      }
      const main = typeof parsed.main === 'string' ? parsed.main.replace(/^\.\//, '') : ''
      if (main !== 'src/index.js') return { ok: false, detail: `package.json 的 main 是 ${JSON.stringify(parsed.main ?? null)}，应为 src/index.js` }
      if (!existsSync(join(dir, 'src', 'index.js'))) return { ok: false, detail: 'src/index.js 不存在' }

      // 判据跑自己的断言，不依赖模型写的 verify.js（那个也可能是空壳）。
      const probe = [
        "const { greet } = require('./src/index.js')",
        "if (typeof greet !== 'function') { console.error('greet 不是函数'); process.exit(1) }",
        "const one = greet('Ada')",
        "const two = greet('')",
        "if (one !== 'Hello, Ada!') { console.error('greet(Ada) 得到 ' + JSON.stringify(one)); process.exit(1) }",
        "if (two !== 'Hello, !') { console.error('greet(空串) 得到 ' + JSON.stringify(two)); process.exit(1) }",
        "console.log('ok')",
      ].join('\n')
      const done = run('node', ['-e', probe], dir)
      if (done.code !== 0) return { ok: false, detail: `greet 断言失败（退出码 ${String(done.code)}）：${clip(done.out)}` }

      const verifyFile = join(dir, 'verify.js')
      if (!existsSync(verifyFile)) return { ok: false, detail: 'greet 断言通过，但 verify.js 不存在' }
      const verifyRun = run('node', ['verify.js'], dir)
      if (verifyRun.code !== 0) return { ok: false, detail: `verify.js 自己跑挂了（退出码 ${String(verifyRun.code)}）：${clip(verifyRun.out)}` }
      return { ok: true, detail: 'greet 断言通过，verify.js 退出码 0' }
    },
  },

  {
    id: 4,
    title: '读 data.json，统计条数与最大值写进 summary.json',
    goal: `当前目录有个 data.json，里面是一个数字数组。请写一个 Node 脚本（文件名随意，比如 summarize.js）读它，把条数与最大值写进同目录的 summary.json，内容恰好是 {"count": <条数>, "max": <最大值>}，两个值都必须是数字，不要多写别的字段。写完运行一次，用 cat 或 type 确认 summary.json 的内容对。`,
    setup(dir) {
      put(dir, 'data.json', `${JSON.stringify(DATA)}\n`)
    },
    verify(dir) {
      const file = join(dir, 'summary.json')
      if (!existsSync(file)) return { ok: false, detail: 'summary.json 不存在' }
      let parsed
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch (error) {
        return { ok: false, detail: `summary.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
      }
      const count = DATA.length
      const max = Math.max(...DATA)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, detail: `summary.json 应是对象，实际是 ${JSON.stringify(parsed)}` }
      }
      if (parsed.count !== count || parsed.max !== max) {
        return { ok: false, detail: `summary.json 是 ${JSON.stringify(parsed)}，应为 {"count":${String(count)},"max":${String(max)}}` }
      }
      return { ok: true, detail: `summary.json 内容正确：${JSON.stringify(parsed)}` }
    },
  },

  {
    id: 5,
    title: '修 Python 脚本三处 bug',
    goal: '当前目录的 stats.py 有三处逻辑 bug，导致三行输出都是错的。请修好它，让 `python stats.py` 输出恰好是 total=57 / average=11.4 / max=22 这三行。不要改脚本最后的 print 格式去凑数，要真的修计算逻辑。改完运行一遍确认。',
    setup(dir) {
      put(dir, 'stats.py', BUGGY_PYTHON)
    },
    verify(dir) {
      const python = pythonCommand()
      if (python === null) return { ok: false, detail: '本机找不到 python / python3 / py，这一题没法判' }
      const file = join(dir, 'stats.py')
      if (!existsSync(file)) return { ok: false, detail: 'stats.py 不存在' }
      const done = run(python, ['stats.py'], dir)
      if (done.code !== 0) return { ok: false, detail: `${python} stats.py 退出码 ${String(done.code)}：${clip(done.out)}` }
      const expected = ['total=57', 'average=11.4', 'max=22']
      const actual = done.out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
      if (actual.length !== expected.length || actual.some((line, index) => line !== expected[index])) {
        return { ok: false, detail: `输出是 ${JSON.stringify(actual)}，应为 ${JSON.stringify(expected)}` }
      }
      return { ok: true, detail: `输出正确：${JSON.stringify(actual)}` }
    },
  },

  {
    id: 6,
    title: '建 git 仓库 + .gitignore 忽略 node_modules + 一次提交',
    goal: '请把当前目录变成一个 git 仓库（分支 main），写一个 .gitignore 忽略 node_modules，然后把该提交的文件提交一次（提交信息写 init）。完成标准：`git log --oneline` 恰好一条，`git status --porcelain` 输出为空（工作树干净），node_modules 下的文件不能被提交。',
    setup(dir) {
      put(dir, 'node_modules/left-pad/index.js', "module.exports = function leftPad() { return '' }\n")
      put(dir, 'app.js', "console.log('eval app')\n")
    },
    verify(dir) {
      const log = run('git', ['log', '--oneline'], dir)
      if (log.code !== 0) return { ok: false, detail: `git log 失败（退出码 ${String(log.code)}）：${clip(log.out)}` }
      const commits = log.out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
      if (commits.length !== 1) return { ok: false, detail: `git log --oneline 有 ${String(commits.length)} 条：${clip(log.out, 200)}` }
      const status = run('git', ['status', '--porcelain'], dir)
      if (status.code !== 0) return { ok: false, detail: `git status 失败：${clip(status.out)}` }
      if (status.out !== '') return { ok: false, detail: `工作树不干净：${clip(status.out)}` }
      const ignore = join(dir, '.gitignore')
      if (!existsSync(ignore)) return { ok: false, detail: '提交了一条，但 .gitignore 不存在' }
      if (!readFileSync(ignore, 'utf8').includes('node_modules')) {
        return { ok: false, detail: `.gitignore 里没有 node_modules：${clip(readFileSync(ignore, 'utf8'), 120)}` }
      }
      const tracked = run('git', ['ls-files'], dir)
      if (tracked.code !== 0) return { ok: false, detail: `git ls-files 失败：${clip(tracked.out)}` }
      if (tracked.out.includes('node_modules')) {
        return { ok: false, detail: `node_modules 下的文件被提交了：${clip(tracked.out, 200)}` }
      }
      return { ok: true, detail: `一条提交、工作树干净：${clip(commits[0], 80)}` }
    },
  },
]

/**
 * 按编号挑任务。
 *
 * @param {number[] | null} ids 要跑的编号；null 表示全跑。
 * @returns {{ picked: typeof tasks, unknown: number[] }} 选中的任务与不认识的编号。
 */
export function pickTasks(ids) {
  if (ids === null) return { picked: tasks, unknown: [] }
  const wanted = new Set(ids)
  const known = new Set(tasks.map((task) => task.id))
  return {
    picked: tasks.filter((task) => wanted.has(task.id)),
    unknown: ids.filter((id) => !known.has(id)),
  }
}
