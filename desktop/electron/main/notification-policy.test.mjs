/**
 * notification-policy.ts 的单测（Node 内置 test runner；不依赖 Electron）。
 *
 * 运行：node --test desktop/electron/main/notification-policy.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NOTIFICATION_REPLY_MAX,
  NOTIFICATION_SESSION_LIMIT,
  NotificationSessionStore,
  REPLY_PLACEHOLDER_EN,
  REPLY_PLACEHOLDER_ZH,
  deliverNotificationReply,
  languageFromConfigText,
  notificationReplyPlaceholder,
  notificationTagArguments,
  notificationTagOf,
  openNotificationSessionForTag,
  parseNotificationActivation,
  parseNotificationPayload,
  validateNotificationReply,
} from './notification-policy.ts'

test('parseNotificationPayload：带 sessionPath 的合法载荷', () => {
  const parsed = parseNotificationPayload({ title: ' 完成 ', body: ' 正文 ', sessionPath: ' D:/s/a.jsonl ' })
  assert.deepEqual(parsed, { title: '完成', body: '正文', sessionPath: 'D:/s/a.jsonl' })
})

test('parseNotificationPayload：无 sessionPath / 非法 sessionPath 不猜会话', () => {
  assert.deepEqual(parseNotificationPayload({ title: '完成', body: '正文' }), {
    title: '完成',
    body: '正文',
    sessionPath: null,
  })
  assert.equal(parseNotificationPayload({ title: '完成', sessionPath: '   ' })?.sessionPath, null)
  assert.equal(parseNotificationPayload({ title: '完成', sessionPath: 42 })?.sessionPath, null)
  assert.equal(parseNotificationPayload({ title: '完成', sessionPath: 'a\0b' })?.sessionPath, null)
  assert.equal(parseNotificationPayload({ title: '完成', sessionPath: 'x'.repeat(4097) })?.sessionPath, null)
  // 空 title / 非对象载荷照旧拒收
  assert.equal(parseNotificationPayload({ title: '   ' }), null)
  assert.equal(parseNotificationPayload(null), null)
  assert.equal(parseNotificationPayload(['x']), null)
})

test('NotificationSessionStore：LRU 上限 50，重复 remember 刷新次序', () => {
  const store = new NotificationSessionStore()
  for (let i = 0; i < NOTIFICATION_SESSION_LIMIT; i += 1) store.remember(`id-${String(i)}`, `D:/s/${String(i)}.jsonl`)
  assert.equal(store.size, NOTIFICATION_SESSION_LIMIT)
  // 重新记住最老的一条，它变成最新；再加一条应淘汰 id-1
  assert.equal(store.remember('id-0', 'D:/s/0.jsonl'), true)
  store.remember('id-new', 'D:/s/new.jsonl')
  assert.equal(store.size, NOTIFICATION_SESSION_LIMIT)
  assert.equal(store.lookup('id-0'), 'D:/s/0.jsonl')
  assert.equal(store.lookup('id-1'), undefined)
  assert.equal(store.lookup('id-new'), 'D:/s/new.jsonl')
  // 空 id / 非法路径不收
  assert.equal(store.remember('', 'D:/s/x.jsonl'), false)
  assert.equal(store.remember('id-bad', '  '), false)
})

test('NotificationSessionStore：序列化往返（模拟跨重启）与坏条目过滤', () => {
  const store = new NotificationSessionStore()
  store.remember('tag-a', 'D:/s/a.jsonl')
  store.remember('tag-b', 'D:/s/b.jsonl')
  const restored = NotificationSessionStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())))
  assert.equal(restored.lookup('tag-a'), 'D:/s/a.jsonl')
  assert.equal(restored.lookup('tag-b'), 'D:/s/b.jsonl')
  // 坏文件 / 坏条目不炸
  const dirty = NotificationSessionStore.fromJSON({
    version: 1,
    entries: [
      ['ok', 'D:/s/ok.jsonl'],
      ['', 'D:/s/empty-id.jsonl'],
      [12, 'D:/s/bad-id.jsonl'],
      ['bad-path', 7],
      ['too-long', 'x'.repeat(5000)],
      'not-a-pair',
    ],
  })
  assert.deepEqual(dirty.entries(), [['ok', 'D:/s/ok.jsonl']])
  assert.equal(NotificationSessionStore.fromJSON(null).size, 0)
  assert.equal(NotificationSessionStore.fromJSON({ entries: 'x' }).size, 0)
})

test('tag 构造与解析往返（含非 Win44 实例监听使用 tag=… 的路径）', () => {
  const id = '3f2a1b4c-5d6e-7f80-9a1b-2c3d4e5f6a7b'
  const args = notificationTagArguments(id)
  assert.equal(args, `tag=${encodeURIComponent(id)}`)
  assert.equal(notificationTagOf(args), id)
  // 实例监听把同一份 args 传给统一入口：click / reply 都能带回原 tag
  assert.deepEqual(parseNotificationActivation({ type: 'click', arguments: args }), {
    tag: id,
    isReply: false,
    replyText: '',
  })
  assert.deepEqual(parseNotificationActivation({ type: 'reply', arguments: args, reply: ' 继续 ' }), {
    tag: id,
    isReply: true,
    replyText: '继续',
  })
  assert.equal(notificationTagOf('type=reply&tag=a%20b'), 'a b')
  assert.equal(notificationTagOf('type=click'), null)
  assert.equal(notificationTagOf(''), null)
})

test('parseNotificationActivation：点击 / 回复 / userInputs 回落', () => {
  assert.deepEqual(parseNotificationActivation({ type: 'click', arguments: 'tag=abc' }), {
    tag: 'abc',
    isReply: false,
    replyText: '',
  })
  assert.deepEqual(parseNotificationActivation({ type: 'reply', arguments: 'tag=abc', reply: ' 你好 ' }), {
    tag: 'abc',
    isReply: true,
    replyText: '你好',
  })
  assert.deepEqual(parseNotificationActivation({ type: 'click', arguments: 'type=reply&tag=x', userInputs: { reply: ' hi ' } }), {
    tag: 'x',
    isReply: true,
    replyText: 'hi',
  })
  // 没有 tag 的回复仍识别为回复，交给 deliverNotificationReply 拒绝
  assert.deepEqual(parseNotificationActivation({ type: 'reply', arguments: '', reply: '文字' }), {
    tag: null,
    isReply: true,
    replyText: '文字',
  })
})

test('validateNotificationReply：与宿主 MAX_TEXT 同口径', () => {
  assert.deepEqual(validateNotificationReply('  '), { ok: false, reason: 'empty' })
  const atLimit = 'a'.repeat(NOTIFICATION_REPLY_MAX)
  assert.deepEqual(validateNotificationReply(atLimit), { ok: true, text: atLimit })
  assert.deepEqual(validateNotificationReply(` ${atLimit} `), { ok: true, text: atLimit })
  assert.deepEqual(validateNotificationReply('a'.repeat(NOTIFICATION_REPLY_MAX + 1)), {
    ok: false,
    reason: 'too-long',
    length: NOTIFICATION_REPLY_MAX + 1,
  })
})

test('占位符与 config.yaml 语言读取：中文配置 / 中文系统给中文，其它英文', () => {
  assert.equal(notificationReplyPlaceholder('zh-CN'), REPLY_PLACEHOLDER_ZH)
  assert.equal(notificationReplyPlaceholder('ZH'), REPLY_PLACEHOLDER_ZH)
  assert.equal(notificationReplyPlaceholder('en-US'), REPLY_PLACEHOLDER_EN)
  assert.equal(notificationReplyPlaceholder('ja-JP'), REPLY_PLACEHOLDER_EN)
  assert.equal(notificationReplyPlaceholder(undefined), REPLY_PLACEHOLDER_EN)

  assert.equal(languageFromConfigText('language: en\nproviders: {}\n'), 'en')
  assert.equal(languageFromConfigText('language: "zh-CN" # 注释\n'), 'zh-CN')
  assert.equal(languageFromConfigText("language: 'en-US'\n"), 'en-US')
  // 嵌套的 voice.language 不算宿主语言
  assert.equal(languageFromConfigText('voice:\n  language: en\n'), null)
  assert.equal(languageFromConfigText('# language: en\nproviders: {}\n'), null)
  assert.equal(languageFromConfigText('language:\n'), null)
})

test('openNotificationSessionForTag：未知 tag 只记日志；openSession 失败给可见反馈', async () => {
  const logs = []
  const reports = []
  let opened = 0
  const outcomeMissing = await openNotificationSessionForTag('unknown', {
    lookup: () => undefined,
    openSession: async () => {
      opened += 1
    },
    log: (line) => logs.push(line),
    report: (message) => reports.push(message),
  })
  assert.equal(outcomeMissing, 'missing')
  assert.equal(opened, 0)
  assert.equal(reports.length, 0)
  assert.match(logs.join('\n'), /unknown/)

  const outcomeFailed = await openNotificationSessionForTag('tag-a', {
    lookup: () => 'D:/s/a.jsonl',
    openSession: async () => {
      throw new Error('session gone')
    },
    log: (line) => logs.push(line),
    report: (message) => reports.push(message),
  })
  assert.equal(outcomeFailed, 'failed')
  assert.match(reports.join('\n'), /切换会话失败.*session gone/)

  const outcomeOk = await openNotificationSessionForTag('tag-a', {
    lookup: () => 'D:/s/a.jsonl',
    openSession: async () => undefined,
    log: () => {},
    report: () => assert.fail('不该报失败'),
  })
  assert.equal(outcomeOk, 'opened')
})

test('deliverNotificationReply：payload 无 sessionPath → 拒绝且不提交当前会话', async () => {
  // 渲染层没带 sessionPath：映射表为空，回复必须被拒绝而不是投到当前会话
  const store = new NotificationSessionStore()
  const payload = parseNotificationPayload({ title: '完成' })
  assert.equal(payload.sessionPath, null)
  let submitted = 0
  let opened = 0
  const reports = []
  const outcome = await deliverNotificationReply('tag-old', '回复文本', {
    lookup: (tag) => store.lookup(tag),
    openSession: async () => {
      opened += 1
    },
    submit: async () => {
      submitted += 1
    },
    log: () => {},
    report: (message) => reports.push(message),
  })
  assert.equal(outcome, 'rejected')
  assert.equal(opened, 0)
  assert.equal(submitted, 0)
  assert.equal(reports.length, 1)

  // 正常带 sessionPath 的通知：映射建立后回复走 openSession → submit
  const withSession = parseNotificationPayload({ title: '完成', sessionPath: 'D:/s/a.jsonl' })
  assert.equal(withSession.sessionPath, 'D:/s/a.jsonl')
  const id = 'tag-a'
  store.remember(id, withSession.sessionPath)
  const calls = []
  const ok = await deliverNotificationReply(id, '  你好  ', {
    lookup: (tag) => store.lookup(tag),
    openSession: async (path) => calls.push(['open', path]),
    submit: async (text) => calls.push(['submit', text]),
    log: () => {},
    report: () => assert.fail('不该报失败'),
  })
  assert.equal(ok, 'sent')
  assert.deepEqual(calls, [
    ['open', 'D:/s/a.jsonl'],
    ['submit', '你好'],
  ])
})

test('deliverNotificationReply：超长回复拒绝并给可见反馈', async () => {
  const calls = []
  const reports = []
  const outcome = await deliverNotificationReply('tag-a', 'x'.repeat(NOTIFICATION_REPLY_MAX + 1), {
    lookup: () => 'D:/s/a.jsonl',
    openSession: async () => {
      calls.push('open')
    },
    submit: async () => {
      calls.push('submit')
    },
    log: () => {},
    report: (message) => reports.push(message),
  })
  assert.equal(outcome, 'rejected')
  assert.deepEqual(calls, [])
  assert.match(reports[0] ?? '', /32000/)
})

test('deliverNotificationReply：openSession 失败不继续 submit', async () => {
  const calls = []
  const reports = []
  const outcome = await deliverNotificationReply('tag-a', '回复', {
    lookup: () => 'D:/s/a.jsonl',
    openSession: async () => {
      calls.push('open')
      throw new Error('archived')
    },
    submit: async () => {
      calls.push('submit')
    },
    log: () => {},
    report: (message) => reports.push(message),
  })
  assert.equal(outcome, 'failed')
  assert.deepEqual(calls, ['open'])
  assert.match(reports[0] ?? '', /archived/)
})

test('deliverNotificationReply：submit 失败给可见反馈；空回复静默忽略', async () => {
  const reports = []
  const failed = await deliverNotificationReply('tag-a', '回复', {
    lookup: () => 'D:/s/a.jsonl',
    openSession: async () => undefined,
    submit: async () => {
      throw new Error('host busy')
    },
    log: () => {},
    report: (message) => reports.push(message),
  })
  assert.equal(failed, 'failed')
  assert.match(reports[0] ?? '', /host busy/)

  const empty = await deliverNotificationReply('tag-a', '   ', {
    lookup: () => {
      throw new Error('不该查映射')
    },
    openSession: async () => assert.fail('不该切会话'),
    submit: async () => assert.fail('不该提交'),
    log: () => {},
    report: () => assert.fail('空回复不该弹窗'),
  })
  assert.equal(empty, 'empty')
})

test('deliverNotificationReply：tag 为 null / 未知 tag 拒绝并提示', async () => {
  for (const tag of [null, 'ghost']) {
    let submitted = 0
    const reports = []
    const outcome = await deliverNotificationReply(tag, '文本', {
      lookup: () => undefined,
      openSession: async () => assert.fail('不该切会话'),
      submit: async () => {
        submitted += 1
      },
      log: () => {},
      report: (message) => reports.push(message),
    })
    assert.equal(outcome, 'rejected')
    assert.equal(submitted, 0)
    assert.equal(reports.length, 1)
  }
})
