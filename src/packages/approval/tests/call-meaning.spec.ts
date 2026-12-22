/**
 * 审批卡「中文含义」的真值表（迁自 `scripts/call-meaning-test.mjs`）。
 *
 * 这一行字是用户点「允许」之前唯一的依据（命令原文他多半读不懂），所以按真值表钉：
 * 删除 / 读文件 / 列目录、Git 子命令、包管理器、解释器、复制两个端点、管道只报段数、
 * 认不出来的程序名直说、空命令给 null。
 *
 * 反例也钉了几条，因为「错得离谱」比「不说」更糟：
 *   `git commit -m "修一处标点"` 不能把提交信息当成要动的东西；
 *   `pnpm --version` 不能把 `--version` 当成子命令；
 *   `sudo rm -rf /` 要穿过包装词认出 rm；
 *   网址不能被「只留最后两级」的规则切掉协议头。
 *
 * 纯函数、零依赖，归 unit 层（不需要先 `pnpm run build`）。
 *
 * @module dsc/packages/approval/tests/call-meaning.spec
 */
import { describe, expect, test } from 'vitest'
import { callMeaning, commandMeaning } from '../call-meaning.js'

/** 一条命令 → 期望的中文（null = 空命令）。 */
const CASES: ReadonlyArray<readonly [string, string | null]> = [
  ['Remove-Item -Recurse -Force D:\\dsc\\.tmp', '删除 D:\\dsc\\.tmp'],
  ['Get-Content package.json', '读文件内容 package.json'],
  ['Set-Content -Path a.txt -Value hi', '写文件内容 a.txt'],
  ['Get-ChildItem -Force', '列目录'],
  ['ls -la', '列目录'],
  ['Select-String -Pattern foo src/a.ts', '在文件里搜文本 foo'],
  ['cp a.txt D:\\backup\\a.txt', '复制 a.txt → D:\\backup\\a.txt'],
  ['git status --porcelain', '看 Git 状态'],
  ['git add src/plugins/approval.ts', '暂存改动 src/plugins/approval.ts'],
  // 反例：提交信息不是「要动的东西」。
  ['git commit -m "fix: x"', '提交改动'],
  ['git push origin main', '推送提交'],
  ['pnpm install', 'pnpm 装依赖'],
  ['npm run build', '跑脚本 build'],
  // 反例：`--version` 不是子命令。
  ['pnpm --version', '跑 pnpm 包管理命令'],
  ['node scripts/x.mjs', '跑 Node 脚本 scripts/x.mjs'],
  ['python -m pytest tests', '跑 Python 模块 pytest'],
  ['curl -s https://example.com', '发网络请求 https://example.com'],
  // 反例：包装词要穿过去，认出真正的 rm。
  ['sudo rm -rf /', '删除 /'],
  ['frobnicate --fast x', '运行 frobnicate 命令'],
  ['', null],
]

describe('命令 → 中文', () => {
  test.each(CASES)('%j → %j', (command, want) => {
    expect(commandMeaning(command)).toBe(want)
  })

  test('管道只细说第一段并报段数（整条解读会变成一篇小作文）', () => {
    expect(commandMeaning('Get-Content $f | ForEach-Object { ($_ | ConvertFrom-Json).Key }')).toBe(
      '读文件内容 $f（共 2 段命令）',
    )
  })

  test('超长句子截断在省略号上（卡片一行放不下，宁可不换行）', () => {
    const got = commandMeaning(`curl -s ${'https://example.com/'.repeat(6)}`)
    expect(typeof got).toBe('string')
    expect((got ?? '').length).toBeLessThanOrEqual(61)
    expect(got?.endsWith('…')).toBe(true)
  })

  test('网址不被「只留两级」的规则切成残片', () => {
    const got = commandMeaning(`curl -s ${'https://example.com/'.repeat(6)}`)
    expect(got).toContain('https://')
  })
})

describe('工具调用 → 中文', () => {
  test('写类工具点明动哪个文件', () => {
    expect(callMeaning({ toolName: 'write', target: 'D:\\dsc\\src\\a.ts' })).toBe('写文件 D:\\dsc\\src\\a.ts')
    expect(callMeaning({ toolName: 'edit', target: 'D:\\dsc\\src\\a.ts' })).toBe('改文件 D:\\dsc\\src\\a.ts')
  })

  test('带命令的工具走命令解读', () => {
    expect(callMeaning({ toolName: 'pwsh', command: 'git status' })).toBe('看 Git 状态')
  })

  test('认不出来的工具给 null（界面就不画那一行）', () => {
    expect(callMeaning({ toolName: 'mcp_thing' })).toBeNull()
  })

  test('原型成员名不会被当成动作或工具动词', () => {
    expect(callMeaning({ toolName: 'computer', args: { action: 'constructor' } })).toBe('电脑操作：constructor')
    expect(callMeaning({ toolName: 'computer', args: { action: '__proto__' } })).toBe('电脑操作：__proto__')
    expect(callMeaning({ toolName: 'constructor' })).toBeNull()
    expect(commandMeaning('constructor')).toBe('运行 constructor 命令')
  })

  test('没有命令也没有目标时只说动词', () => {
    expect(callMeaning({ toolName: 'write' })).toBe('写文件')
  })

  test('电脑操作说清动作与目标（不再只剩一串 JSON）', () => {
    expect(callMeaning({ toolName: 'computer', args: { action: 'key', key: 'enter', window: 80742922 } })).toBe(
      '按键 enter（窗口 #80742922）',
    )
    expect(callMeaning({ toolName: 'computer', args: { action: 'type', text: 'cmd', window: 131854 } })).toBe(
      '输入文本「cmd」（窗口 #131854）',
    )
    expect(callMeaning({ toolName: 'computer', args: { action: 'click', x: 10, y: 20 } })).toBe('点击 坐标 (10, 20)')
    expect(
      callMeaning({
        toolName: 'computer',
        args: { action: 'click', target: { type: 'element', index: 3 }, double: true },
      }),
    ).toBe('双击 元素 #3')
    expect(
      callMeaning({
        toolName: 'computer',
        args: { action: 'click', target: { type: 'element', index: 3 }, button: 'right', double: true },
      }),
    ).toBe('右键双击 元素 #3')
    expect(
      callMeaning({
        toolName: 'computer',
        args: {
          action: 'drag',
          from: { type: 'element', index: 1 },
          to: { type: 'coordinate', x: 30, y: 40 },
        },
      }),
    ).toBe('拖拽 元素 #1 → 坐标 (30, 40)')
    expect(callMeaning({ toolName: 'computer', args: { action: 'key', key: 'enter', repeat: 3, hold_seconds: 2 } })).toBe(
      '按键 enter ×3 按住 2 秒',
    )
    expect(callMeaning({ toolName: 'computer', args: { action: 'key', key: 'a', repeat: Number.POSITIVE_INFINITY } })).toBe(
      '按键 a',
    )
    expect(
      callMeaning({ toolName: 'computer', args: { action: 'click', target: { type: 'element', index: Number.POSITIVE_INFINITY } } }),
    ).toBe('点击')
    expect(callMeaning({ toolName: 'computer', args: { action: 'screenshot' } })).toBe('截屏')
    expect(callMeaning({ toolName: 'computer_look', args: { action: 'get_app_state' } })).toBe('查看窗口控件')
    expect(callMeaning({ toolName: 'computer', args: { action: 'mystery' } })).toBe('电脑操作：mystery')
    expect(callMeaning({ toolName: 'computer_look', args: { action: 'mystery' } })).toBe('查看屏幕：mystery')
    expect(callMeaning({ toolName: 'computer' })).toBe('操作电脑')
  })

  test('电脑操作的长文本截断成一行，并标明已截断', () => {
    const text = callMeaning({
      toolName: 'computer',
      args: { action: 'type', text: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${'x'.repeat(80)}` },
    })
    expect(text).toContain('输入文本「powershell.exe')
    expect(text?.endsWith('…（已截断）」')).toBe(true)
    expect((text ?? '').includes('\n')).toBe(false)
  })

  test('电脑操作文本剥掉终端转义序列与控制字符（TUI 直接写终端，不能被注入）', () => {
    const text = callMeaning({
      toolName: 'computer',
      args: {
        action: 'type',
        text: '\u001b]52;c;cGFzc3dvcmQ=\u0007\n\u001b[31m红色\u001b[0m\u202e反转\u0000',
      },
    })
    expect(text).toBe('输入文本「红色 反转」')
    expect(text?.includes('\u001b')).toBe(false)
    expect(text?.includes('\u0007')).toBe(false)
    expect(text?.includes('\u202e')).toBe(false)
    const longKey = callMeaning({ toolName: 'computer', args: { action: 'key', key: `${'a'.repeat(80)}\n\u001b[2J` } })
    expect(longKey?.endsWith('…（已截断）')).toBe(true)
    expect((longKey ?? '').includes('\n')).toBe(false)
    expect((longKey ?? '').includes('\u001b')).toBe(false)
  })
})
