/**
 * 验收「设置页不列运行日志」（2026-12-04 用户要求隐藏）：
 * 左栏没有这一项、通用页里也没有日志字段；日志配置改在插件中心那张卡的配置区
 * 与终端 `/settings` 里改。
 *
 * 看三样：
 *   1. 左栏有没有「运行日志」——**预期 false**
 *   2. 设置面板正文里有没有「记录级别」「保留天数」这类字段——**预期 false**
 *   3. 面板里还剩几个分区（供人工核对左栏形态）
 *
 * 运行：node desktop/shots/_diag-log-section.mjs
 */
process.on('unhandledRejection', () => {})

import { withApp } from './_pkg-harness.mjs'

await withApp({ id: 'log-section', index: 190 }, async (ctx) => {
  const report = await ctx.evaluate(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const byText = (label) => [...document.querySelectorAll('button')].filter((n) => (n.textContent ?? '').trim() === label)[0]
    const settings = byText('设置')
    if (settings === undefined) return { error: '找不到设置钮' }
    settings.click()
    for (let i = 0; i < 100; i += 1) {
      if (document.querySelector('.settings-nav-item') !== undefined) break
      await wait(150)
    }
    await wait(600)
    const panel = document.querySelector('.settings') ?? document.body
    const navLabels = [...panel.querySelectorAll('.settings-nav-item .label')].map((n) => (n.textContent ?? '').trim())
    // 设置页的字段标签用 .setting-label（不是 label 元素）：选错了会得出「一个字段都没画」的反结论。
    const labels = [...panel.querySelectorAll('.setting-label, .setting-field-label, label')]
      .map((n) => (n.textContent ?? '').trim())
      .filter((t) => t !== '')
    return {
      navLabels,
      navCount: navLabels.length,
      hasLogNav: navLabels.includes('运行日志'),
      labels: labels.slice(0, 24),
      hasLevel: labels.some((t) => t.includes('记录级别')),
      hasKeepDays: labels.some((t) => t.includes('保留')),
      text: panel.innerText.slice(0, 700),
    }
  `)
  console.log(JSON.stringify(report, null, 2))
  if (report?.hasLogNav !== false) {
    console.log('FAIL  左栏仍能看到「运行日志」')
    process.exitCode = 1
  }
  if (report?.hasLevel === true || report?.hasKeepDays === true) {
    console.log('FAIL  设置面板里仍画出了日志字段')
    process.exitCode = 1
  }
  await ctx.shot('diag-log-section.png')
})
process.exit(process.exitCode ?? 0)
