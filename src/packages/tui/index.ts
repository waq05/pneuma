/**
 * tui 插件：进程内 UI 插件——把 runtime 服务挂到 ink 终端界面。
 * 迁自 v2 boot.ts 的挂载逻辑；App 组件与 contract.ts 契约零改动。
 *
 * 阶段 6 起，终端壳也吃同一套界面插件：清单里 `platform: 'tui'` 的 bundle 装进
 * 这里新建的槽位注册表（与浏览器壳同一个 `SlotRegistry` 类），插件贡献的块渲染在
 * 通知盒下方（`tui.notice.extensions`）。同一份插件源码在两种载体下各跑一次，
 * 靠的是插件只站在 `@dsc/ui` 的载体基元与 `apply(ui)` 契约上。
 *
 * 0.6.66 起整帧跑在备用屏（DEC 1049，dsh-tui/codex 同款）：帧是「终端行数−1」
 * 的整屏视口，内联渲染一旦被滚动（历史输出、终端重排）挪了锚点，ink 卸载的
 * 擦除就擦错行——退出后残帧和 shell 提示交错。备用屏里随便折腾，1049l 一写
 * 主屏原样还原；`process.on('exit')` 兜底让崩溃路径也能退出备用屏（只还原、
 * 不告别——崩溃时「会话已保存」不一定是真话）。
 *
 * @module dsc/plugins/tui
 */
import React from 'react'
import { render, type Instance } from 'ink'
import type { Plugin } from '@deepseek-ai/cordis'
import { App } from './app/App.js'
import { shouldUseRawBackend, startRawBackend } from './app/raw-backend.js'
import { SlotRegistry } from '@pneuma/ui-core/slots.js'
import { SlotOutlet } from '@pneuma/ui-core/slots-ink.js'
import { loadTuiPlugins } from '@pneuma/ui-core/tui-plugins.js'
import { TUI_SLOTS } from '@pneuma/ui-core/tui-plugin-api.js'
import { DSC_VERSION } from '@pneuma/runtime/core/version.js'
import type { InkComponent } from '@pneuma/ui-core/tui-plugins.js'
import type { CommandService } from '@pneuma/runtime/services/types.js'
import { TUI_LOCAL_COMMANDS } from './local-commands.js'
import { installTerminalSignalRestore } from './app/signal-restore.js'

const ENTER_ALT = '\x1b[?1049h\x1b[2J\x1b[H'
const LEAVE_ALT = '\x1b[?1049l'
/** 退出/崩溃兜底：关鼠标、括弧粘贴、focus、Kitty 键盘增强、复位光标形状、显示光标并复位指针。 */
const RESTORE_TERMINAL = '\x1b[?1000;1002;1003;1006l\x1b[?2004l\x1b[?1004l\x1b[<u\x1b[0 q\x1b[?25h\x1b]22;default\x07'
const GOODBYE = 'Pneuma 已退出，会话已保存（/resume 可继续）。'

export const tuiPlugin: Plugin.Object = {
  name: 'tui',
  // transcript：界面插件装载失败的原因（没信任、api 不匹配…）进会话流——
  // 「插件怎么不见了」不能只写在 stderr 里。
  // commands 是软依赖，不进 inject：关掉命令插件时终端界面照常起来，只是 `/` 不响应。
  inject: ['ui', 'transcript'],
  apply(ctx) {
    const runtime = ctx.ui
    const stdout = process.stdout
    // TUI 本地命令的 spec 注册进 commands 服务：补全、/help 与前缀展开读的是 allSpecs()。
    // 真正的执行由 App 的输入处理直接截获（要改 TUI 状态/开浮层）；这里的 handler 只在
    // 非输入框通道误触时兜一句提示。commands 是软依赖，没挂就跳过。
    const localCommandDisposers: Array<() => void> = []
    const commands = ctx.get('commands') as CommandService | undefined
    if (commands !== undefined) {
      for (const spec of TUI_LOCAL_COMMANDS) {
        localCommandDisposers.push(
          commands.register(spec, ({ ui }) => {
            ui.notice(`/${spec.name} 请在 TUI 输入框里直接输入使用`)
          }),
        )
      }
    }
    const disposeLocalCommands = (): void => {
      for (const dispose of localCommandDisposers.splice(0)) {
        try {
          dispose()
        } catch {
          // 卸载时命令表可能已经被拆掉
        }
      }
    }
    // 转录模式（P2）：alternate = 默认备用屏；inline / raw = 不进备用屏（DSC_TUI_INLINE=1 / DSC_TUI_RAW=1），
    // 把终端 scrollback / 原生选区还给终端；界面仍走 Ink 固定帧，后续可换非全屏后端。
    const transcriptMode =
      process.env.DSC_TUI_RAW === '1' ? 'raw' : process.env.DSC_TUI_INLINE === '1' ? 'inline' : 'alternate'
    // inline / raw 在真终端上走非 Ink 的 scrollback 后端：保留终端原生 scrollback / 选区复制 /
    // 搜索，不切备用屏、不开鼠标上报；产物逐条追加、退出后仍在。非 TTY / 测试仍走原 Ink 路径。
    if (shouldUseRawBackend(process.env, stdout.isTTY === true)) {
      const offInteractiveRaw = ctx.provide('interactive', { kind: 'tui' as const, reachable: () => true })
      const backend = startRawBackend({
        runtime,
        stdin: process.stdin,
        stdout: process.stdout,
        dispatchCommand: (input, target, ui) =>
          (ctx.get('commands') as CommandService | undefined)?.run(input, target, ui) ?? false,
        env: process.env,
      })
      let rawDisposed = false
      let onProcessExit: (() => void) | undefined
      let offRawSignals: (() => void) | undefined
      const rawTeardown = (goodbye: boolean): void => {
        if (rawDisposed) return
        rawDisposed = true
        disposeLocalCommands()
        if (onProcessExit !== undefined) process.removeListener('exit', onProcessExit)
        offRawSignals?.()
        offRawSignals = undefined
        offInteractiveRaw()
        backend.dispose()
        if (goodbye) stdout.write(`${GOODBYE}
`)
      }
      onProcessExit = (): void => {
        try {
          rawTeardown(false)
        } catch {
          // 进程退出兜底不能再抛错
        }
      }
      offRawSignals = installTerminalSignalRestore(process, () => {
        try {
          rawTeardown(false)
        } catch {
          // 信号兜底恢复终端状态不能再抛错
        }
      })
      process.on('exit', onProcessExit)
      ctx.on('dsc/exit', () => rawTeardown(true))
      return () => rawTeardown(false)
    }
    const altScreen = stdout.isTTY === true && transcriptMode === 'alternate'
    if (altScreen) stdout.write(ENTER_ALT)
    // 有人在看：审批插件据此弹人工审批卡；没有这个登记时它按「无人应答」立刻拒掉，不白等超时。
    const offInteractive = ctx.provide('interactive', { kind: 'tui' as const, reachable: () => true })

    // ── 界面插件（阶段 6）：槽位注册表 + tui 平台的 bundle ─────────────────────
    const registry = new SlotRegistry<InkComponent>()
    registry.declare(TUI_SLOTS.noticeExtensions, 'list')
    registry.declare(TUI_SLOTS.statusBarExtensions, 'list')
    registry.declare(TUI_SLOTS.composerFooterExtensions, 'list')
    registry.declare(TUI_SLOTS.toolCardExtensions, 'list')
    registry.declare(TUI_SLOTS.activityLineExtensions, 'list')
    registry.declare(TUI_SLOTS.transcriptRowExtensions, 'list')
    const load = loadTuiPlugins({
      registry,
      runtime,
      host: { name: 'Pneuma', version: DSC_VERSION, platform: 'tui' },
      // 终端没有诊断区：装没装上、为什么没装上，进会话流让用户看得见。
      onReport: (report) => {
        if (report.ok) return
        ctx.transcript.system(`界面插件 ${report.id} 没有装上：${report.error ?? '未知原因'}`)
      },
    })

    const tuiNoticeExtras = React.createElement(SlotOutlet, {
      slots: registry,
      slot: TUI_SLOTS.noticeExtensions,
    })
    const renderSlot = (slot: string, owner?: Record<string, unknown>) =>
      React.createElement(SlotOutlet, {
        slots: registry,
        slot,
        ...(owner === undefined ? {} : { owner }),
      })
    const tuiStatusBarExtras = renderSlot(TUI_SLOTS.statusBarExtensions)
    const tuiComposerFooterExtras = renderSlot(TUI_SLOTS.composerFooterExtensions)
    const tuiActivityExtras = renderSlot(TUI_SLOTS.activityLineExtensions)
    const tuiToolCardExtras = (entry: { id: number; call?: unknown }) =>
      renderSlot(TUI_SLOTS.toolCardExtensions, { entry })
    const tuiTranscriptRowExtras = (entry: { id: number }) =>
      renderSlot(TUI_SLOTS.transcriptRowExtensions, { entry })

    // exitOnCtrlC=false：Ctrl+C 交给 App（一次打断 / 双击退出）。
    const instance: Instance = render(
      React.createElement(App, {
        runtime,
        tuiNoticeExtras,
        tuiStatusBarExtras,
        tuiComposerFooterExtras,
        tuiToolCardExtras,
        tuiActivityExtras,
        tuiTranscriptRowExtras,
        rawMode: transcriptMode !== 'alternate',
        draftsEnabled: true,
        // 每次派发时现查，不缓存：命令插件可能后装、也可能被热替换成一个新实例。
        dispatchCommand: (input, target, ui) =>
          (ctx.get('commands') as CommandService | undefined)?.run(input, target, ui) ?? false,
      }),
      {
        exitOnCtrlC: false,
        // 真终端走增量渲染：只重写变化的行（Ink 默认每帧擦整屏再重写，画面会闪）。
        // 管道/测试保持默认整帧追加，避免改变既有快照读法。
        ...(stdout.isTTY === true ? { incrementalRendering: true } : {}),
      },
    )

    const leaveAlt = (): void => {
      if (altScreen) stdout.write(RESTORE_TERMINAL + LEAVE_ALT)
    }
    // 正常退出路径专用的告别（崩溃兜底走 process 'exit'，那里只还原屏幕）
    const leaveAltWithGoodbye = (): void => {
      if (!altScreen) return
      leaveAlt()
      stdout.write(`${GOODBYE}\n`)
    }
    if (altScreen) process.on('exit', leaveAlt)
    // SIGTERM / Ctrl+Break 等不会触发 'exit'：同步恢复终端状态后再按原信号终止。
    const restoreOnSignal = (): void => {
      try {
        stdout.write(altScreen ? RESTORE_TERMINAL + LEAVE_ALT : RESTORE_TERMINAL)
      } catch {
        // 终端已关闭
      }
    }
    const offInkSignals = installTerminalSignalRestore(process, restoreOnSignal)

    // dsc/exit 与 disposer 可能都跑（exit 先 emit、dispose 再收尾）：卸载只做一次
    let tornDown = false
    const teardown = (goodbye: boolean): void => {
      if (tornDown) return
      tornDown = true
      disposeLocalCommands()
      offInkSignals()
      load.disposeAll()
      instance.unmount()
      if (goodbye) leaveAltWithGoodbye()
      else leaveAlt()
      if (altScreen) process.removeListener('exit', leaveAlt)
    }
    ctx.on('dsc/exit', () => teardown(true))
    return () => {
      offInteractive()
      teardown(false)
    }
  },
}
