import { analyzeBashCommand } from './bash-parser.js'
import { analyzeCmdCommand } from './cmd.js'
import { matchFindDelete } from './find.js'
import { matchGit, type RuleMatch } from './git.js'
import { COMMAND_SCAN, enabled, optionTable, parseOptions, settleRule } from './options.js'
import { analyzePowerShellCommand, matchRemoveItem } from './powershell.js'
import { matchCmdDelete, matchRobocopyDelete } from './windows-delete.js'
import { commandBasename, type CommandWord } from './word.js'
import { unwrapCommand } from './wrappers.js'

export type CommandDialect = 'posix' | 'git-bash' | 'cmd' | 'powershell' | 'legacy-shell'

export type DangerousCommandResult =
  | { status: 'matched'; ruleId: string; reason: string; start: number; end: number }
  | { status: 'notMatched' | 'unsupported' }

const RULE_REASONS: Readonly<Record<string, string>> = {
  'remove-critical-path': '递归删除或批量删除文件',
  'ps-remove-item': 'PowerShell 递归删除、批量删除或通配删除',
  'system-storage': '操作磁盘或文件系统设备',
  'git-reset-hard': 'git reset --hard 丢弃未提交改动',
  'git-clean-force': 'git clean 强制删除未跟踪文件',
  'git-push-force': '强推或镜像推送会改写远端历史',
  'git-discard-tree': '丢弃整棵工作树或暂存区改动',
  'git-stash-clear': '清空全部 git stash',
  'git-worktree-force-remove': '强制删除 git worktree',
  'rsync-delete': 'rsync 删除目标端文件',
  'cmd-remove-tree': 'CMD 递归删除目录',
  'cmd-delete-files': 'CMD 删除文件',
  'find-delete': 'find -delete 删除文件',
  'robocopy-delete': 'Robocopy 镜像/清除删除文件',
  'interpreter-inline': '解释器内联/包装命令无法静态审查，需确认',
}

export function guardedRuleReason(rule: string): string {
  return RULE_REASONS[rule] ?? `命中危险命令规则 ${rule}`
}

const RM = optionTable(
  '-r -R --recursive -f --force -i -I --one-file-system --preserve-root --no-preserve-root -v --verbose -d --dir --help --version',
  '',
  '--interactive',
)
const RSYNC_DELETE = [
  '--delete',
  '--del',
  '--delete-before',
  '--delete-during',
  '--delete-delay',
  '--delete-after',
  '--delete-excluded',
]
const RSYNC = optionTable(
  `-a -r -v -q -z -h -P -p -t -g -o -D -l -H -A -X -u -c -n --dry-run --archive --recursive --verbose --quiet --compress --progress --partial --checksum --update --numeric-ids --ignore-errors --force --help --version ${RSYNC_DELETE.join(' ')}`,
  '-e --rsh -f --filter --include --exclude --include-from --exclude-from --files-from --rsync-path --log-file --out-format --backup-dir --suffix --chmod --chown --max-delete --timeout --bwlimit --compare-dest --copy-dest --link-dest',
)
const INTERPRETERS = new Set([
  'bash',
  'sh',
  'zsh',
  'cmd',
  'powershell',
  'pwsh',
  'eval',
  'source',
  '.',
  'python',
  'python3',
  'node',
  'perl',
  'ruby',
])
const MAX_LENGTH = 10_000
const MAX_NESTING = 4

export function matchDangerousCommand(
  command: string,
  dialect: CommandDialect,
): DangerousCommandResult {
  return matchDangerousCommandDepth(command, dialect, 0)
}

function matchDangerousCommandDepth(
  command: string,
  dialect: CommandDialect,
  depth: number,
): DangerousCommandResult {
  if (command.length > MAX_LENGTH || dialect === 'legacy-shell' || depth > MAX_NESTING) {
    return { status: 'unsupported' }
  }
  const windows = dialect === 'cmd' || dialect === 'git-bash' || dialect === 'powershell'
  let commands: CommandWord[][]
  let unsupported: boolean
  if (dialect === 'cmd') {
    ({ commands, unsupported } = analyzeCmdCommand(command))
  } else if (dialect === 'powershell') {
    ({ commands, unsupported } = analyzePowerShellCommand(command))
  } else {
    const analysis = analyzeBashCommand(command)
    // 解析失败没有可依赖的定位；局部 unsupported 节点则不丢弃其它独立命令。
    if (analysis.hasParseErrors) return { status: 'unsupported' }
    commands = analysis.commands
    unsupported = analysis.hasUnsupportedSyntax
  }
  for (const invocation of commands) {
    const words = unwrapCommand(invocation, windows)
    if (!words?.[0]) {
      unsupported = true
      continue
    }
    const name = commandBasename(words[0], windows)
    const result = name ? matchInvocation(name, words.slice(1), dialect, depth) : undefined
    if (typeof result === 'string') {
      return {
        status: 'matched',
        ruleId: result,
        reason: guardedRuleReason(result),
        start: words[0].start,
        end: words.at(-1)!.end,
      }
    }
    if (result === undefined || words.some((word) => word.dynamic)) unsupported = true
  }
  return { status: unsupported ? 'unsupported' : 'notMatched' }
}

/** 把嵌套 shell 的参数拼回一段命令；含动态词时放弃（交给上层按 unsupported 处理）。 */
function nestedPayload(args: readonly CommandWord[]): string | undefined {
  if (args.length === 0 || args.some((word) => word.dynamic)) return undefined
  return args.map((word) => word.value).join(' ')
}

/** 递归匹配嵌套 shell 负载；返回外层规则 id（由外层统一生成理由）。 */
function matchNested(payload: string | undefined, dialect: CommandDialect, depth: number): RuleMatch {
  if (payload === undefined) return undefined
  const result = matchDangerousCommandDepth(payload, dialect, depth + 1)
  if (result.status === 'matched') return result.ruleId
  if (result.status === 'unsupported') return undefined
  return false
}

function matchInvocation(
  name: string,
  args: CommandWord[],
  dialect: CommandDialect,
  depth: number,
): RuleMatch {
  const bare = name.replace(/\.exe$/i, '')
  const posixNested: CommandDialect = dialect === 'cmd' || dialect === 'powershell' ? 'posix' : dialect
  if (bare === 'git') return matchGit(args)
  if (dialect === 'powershell' && bare === '&') {
    const target = args[0]
    if (target === undefined || target.dynamic) return undefined
    const nextName = commandBasename(target, true)
    if (nextName === undefined) return undefined
    return matchInvocation(nextName, args.slice(1), dialect, depth)
  }
  // 包装器按「命令名」跨方言识别：PowerShell 方言里也可能执行 cmd /c，
  // POSIX 方言里也可能执行 powershell -Command；不能只在各自方言分支里处理。
  if (bare === 'powershell' || bare === 'pwsh') {
    const at = args.findIndex((word) => {
      if (word.dynamic) return false
      const value = word.value.toLowerCase()
      return value === '-command' || value === '-c' || value === '-com'
    })
    if (at >= 0) {
      const payload = nestedPayload(args.slice(at + 1))
      if (payload === undefined) return 'interpreter-inline'
      const nested = matchNested(payload, 'powershell', depth)
      return nested === undefined ? 'interpreter-inline' : nested
    }
  }
  if (bare === 'cmd') {
    const at = args.findIndex((word) => {
      if (word.dynamic) return false
      const value = word.value.toLowerCase()
      return value === '/c' || value === '/k'
    })
    if (at >= 0) {
      const payload = nestedPayload(args.slice(at + 1))
      if (payload === undefined) return 'interpreter-inline'
      const nested = matchNested(payload, 'cmd', depth)
      return nested === undefined ? 'interpreter-inline' : nested
    }
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(bare)) {
    const at = args.findIndex(
      (word) => !word.dynamic && /^-[A-Za-z]*c[A-Za-z]*$/.test(word.value),
    )
    if (at >= 0) {
      const payload = nestedPayload(args.slice(at + 1))
      if (payload === undefined) return 'interpreter-inline'
      const nested = matchNested(payload, posixNested, depth)
      return nested === undefined ? 'interpreter-inline' : nested
    }
  }
  if (bare === 'eval') {
    const payload = nestedPayload(args)
    if (payload === undefined) return 'interpreter-inline'
    const nested = matchNested(payload, posixNested, depth)
    return nested === undefined ? 'interpreter-inline' : nested
  }
  if (bare === 'xargs') {
    // xargs 的选项可能带占位符（-I{} / -I %），占位符会被解析成 dynamic 词，
    // 不能按普通选项解析直接放弃；按常见 xargs 选项手工跳过再找真实命令。
    let index = 0
    while (index < args.length) {
      const word = args[index]!
      if (word.dynamic) {
        if (word.value.toLowerCase().startsWith('-i')) {
          index += 1
          continue
        }
        break
      }
      const value = word.value
      if (value === '--') {
        index += 1
        break
      }
      if (!value.startsWith('-') || value === '-') break
      const lower = value.toLowerCase()
      if (['-i', '-e', '-l', '-n', '-p', '-s', '-d', '-a'].includes(lower)) {
        index += 2
        continue
      }
      index += 1
    }
    const target = args[index]
    if (target === undefined || target.dynamic) return undefined
    const rest = args.slice(index + 1)
    const targetName = commandBasename(target, false)
    if (targetName === undefined) return undefined
    // xargs 从标准输入补目标；xargs rm（含 -I{} 占位符）都可能是批量删除，直接命中。
    if (targetName.replace(/\.exe$/i, '') === 'rm') return 'remove-critical-path'
    const payload = rest.length === 0 ? targetName : `${targetName} ${rest.map((word) => word.value).join(' ')}`
    return matchNested(payload, posixNested, depth)
  }
  if (dialect === 'powershell') {
    if (['remove-item', 'rm', 'del', 'erase', 'rd', 'rmdir', 'ri'].includes(bare)) {
      return matchRemoveItem(args)
    }
    if (bare === 'robocopy') return matchRobocopyDelete(args, 'powershell')
  }
  if (INTERPRETERS.has(bare)) return undefined
  if (dialect === 'cmd' && ['rd', 'rmdir', 'del', 'erase'].includes(bare))
    return matchCmdDelete(bare, args)
  if (dialect !== 'cmd' && dialect !== 'powershell' && bare === 'find') return matchFindDelete(args)
  if ((dialect === 'cmd' || dialect === 'git-bash') && bare === 'robocopy')
    return matchRobocopyDelete(args, dialect)
  if (bare === 'rm' && dialect !== 'powershell') {
    const parsed = parseOptions(args, RM, COMMAND_SCAN)
    // BSD rm 在首个目标后不再解析选项；存在性扫描会吞掉后续 --help 等真实文件名。
    // 目标计数单独按该语义扫描，危险选项仍保留 GNU 的交错扫描，不探测运行平台。
    const targets = parseOptions(args, RM, { ordering: 'stop-at-operand', unknown: 'continue' })
    // 递归或语法上的批量即可；不展开目标，不用帮助/交互选项取消已知危险证据。
    return settleRule(
      (enabled(parsed.flags, ['-r', '-R', '--recursive']) ||
        targets.operands.length >= 2 ||
        targets.operands.some((word) => word.hasUnquotedGlob)) &&
        'remove-critical-path',
      parsed,
    )
  }
  if (['dd', 'mount', 'umount', 'mkfs'].includes(bare) || /^mkfs\.[a-zA-Z0-9_-]+$/.test(bare)) {
    // 只豁免独立且明确的查询形式，不能把 -o/其它参数值中的 --help 当成退出选项。
    if (args.length === 1 && !args[0]!.dynamic && ['--help', '--version'].includes(args[0]!.value))
      return false
    return !(bare === 'mount' && args.length === 0) && 'system-storage'
  }
  if (bare === 'rsync') {
    const parsed = parseOptions(args, RSYNC, COMMAND_SCAN)
    return settleRule(
      !parsed.flags.some((f) => ['-n', '--dry-run', '--help', '--version'].includes(f)) &&
        parsed.flags.some((f) => RSYNC_DELETE.includes(f)) &&
        'rsync-delete',
      parsed,
    )
  }
  return false
}
