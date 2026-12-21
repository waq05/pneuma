/**
 * 链接模块：安全过滤、URL 提取、Markdown/裸 URL linkify、OSC 8、命中与打开命令。
 *
 * @module dsc-tui/app/links.spec
 */
import { describe, expect, test } from 'vitest'
import { displayWidth } from './display-width.js'
import type { LinkSpan, OpenLinkInfo } from './links.js'
import {
  MAX_LINK_URL_BYTES,
  extractUrls,
  findLinkAt,
  isUncPath,
  linkKind,
  linkOpenPolicy,
  linkifyText,
  osc8Close,
  osc8Open,
  openCommandFor,
  openLink,
  sanitizeLinkUrl,
  stripOsc8,
  wrapOsc8,
} from './links.js'

describe('sanitizeLinkUrl / linkKind', () => {
  test('放行 http/https/mailto/file/agent、相对路径与 Windows 盘符路径', () => {
    const allowed = [
      'https://example.com/a?b=c#d',
      'HTTP://EXAMPLE.COM/x',
      'mailto:user@example.com',
      'file:///tmp/readme.md',
      'agent://thread/42',
      './docs/readme.md',
      '../parent/file.txt',
      '/absolute/path.md',
      'docs/file.md',
      '#section',
      'C:\\Users\\waq\\notes.md',
      'D:/work/file.txt',
    ]
    for (const url of allowed) {
      expect(sanitizeLinkUrl(url)).toBe(url)
    }
    expect(sanitizeLinkUrl('  https://example.com  ')).toBe('https://example.com')
  })

  test('拒绝空串、控制字符、危险/未知 scheme 与混淆 scheme', () => {
    const rejected = [
      '',
      '   ',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://example.com/x',
      'ftp://example.com/file',
      'java\nscript:alert(1)',
      'java\tscript:alert(1)',
      'java script:alert(1)',
      'java\u200bscript:alert(1)',
      'https://example.com/\u0000x',
      'https://example.com/\u001bx',
      'https://example.com/\u0007x',
      'https://example.com/\u007fx',
      'https://example.com/\u0085x',
    ]
    for (const url of rejected) {
      expect(sanitizeLinkUrl(url)).toBeNull()
    }
  })

  test('URL 上限 8 KiB：恰好等于允许，多一字节拒绝', () => {
    const prefix = 'https://example.com/'
    const exact = prefix + 'a'.repeat(MAX_LINK_URL_BYTES - Buffer.byteLength(prefix, 'utf8'))
    expect(Buffer.byteLength(exact, 'utf8')).toBe(MAX_LINK_URL_BYTES)
    expect(sanitizeLinkUrl(exact)).toBe(exact)
    expect(sanitizeLinkUrl(`${exact}a`)).toBeNull()
  })

  test('linkKind 区分 link / document / agent / null', () => {
    expect(linkKind('https://example.com')).toBe('link')
    expect(linkKind('http://example.com')).toBe('link')
    expect(linkKind('mailto:a@b.com')).toBe('link')
    expect(linkKind('file:///tmp/a.md')).toBe('document')
    expect(linkKind('./a.md')).toBe('document')
    expect(linkKind('/tmp/a.md')).toBe('document')
    expect(linkKind('C:\\tmp\\a.md')).toBe('document')
    expect(linkKind('agent://thread/1')).toBe('agent')
    expect(linkKind('javascript:alert(1)')).toBeNull()
    expect(linkKind('')).toBeNull()
  })
})

describe('extractUrls', () => {
  test('提取裸 http(s) URL 并给出准确 UTF-16 偏移', () => {
    const text = 'see https://example.com/a and http://b.test/x?q=1'
    const matches = extractUrls(text)
    expect(matches).toHaveLength(2)
    expect(matches[0]?.url).toBe('https://example.com/a')
    expect(text.slice(matches[0]!.start, matches[0]!.end)).toBe('https://example.com/a')
    expect(matches[1]?.url).toBe('http://b.test/x?q=1')
    expect(text.slice(matches[1]!.start, matches[1]!.end)).toBe('http://b.test/x?q=1')
  })

  test('剥掉句末标点与不配对的右括号，保留配对括号', () => {
    const text =
      '(see https://example.com/a). https://en.wikipedia.org/wiki/Foo_(bar). https://x.test/y,'
    const matches = extractUrls(text).map((match) => match.url)
    expect(matches).toEqual([
      'https://example.com/a',
      'https://en.wikipedia.org/wiki/Foo_(bar)',
      'https://x.test/y',
    ])
  })

  test('忽略非 http(s) 文本，空文本返回空数组', () => {
    expect(extractUrls('')).toEqual([])
    expect(extractUrls('javascript:alert(1) ftp://x.test mailto:a@b.com')).toEqual([])
    expect(extractUrls('https://a.test/x http://b.test')).toHaveLength(2)
  })
})

describe('linkifyText', () => {
  test('普通文本保持单个无链接 span', () => {
    expect(linkifyText('hello world')).toEqual([{ text: 'hello world' }])
    expect(linkifyText('')).toEqual([])
  })

  test('裸 URL 与前后文本分离，输出文本拼接等于原文本', () => {
    const text = '前文 https://example.com/docs 后文'
    const spans = linkifyText(text)
    expect(spans).toEqual([
      { text: '前文 ' },
      { text: 'https://example.com/docs', link: { url: 'https://example.com/docs', kind: 'link' } },
      { text: ' 后文' },
    ])
    expect(spans.map((span) => span.text).join('')).toBe(text)
  })

  test('Markdown 链接文本/目标分离，语法不进入显示文本', () => {
    const spans = linkifyText('看 [文档](https://example.com/docs "title") 和 [本地](./a.md)')
    expect(spans).toEqual([
      { text: '看 ' },
      { text: '文档', link: { url: 'https://example.com/docs', kind: 'link' } },
      { text: ' 和 ' },
      { text: '本地', link: { url: './a.md', kind: 'document' } },
    ])
    expect(spans.map((span) => span.text).join('')).toBe('看 文档 和 本地')
  })

  test('Markdown 尖括号目标、目标含配对的圆括号', () => {
    expect(linkifyText('[x](<https://example.com/a>)')).toEqual([
      { text: 'x', link: { url: 'https://example.com/a', kind: 'link' } },
    ])
    expect(linkifyText('[wiki](https://en.wikipedia.org/wiki/Foo_(bar))')).toEqual([
      {
        text: 'wiki',
        link: { url: 'https://en.wikipedia.org/wiki/Foo_(bar)', kind: 'link' },
      },
    ])
  })

  test('Markdown 链接标签里的裸 URL 不重复链接；安全目标优先', () => {
    const spans = linkifyText('[https://a.test](https://b.test)')
    expect(spans).toEqual([
      { text: 'https://a.test', link: { url: 'https://b.test', kind: 'link' } },
    ])
  })

  test('危险目标与图片语法不生成链接，保留原文本', () => {
    const unsafe = '[x](javascript:alert(1))'
    expect(linkifyText(unsafe)).toEqual([{ text: unsafe }])
    const image = '![alt](https://example.com/a.png)'
    expect(linkifyText(image)).toEqual([{ text: image }])
    const mixed = '[bad](data:text/html,x) https://ok.test/a'
    const spans = linkifyText(mixed)
    expect(spans.some((span) => span.link?.url === 'https://ok.test/a')).toBe(true)
    expect(spans.some((span) => span.link?.url.startsWith('data:'))).toBe(false)
    expect(spans.map((span) => span.text).join('')).toBe(mixed)
  })

  test('混合 Markdown 链接与裸 URL 按出现顺序输出', () => {
    const spans = linkifyText('[a](https://a.test) 与 https://b.test 与 [c](agent://t/1)')
    expect(spans).toEqual([
      { text: 'a', link: { url: 'https://a.test', kind: 'link' } },
      { text: ' 与 ' },
      { text: 'https://b.test', link: { url: 'https://b.test', kind: 'link' } },
      { text: ' 与 ' },
      { text: 'c', link: { url: 'agent://t/1', kind: 'agent' } },
    ])
  })
})

describe('OSC 8 合成与剥离', () => {
  test('osc8Open / osc8Close / wrapOsc8 生成标准序列', () => {
    const url = 'https://example.com/a'
    expect(osc8Open(url)).toBe(`\x1b]8;;${url}\x07`)
    expect(osc8Close()).toBe('\x1b]8;;\x07')
    expect(wrapOsc8('文本', url)).toBe(`\x1b]8;;${url}\x07文本\x1b]8;;\x07`)
  })

  test('危险或含控制符的 URL 不生成 OSC 8，wrap 原样返回文本', () => {
    expect(osc8Open('javascript:alert(1)')).toBe('')
    expect(osc8Open('https://x.test/\u0007evil')).toBe('')
    expect(osc8Open('https://x.test/\u001b')).toBe('')
    expect(wrapOsc8('keep me', 'javascript:alert(1)')).toBe('keep me')
    expect(wrapOsc8('keep me', 'https://x.test/\u0007')).toBe('keep me')
  })

  test('stripOsc8 去掉 OSC 8 后显示宽度不变', () => {
    const text = '点击这里'
    const wrapped = wrapOsc8(text, 'https://example.com')
    expect(wrapped).not.toBe(text)
    expect(stripOsc8(wrapped)).toBe(text)
    expect(displayWidth(stripOsc8(wrapped))).toBe(displayWidth(text))
  })

  test('stripOsc8 支持 BEL / ESC \\ / C1 ST 终止符', () => {
    const bel = '\x1b]8;;https://a.test\x07A\x1b]8;;\x07'
    const st = '\x1b]8;;https://a.test\x1b\\B\x1b]8;;\x1b\\'
    const c1 = '\x1b]8;;https://a.test\x9cC\x1b]8;;\x9c'
    expect(stripOsc8(`x${bel}y${st}z${c1}w`)).toBe('xAyBzCw')
  })
})

describe('findLinkAt', () => {
  test('按显示列命中链接，CJK 宽度按显示列累计', () => {
    const spans = linkifyText('看 [文档](https://example.com) 和 https://a.test/x')
    // 列：'看 '=3；'文档'=4（3..7）；' 和 '=4（7..11）；第二个链接 16 列（11..27）
    expect(findLinkAt(spans, 2)).toBeNull()
    const first = findLinkAt(spans, 3)
    expect(first).toMatchObject({ url: 'https://example.com', kind: 'link', startCol: 3, endCol: 7 })
    expect(findLinkAt(spans, 6)?.url).toBe('https://example.com')
    expect(findLinkAt(spans, 7)).toBeNull()
    expect(findLinkAt(spans, 10)).toBeNull()
    const second = findLinkAt(spans, 11)
    expect(second).toMatchObject({ url: 'https://a.test/x', kind: 'link', startCol: 11, endCol: 27 })
    expect(findLinkAt(spans, 26)?.url).toBe('https://a.test/x')
    expect(findLinkAt(spans, 27)).toBeNull()
  })

  test('span 内嵌 OSC 8 序列不参与宽度计算', () => {
    const spans: LinkSpan[] = [
      {
        text: '\x1b]8;;https://x.test\x07AB\x1b]8;;\x07',
        link: { url: 'https://x.test', kind: 'link' },
      },
      { text: 'CD' },
    ]
    expect(findLinkAt(spans, 0)).toMatchObject({ url: 'https://x.test', startCol: 0, endCol: 2 })
    expect(findLinkAt(spans, 1)).toMatchObject({ url: 'https://x.test', startCol: 0, endCol: 2 })
    expect(findLinkAt(spans, 2)).toBeNull()
    expect(findLinkAt(spans, 4)).toBeNull()
  })

  test('宽字符中间列命中、负数与非法列不命中', () => {
    const spans: LinkSpan[] = [{ text: '你好', link: { url: './a.md', kind: 'document' } }]
    expect(findLinkAt(spans, 0)).toMatchObject({ url: './a.md', startCol: 0, endCol: 4 })
    expect(findLinkAt(spans, 3)?.url).toBe('./a.md')
    expect(findLinkAt(spans, 4)).toBeNull()
    expect(findLinkAt(spans, -1)).toBeNull()
    expect(findLinkAt(spans, Number.NaN)).toBeNull()
    expect(findLinkAt([], 0)).toBeNull()
  })
})

describe('openCommandFor / openLink', () => {
  test('openCommandFor 按平台构造命令并区分文档路径与 URL', () => {
    expect(openCommandFor('https://example.com/a', 'darwin')).toEqual({
      command: 'open',
      args: ['https://example.com/a'],
      target: 'https://example.com/a',
      kind: 'link',
    })
    expect(openCommandFor('https://example.com/a', 'win32')).toEqual({
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', 'https://example.com/a'],
      target: 'https://example.com/a',
      kind: 'link',
    })
    expect(openCommandFor('./a.md', 'linux')).toEqual({
      command: 'xdg-open',
      args: ['./a.md'],
      target: './a.md',
      kind: 'document',
    })
    expect(openCommandFor('agent://thread/1', 'linux')).toMatchObject({
      kind: 'agent',
      target: 'agent://thread/1',
    })
  })

  test('file:// 本地文档解码为路径（POSIX 空格 / Windows 盘符）', () => {
    expect(openCommandFor('file:///tmp/a%20b.md', 'linux')).toMatchObject({
      kind: 'document',
      target: '/tmp/a b.md',
      args: ['/tmp/a b.md'],
    })
    expect(openCommandFor('file:///C:/Users/a%20b.md', 'win32')).toMatchObject({
      kind: 'document',
      target: 'C:\\Users\\a b.md',
      args: ['url.dll,FileProtocolHandler', 'C:\\Users\\a b.md'],
    })
  })

  test('win32 打开命令不经 cmd/shell 解析，含 & 与 | 的 target 原样作为单个参数', () => {
    const targets = [
      'https://example.com/?a=1&calc',
      'https://example.com/?a=1|calc',
      'https://example.com/?x=1&calc&y=2|calc',
    ]
    for (const target of targets) {
      expect(sanitizeLinkUrl(target)).toBe(target)
      const command = openCommandFor(target, 'win32')
      expect(command).not.toBeNull()
      expect(command!.command).toBe('rundll32.exe')
      expect(command!.command.toLowerCase()).not.toContain('cmd')
      expect(command!.args).toEqual(['url.dll,FileProtocolHandler', target])
      expect(command!.args.some((arg) => arg === '/c' || arg === 'start')).toBe(false)
      expect(command!.args.filter((arg) => arg === target)).toHaveLength(1)
      expect(command!.target).toBe(target)
    }
  })

  test('非法 URL 返回 null', () => {
    expect(openCommandFor('javascript:alert(1)', 'linux')).toBeNull()
    expect(openCommandFor('', 'linux')).toBeNull()
  })

  test('opener 注入：本地文件收到路径，URL 收到 URL，且不直接执行', () => {
    const calls: Array<{ target: string; info: OpenLinkInfo }> = []
    const opener = (target: string, info: OpenLinkInfo): boolean => {
      calls.push({ target, info })
      return true
    }
    const doc = openLink('file:///tmp/guide.md', {
      platform: 'linux',
      opener,
      confirm: () => true,
    })
    expect(doc).toMatchObject({ ok: true, kind: 'document', target: '/tmp/guide.md', policy: 'confirm' })
    expect(doc.command?.command).toBe('xdg-open')
    expect(calls[0]?.target).toBe('/tmp/guide.md')
    expect(calls[0]?.info.kind).toBe('document')

    const web = openLink(' https://example.com/a ', { platform: 'darwin', opener })
    expect(web).toMatchObject({ ok: true, kind: 'link', url: 'https://example.com/a' })
    expect(calls[1]?.target).toBe('https://example.com/a')
    expect(calls[1]?.info.command?.command).toBe('open')
  })

  test('未注入 opener：返回构造好的命令与失败原因，不执行', () => {
    const result = openLink('https://example.com', { platform: 'linux' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('no opener')
    expect(result.command).toEqual({
      command: 'xdg-open',
      args: ['https://example.com'],
      target: 'https://example.com',
      kind: 'link',
    })
    expect(result.target).toBe('https://example.com')
  })

  test('非法 URL 不调用 opener', () => {
    let called = 0
    const result = openLink('javascript:alert(1)', {
      opener: () => {
        called += 1
        return true
      },
    })
    expect(result).toMatchObject({ ok: false, url: null, kind: null, policy: 'block', code: 'invalid' })
    expect(called).toBe(0)
  })

  test('linkOpenPolicy：远程放行；本地需确认；可执行 / UNC 直接拒绝', () => {
    for (const remote of ['https://example.com/a', 'http://example.com', 'mailto:a@b.com']) {
      expect(linkOpenPolicy(remote, 'win32'), remote).toMatchObject({ policy: 'allow' })
    }
    for (const local of ['./docs/readme.md', 'file:///tmp/a.md', 'C:\\Users\\a\\notes.md', 'file:///C:/Users/a/notes.md']) {
      expect(linkOpenPolicy(local, 'win32'), local).toMatchObject({ policy: 'confirm', code: 'local' })
    }
    for (const exe of [
      './scripts/setup.bat',
      'C:\\Users\\Public\\x.vbs',
      'C:\\Windows\\x.ps1',
      'file:///C:/Windows/x.js',
      'C:\\temp\\x.exe.',
      'file:///tmp/run.CMD',
    ]) {
      expect(linkOpenPolicy(exe, 'win32'), exe).toMatchObject({ policy: 'block', code: 'executable' })
    }
    for (const unc of [
      '\\\\host\\share\\x.md',
      '//host/share/x.md',
      '\\\\?\\C:\\temp\\x.md',
      '\\\\.\\C:\\temp\\x.md',
      '//?/C:/temp/x.md',
      'file://server/share/x.md',
      'file:////server/share/x.md',
      'file://localhost/share/x.md',
    ]) {
      if (unc === 'file://localhost/share/x.md') {
        // localhost 主机名是标准本地 file URL，不按远程共享拒绝。
        expect(linkOpenPolicy(unc, 'linux'), unc).toMatchObject({ policy: 'confirm' })
      } else {
        expect(linkOpenPolicy(unc, 'linux'), unc).toMatchObject({ policy: 'block', code: 'unc' })
      }
    }
    expect(isUncPath('\\\\host\\share')).toBe(true)
    expect(isUncPath('//host/share')).toBe(true)
    expect(isUncPath('C:\\Users\\a.md')).toBe(false)
    expect(isUncPath('./docs/a.md')).toBe(false)
  })

  test('本地 / 可执行 / UNC 链接不提供确认或确认拒绝时不调用 opener', () => {
    let called = 0
    const opener = (): boolean => {
      called += 1
      return true
    }
    const exe = openLink('./scripts/setup.bat', { platform: 'win32', opener })
    expect(exe).toMatchObject({ ok: false, policy: 'block', code: 'executable' })
    const unc = openLink('\\\\host\\share\\readme.md', { platform: 'win32', opener })
    expect(unc).toMatchObject({ ok: false, policy: 'block', code: 'unc' })
    const noConfirm = openLink('./docs/readme.md', { platform: 'win32', opener })
    expect(noConfirm).toMatchObject({ ok: false, policy: 'confirm', needsConfirm: true })
    const refused = openLink('./docs/readme.md', {
      platform: 'win32',
      opener,
      confirm: () => false,
    })
    expect(refused).toMatchObject({ ok: false, policy: 'confirm' })
    expect(called).toBe(0)

    const confirmed = openLink('./docs/readme.md', {
      platform: 'win32',
      opener,
      confirm: () => true,
    })
    expect(confirmed).toMatchObject({ ok: true, policy: 'confirm' })
    expect(called).toBe(1)
    expect(openCommandFor('./scripts/setup.bat', 'win32')).toBeNull()
    expect(openCommandFor('\\\\host\\share\\x.md', 'win32')).toBeNull()
  })

  test('opener 返回 false / 错误对象 / 抛错都折叠为失败', () => {
    expect(openLink('https://a.test', { opener: () => false })).toMatchObject({ ok: false })
    const objectError = openLink('https://a.test', { opener: () => ({ ok: false, error: 'denied' }) })
    expect(objectError.ok).toBe(false)
    expect(objectError.error).toBe('denied')
    const thrown = openLink('https://a.test', {
      opener: () => {
        throw new Error('boom')
      },
    })
    expect(thrown.ok).toBe(false)
    expect(thrown.error).toContain('boom')
  })
})
