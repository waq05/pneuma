/**
 * DSH SDK 协议入口：内核 + dsh-sdk-bridge 协议桥（无 UI、无终端依赖）。
 *
 * 这是 numa 的第三个进程入口形态：进程启动时不挂 host-stdio，改挂
 * `dsh-sdk-bridge` 插件，于是 DeepSeek Harness 的 Python / TypeScript SDK
 * 能以 `spawn + stdio JSON-RPC` 的方式把 numa 当成一个 harness 驱动。
 * 协议范围、会话语义与已知限制见 docs/dsh-sdk-bridge-design.md。
 *
 * 由 bin/numa-sdk.cjs 以动态 import 加载编译产物 lib/dsh-sdk.js。
 *
 * 启动流程与 TUI / headless 入口共用一份（host/launch.ts），本文件只声明界面形态。
 *
 * @module dsc/dsh-sdk
 */
import { launch } from './host/launch.js'

void launch('sdk', '[numa] dsh-sdk 启动失败：')
