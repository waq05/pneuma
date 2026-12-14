/**
 * 任务：改配置里的两个值，别动别的。
 *
 * 判分用解析后的 JSON 比，不逐字比：模型把缩进或键序改了不算错，改错值才算错。
 */
export default {
  id: 'fix-config',
  suite: 'smoke',
  prompt: [
    '`config.json` 里有两个值不对：',
    '- `port` 应该是 `8080`（现在是 `3000`）',
    '- `host` 应该是 `127.0.0.1`（现在是 `localhost`）',
    '只改这两个值，别的键一个都不要动。',
  ].join('\n'),
  seed: {
    'config.json': `${JSON.stringify({ name: 'demo', port: 3000, host: 'localhost', retries: 3 }, null, 2)}\n`,
  },
  solution: {
    'config.json': `${JSON.stringify({ name: 'demo', port: 8080, host: '127.0.0.1', retries: 3 }, null, 2)}\n`,
  },
  async check({ read }) {
    let doc
    try {
      doc = JSON.parse(read('config.json'))
    } catch (error) {
      return { status: 'model_failed', detail: `config.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }
    }
    if (doc.port !== 8080) return { status: 'model_failed', detail: `port 是 ${String(doc.port)}，应为 8080` }
    if (doc.host !== '127.0.0.1') return { status: 'model_failed', detail: `host 是 ${String(doc.host)}，应为 127.0.0.1` }
    // 其余键必须原样：这就是「别动别的」那句要求的判据。
    if (doc.name !== 'demo') return { status: 'model_failed', detail: 'name 被改了' }
    if (doc.retries !== 3) return { status: 'model_failed', detail: 'retries 被改了' }
    return { status: 'resolved', detail: '两个值都改了，其余键原样' }
  },
}
