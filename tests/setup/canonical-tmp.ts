/**
 * 把 Windows 上的临时目录环境变量统一成**真实路径**（长名）。
 *
 * ## 为什么需要
 *
 * GitHub 的 Windows runner 把 `TEMP`/`TMP` 设成 8.3 短名：
 * `C:\Users\RUNNER~1\AppData\Local\Temp`。`os.tmpdir()` 原样返回它，测试于是拿短名
 * 造临时目录、写期望值；而路径策略（`path-policy` / `canonicalizePath` / `realpath`）
 * 一解析就成长名 `C:\Users\runneradmin\AppData\Local\Temp`。两串前缀对不上，表现为：
 *   - 「工作区内写」被判到工作区外（session-core 的 quiet 用例 deny 而不是 pass）；
 *   - junction 指到 `DSC_HOME` 认不出（path-policy 的必拦用例返回 null）；
 *   - `writeRootsFor` 的授权根里多一份短名副本（sandbox win-helpers）；
 *   - `canonicalizeWatchPath` 的期望路径对不上祖先的真实路径。
 * 2026-11-19 之前 Windows 车道那 12 条红全是这一个根因，本机（长名）看不出来。
 *
 * ## 为什么在 worker 启动时就改
 *
 * `os.tmpdir()` 每次都读环境变量，所以把环境变量换成真实路径之后，**所有**测试
 * （包括本仓库既有的 `mkdtempSync(join(tmpdir(), …))` 写法）拿到的都是长名，
 * 不需要逐个用例去 realpath。放在 `setupFiles` 里，保证先于任何测试文件加载。
 *
 * 只处理存在的变量：POSIX 上 `TMPDIR` 通常没设，`tmpdir()` 回落到 `/tmp`，不用管。
 * `realpathSync` 失败（变量指向不存在的目录）时保持原值——那是被测环境的原始状态，
 * 测试自己去报错，别在这里吞掉。
 *
 * @module dsc/tests/setup/canonical-tmp
 */
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { currentRunPid, registerRunDir } from '../support/run-registry.js'

for (const key of ['TEMP', 'TMP', 'TMPDIR'] as const) {
  const value = process.env[key]
  if (value === undefined || value.trim() === '') continue
  try {
    process.env[key] = realpathSync.native(value)
  } catch {
    // 指向的目录不存在：保留原值，让用例按原始环境报错。
  }
}

/**
 * 继承来的 `DSC_HOME` 指向临时目录之外：指向本文件的临时目录。
 *
 * ## 为什么要在 setupFiles 里兜这一手
 *
 * `core/path-policy.ts:20` 的 `DSC_HOME` 读环境变量优先，而用户在 shell 里设了
 * `DSC_HOME=D:\waqData\dsc` 这样的真实目录时，各 spec 换 `HOME` 的隔离对它毫无作用。
 * 2026-12-02 的真实事故：`src/packages/session-core/tests/hooks.spec.ts` 只换了 HOME，
 * 它写 `HOOKS_FILE` / `HOOK_TRUST_FILE` 时直接把开发者的真实 `hooks.json` 覆盖成一条
 * 指向临时目录的测试脚本，信任名单写成 `{ 坏掉的`；临时目录一清，numa 每次思考都报
 * 「钩子脚本文件不存在」。
 *
 * 只在「已设 + 在临时目录外」时接管：
 *   - 没设（CI、干净 shell）不动，保持 `homedir()/.dsc` 的回落语义；
 *   - 已经指在临时目录里（用例自己隔离好的）也不动，免得把两层临时根叠错。
 *
 * 放在这里是为了赶在所有测试模块 import 之前——`DSC_HOME` 是模块顶层常量，晚了就没用。
 *
 * 建出来的目录会登记进本轮清单（`support/run-registry.ts` 的 `registerRunDir`）：正常跑完
 * 由 teardown 按「创建时间不早于本轮」回收，被强杀则由下一轮开跑时按 pid 清登记表——
 * 两条都比「等 24 小时过期清扫」快得多。
 */
const inheritedDscHome = process.env['DSC_HOME']
if (inheritedDscHome !== undefined && inheritedDscHome.trim() !== '') {
  const inTemp = (path: string): boolean => {
    const parent = resolve(tmpdir())
    const rel = relative(parent, resolve(path))
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }
  if (!inTemp(inheritedDscHome)) {
    const dir = mkdtempSync(join(tmpdir(), 'dsc-spec-home-'))
    // 登记进本轮清单（`dsc-run-<pid>.dirs`）。被强杀的测试进程既跑不到 teardown、
    // 也跑不到 exit 钩子，这个目录就只剩两条回收路径：下一轮开跑时按 pid 清登记表，
    // 或者等 24 小时过期清扫。不登记的话只剩后面那条——实测一次异常退出会留下一整批
    // 空目录（2026-12-05 本机 4236 个），而登记表让下一轮开跑当场就收掉。
    registerRunDir(dir, currentRunPid())
    const replacement = join(dir, '.dsc')
    process.env['DSC_HOME'] = replacement
    process.stderr.write(
      `[canonical-tmp] DSC_HOME 指向临时目录之外（${inheritedDscHome}），已改指 ${replacement}\n`,
    )
  }
}
