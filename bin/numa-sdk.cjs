/**
 * dsc DSH SDK 协议入口的 CJS 兼容入口。
 *
 * 编译产物是 ESM（package type: module），本 shim 以动态 import 加载真正的
 * ESM 入口 lib/dsh-sdk.js。与 bin/headless.cjs 的区别：SDK 入口由外部
 * SDK 客户端直接 spawn 成普通子进程，没有 Electron utilityProcess 的
 * parentPort，因此不注册保活监听。
 *
 * 用法（SDK 客户端，spawn 后经 stdio JSON-RPC 通信）：
 *   node <dsc>/bin/numa-sdk.cjs
 */
/* 本文件是 CommonJS 启动脚本：require 是它唯一的加载方式，不走 ESM import。 */
'use strict'

const { pathToFileURL } = require('node:url')
const { join } = require('node:path')

const entry = pathToFileURL(join(__dirname, '..', 'lib', 'dsh-sdk.js')).href

import(entry).catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  console.error('[numa] dsh-sdk 加载失败：', message)
  process.exit(1)
})
