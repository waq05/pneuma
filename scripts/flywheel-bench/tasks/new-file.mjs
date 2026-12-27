/**
 * 任务：按规格新建一个文件（判断「产出了没有」，而不是「改对了没有」）。
 *
 * 这类题对应真实场景里最常见的一类失败：模型说「已经建好了」，磁盘上却没有。
 * 所以判分只认文件内容，不认回复。
 */
export default {
  id: 'new-file',
  suite: 'smoke',
  prompt: [
    '新建 `docs/NOTES.md`，内容恰好两行：',
    '第一行 `# 值班记录`，第二行 `- 2026-12-05 修复数据飞轮`。',
    '目录不存在就建出来，别改其他文件。',
  ].join('\n'),
  seed: {
    'README.md': '# demo 仓库\n\n这里只是起始文件。\n',
  },
  solution: {
    'docs/NOTES.md': '# 值班记录\n- 2026-12-05 修复数据飞轮\n',
  },
  async check({ read }) {
    let text
    try {
      text = read('docs/NOTES.md')
    } catch {
      return { status: 'model_failed', detail: 'docs/NOTES.md 不存在' }
    }
    const lines = text.replace(/\r\n/g, '\n').trimEnd().split('\n')
    if (lines[0] !== '# 值班记录') return { status: 'model_failed', detail: `第一行是「${lines[0] ?? ''}」` }
    if (lines[1] !== '- 2026-12-05 修复数据飞轮') return { status: 'model_failed', detail: `第二行是「${lines[1] ?? ''}」` }
    if (lines.length > 2) return { status: 'model_failed', detail: `多了 ${String(lines.length - 2)} 行` }
    return { status: 'resolved', detail: '两行内容完全对上' }
  },
}
