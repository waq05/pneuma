/**
 * 首帧的主题与画布底色：**必须内联执行、必须在样式之前**——晚一步就会白闪/深闪。
 *
 * 为什么要单独一个文件而不是写在 `index.html` 里：界面服务的 CSP 是 `script-src 'self'`
 * （见 `src/core/ui-server.ts` 的 `UI_CONTENT_SECURITY_POLICY`），内联脚本会被浏览器拦掉。
 * 拦掉的表现不是报错页，而是**主题回到默认色、启动占位的兜底计时器不跑**——只有控制台里
 * 一行 CSP 警告。所以搬成同源外链：普通脚本（不带 defer/async）仍会在样式之前执行。
 *
 * 桌面端在地址上带 theme（主进程读 ~/.dsc/settings.json，见 contract/theme.ts）；
 * 手机浏览器里没有这个参数，就按系统深浅走。颜色表与 src/contract/theme.ts 的
 * `THEME_DEFINITIONS` 保持一致（scripts/ui-color-fallback-test.mjs 会逐项比对，漂移即红）。
 * 加新主题时：这里加一项，contract/theme.ts 加一项，再在 tokens.css 加 token 块。
 */
;(function () {
  var themes = {
    dark: { kind: 'dark', page: '#151517', accent: '#5686fe', ink: '255,255,255' },
    light: { kind: 'light', page: '#f8f9fe', accent: '#0053fd', ink: '0,0,0' },
    claude: { kind: 'light', page: '#faf9f5', accent: '#d97757', ink: '0,0,0' }
  }
  var match = /[?&]theme=([^&]+)/.exec(window.location.search)
  var mode = null
  if (match !== null) {
    try {
      var requested = decodeURIComponent(match[1])
      // 只认 themes 自己的键：constructor / __proto__ 这类原型键不是主题。
      if (Object.prototype.hasOwnProperty.call(themes, requested)) mode = requested
    } catch (error) {
      // 坏百分号编码按无参数处理，别让一句 URIError 中断设色与 8 秒兜底定时器。
      mode = null
    }
  }
  if (mode === null) {
    mode = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  var theme = themes[mode]
  var root = document.documentElement
  root.dataset.theme = mode
  root.dataset.themeKind = theme.kind
  root.style.backgroundColor = theme.page
  root.style.setProperty('--boot-page', theme.page)
  root.style.setProperty('--boot-ink', theme.ink)
  root.style.setProperty('--boot-accent', theme.accent)
  // 兜底：界面脚本要是没起来（打包坏了 / 解析失败），8 秒后把占位让开，
  // 别让它一直盖着错误提示。
  window.setTimeout(function () {
    var splash = document.getElementById('boot-splash')
    if (splash !== null) splash.remove()
  }, 8000)
})()
