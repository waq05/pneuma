import { builtinDangerHit, splitSegments } from '../command-policy.js'
import { matchDangerousCommand, guardedRuleReason, type CommandDialect, type DangerousCommandResult } from './command.js'

export type { CommandDialect, DangerousCommandResult }
export { matchDangerousCommand, guardedRuleReason }

export interface GuardedHit {
  ruleId: string
  reason: string
  start?: number
  end?: number
}

/**
 * 自主模式的统一危险命令判定：结构化有限文法优先，未命中时用 numa 既有内置危险模式兜底。
 * 两者合并成一个入口/一个结果，调用方只问一次、只弹一张卡。
 */
export function guardedHit(command: string, dialect: CommandDialect): GuardedHit | null {
  const structured = matchDangerousCommand(command, dialect)
  if (structured.status === 'matched') {
    return {
      ruleId: `guarded.${structured.ruleId}`,
      reason: structured.reason,
      start: structured.start,
      end: structured.end,
    }
  }
  const whole = builtinDangerHit(command)
  if (whole !== null) return { ruleId: `guarded.builtin.${whole.name}`, reason: whole.reason }
  for (const segment of splitSegments(command)) {
    const hit = builtinDangerHit(segment.raw)
    if (hit !== null) {
      return { ruleId: `guarded.builtin.${hit.name}`, reason: hit.reason }
    }
  }
  return null
}

export type ShellChoiceLike = 'auto' | 'powershell' | 'pwsh' | 'gitbash' | 'wsl' | 'sh'

/**
 * 工具真名 + 默认终端 → 危险命令匹配使用的方言。
 * 缺省/未知按 POSIX 处理（与 ZCode 的 selection 缺失回落一致）；显式 legacy 才 unsupported。
 */
export function commandDialectOf(
  toolName: string,
  shellChoice: ShellChoiceLike,
  platform: NodeJS.Platform = process.platform,
): CommandDialect {
  const name = toolName.trim().toLowerCase()
  if (name === 'cmd') return 'cmd'
  if (name === 'powershell' || name === 'pwsh') return 'powershell'
  if (name !== 'bash' && name !== 'shell') return 'legacy-shell'
  if (shellChoice === 'powershell' || shellChoice === 'pwsh') return 'powershell'
  if (shellChoice === 'gitbash') return 'git-bash'
  if (shellChoice === 'wsl' || shellChoice === 'sh') return 'posix'
  if (shellChoice === 'auto') return platform === 'win32' ? 'powershell' : 'posix'
  return 'posix'
}
