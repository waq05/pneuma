#!/usr/bin/env node
/**
 * Pneuma（numa）— 独立 TUI harness 的瘦启动器（零依赖）。
 *
 * v2 起 numa 不再经过 dsh：本文件只做参数翻译，然后 spawn
 * `node <本包>/lib/boot.js`（编译产物）。保持零 lib 依赖，全局
 * `npm i -g file:D:\dsc` 得到的 numa 命令开箱即跑。
 * （文件名沿用 dsc.js：bin 命令名由 package.json 的 bin 键决定，与文件名无关。）
 *
 * `--resume [path]` / `-c` / `--continue`：无 path 时恢复上次会话
 * （~/.dsc/.last-session 指针），有 path 时恢复指定会话 jsonl；
 * 通过环境变量 DSC_RESUME_SESSION 交给 boot（'1' = 自动 / 路径 = 指定）。
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 包根用 argv[1]（**调用路径**）算，不用 import.meta.url：ESM 会先把模块路径 realpath，
// 于是「numa 是指向别处的目录联接」这件事在进程里就看不见了——`numa update` 靠这个判
// 开发联接，看不见就会把联接当普通安装去覆盖。argv[1] 是 shim 原样传进来的路径，能保留联接。
const invoked = process.argv[1] !== undefined && process.argv[1] !== '' ? resolve(process.argv[1]) : fileURLToPath(import.meta.url)
const PKG_ROOT = resolve(dirname(invoked), '..')
const BOOT = join(PKG_ROOT, 'lib', 'boot.js')

function fail(message) {
  console.error(`[numa] ${message}`)
  process.exit(1)
}

// ── 子命令：version / help ───────────────────────────────────────────────────
const first = process.argv[2]
if (first === '--version' || first === '-v') {
  let version = 'unknown'
  try {
    version = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).version ?? version
  } catch {}
  console.log(`Pneuma numa ${version}`)
  process.exit(0)
}
if (first === '--help' || first === '-h') {
  console.log(
    '用法：numa [选项] | numa config <子命令>\n' +
      '\n' +
      '选项：\n' +
      '  --resume [path]   恢复上次会话，或恢复指定 jsonl 的会话\n' +
      '  -c, --continue    同 --resume\n' +
      '\n' +
      '配置：\n' +
      '  numa config migrate [--force]   从 dsh 迁移模型配置到 ~/.dsc/config.yaml\n' +
      '  numa config show                显示当前生效的端点/模型/key 来源\n' +
      '\n' +
      '插件（dsh 生态的组合包）：\n' +
      '  numa plugin add <包名|tarball|路径> [--profile 名字]   装一个组合包并登记到 profile\n' +
      '  numa plugin remove <包名> [--profile 名字]            卸掉\n' +
      '  numa plugin list [--profile 名字]                     列出已装组合包与版本闸状态\n' +
      '\n' +
      '更新：\n' +
      '  numa update             检查 npm 上的最新版并安装\n' +
      '  numa update --check     只查不装\n',
  )
  process.exit(0)
}

// ── 子命令：config / plugin / update（交给 @pneuma/cli 包里那几个脚本） ──────
// 路径从包目录来（lib/packages/cli/），不是 lib/tools/：脚本 2026-11-04 搬进包了。
if (first === 'config' || first === 'plugin' || first === 'update') {
  const tool = first === 'config' ? 'config-cli.js' : first === 'plugin' ? 'plugin-cli.js' : 'update-cli.js'
  const child = spawn(process.execPath, [join(PKG_ROOT, 'lib', 'packages', 'cli', tool), ...process.argv.slice(3)], {
    stdio: 'inherit',
    env: process.env,
  })
  child.on('error', (error) => fail(`启动失败：${error.message}`))
  child.on('exit', (code) => process.exit(code ?? 0))
} else {
  // ── 参数拦截：--resume 走环境变量，其余透传给 boot ─────────────────────────
  const passthrough = []
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--resume' || arg === '-c' || arg === '--continue' || arg.startsWith('--resume=')) {
      let target = arg.startsWith('--resume=') ? arg.slice('--resume='.length).trim() : ''
      if (!target && arg === '--resume' && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
        target = argv[++i].trim()
      }
      process.env.DSC_RESUME_SESSION = target === '' ? '1' : target
    } else {
      passthrough.push(arg)
    }
  }

  // ── 启动：node lib/boot.js ────────────────────────────────────────────────
  //
  // 不认识的**裸词**当子命令处理并拒绝：曾出现过 `numa bogus` 被静默透传给 boot、
  // TUI 照常起来、用户以为「这条命令没反应」。选项（`-` 开头）仍透传——boot 会拒绝
  // 或忽略它们，那是它自己的契约；`--resume` 的取值已在上面吃掉，不会走到这里。
  const unknown = passthrough.find((arg) => !arg.startsWith('-'))
  if (unknown !== undefined) {
    fail(`不认识的子命令「${unknown}」。可用：config / plugin / update（--help 看全部）`)
  }

  const child = spawn(process.execPath, [BOOT, ...passthrough], {
    stdio: 'inherit',
    env: process.env,
  })

  child.on('error', (error) => fail(`启动失败：${error.message}`))
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 0)
  })

  // 非交互调用（管道 / 重定向）在 stdin 结束后收场：TUI 收不到键，留着只是空转。
  // 2026-11-16 实测 `echo hi | numa` 永不退出（C6 的「不卡死」判据）。只在非 TTY 下挂，
  // 真终端的 stdin 不会 end，行为不变。子进程先杀再退，避免留下孤儿 boot。
  if (process.stdin.isTTY !== true) {
    const stop = () => {
      child.kill()
      process.exit(0)
    }
    if (process.stdin.readableEnded) stop()
    else process.stdin.once('end', stop)
    process.stdin.resume()
  }
}
