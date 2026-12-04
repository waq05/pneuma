/**
 * 假更新源：给「更新弹窗」的截图走查用（`desktop/shots/update-dialog-shots.ps1` 会起它）。
 *
 * 两个模式：
 *   - `slow`：安装器 3MB、每 130ms 吐 64KB（约 6 秒下完），用来拍「下载中 + 进度条」；
 *   - `error`：安装器直接 500，用来拍「下载失败 + 重试」。
 *
 * 用法：node _update-fake-server.mjs <port> <slow|error>
 *
 * @module desktop/shots/update-fake-server
 */
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? '7311')
const arg = process.argv[3] ?? 'slow'
const mode = arg === 'error' || arg === 'latest' || arg === 'noasset' ? arg : 'slow'
const SIZE = 3 * 1024 * 1024

const release = () =>
  JSON.stringify({
    tag_name: mode === 'latest' ? 'v0.9.4' : 'v9.9.9',
    html_url: 'https://example.test/pneuma/releases/tag/v9.9.9',
    assets:
      mode === 'noasset'
        ? []
        : [
            {
              name: 'pneuma-setup-9.9.9.exe',
              browser_download_url: `http://127.0.0.1:${String(port)}/installer.exe`,
              size: SIZE,
            },
          ],
  })

const server = createServer((req, res) => {
  const url = req.url ?? ''
  if (url.endsWith('/releases/latest')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(release())
    console.log('[fake] release -> 200')
    return
  }
  if (url === '/installer.exe') {
    if (mode === 'error') {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('boom')
      console.log('[fake] installer -> 500')
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(SIZE) })
    const chunk = Buffer.alloc(64 * 1024, 0x4d)
    let sent = 0
    const timer = setInterval(() => {
      if (sent >= SIZE) {
        clearInterval(timer)
        res.end()
        return
      }
      const take = Math.min(chunk.length, SIZE - sent)
      res.write(chunk.subarray(0, take))
      sent += take
    }, 130)
    req.on('close', () => clearInterval(timer))
    console.log('[fake] installer -> 200 (slow)')
    return
  }
  res.writeHead(404)
  res.end()
})

server.listen(port, '127.0.0.1', () => {
  console.log(`[fake] listening 127.0.0.1:${String(port)} (${mode})`)
})
