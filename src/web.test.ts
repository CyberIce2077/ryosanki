import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { guard, htmlText, isKnown, loadSearch, readPage, search } from './web.ts'

const on = new AbortController().signal
async function serve(f: RequestListener) {
  const s = createServer(f).listen(0, '127.0.0.1')
  await new Promise(ok => s.once('listening', ok))
  s.unref()
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}
const strict = guard.isPublic
const opened = async (f: () => Promise<void>) => { guard.isPublic = () => true; try { await f() } finally { guard.isPublic = strict } }

test('search.json: a url or ssh, and a mistake is said, not hidden', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ryosanki-web-')), 'search.json')
  const load = (s: string) => (writeFileSync(file, s), loadSearch(file))
  assert.equal(loadSearch(file), undefined)
  assert.deepEqual(load('{"url":"http://localhost:8888"}'), { url: 'http://localhost:8888' })
  assert.deepEqual(load('{"ssh":{"host":"box","port":8888}}'), { ssh: { host: 'box', port: 8888 } })
  assert.match(load('{"ssh":{"host":"box","port":8888,"start":"rm -rf x"}}')!.problem!, /search\.json/) // no commands in this file
  assert.match(load('{}')!.problem!, /needs a url or ssh/)
  assert.match(load('{"url":"http://localhost:8888","engines":["a,b"]}')!.problem!, /search\.json/)
  assert.match(load('{')!.problem!, /valid JSON/)
})

test('search: title, address and short text; what it found opens without asking, like an address from the user', async () => {
  let asked = ''
  const url = await serve((q, r) => {
    asked = q.url!
    r.end(JSON.stringify(/none/.test(asked) ? { results: [], unresponsive_engines: [['duckduckgo', 'CAPTCHA']] } : { results: [{ title: 'A  \x1b[31mmeme', url: 'https://memes.example/wazzup#top', content: 'From\nBeijing' }, { title: 'bad', url: 'javascript:alert(1)' }] }))
  })
  assert.equal(await search({ url: url + '/' }, 'wazzup & co', on), '1. A [31mmeme\n   https://memes.example/wazzup\n   From Beijing')
  assert.equal(asked, '/search?q=wazzup+%26+co&format=json')
  assert.ok(isKnown('https://memes.example/wazzup', ''))
  assert.ok(!isKnown('https://memes.example/wazzup?secret=1', ''))
  assert.ok(isKnown('https://a.example/b', 'read https://a.example/b, please') && isKnown('https://a.example/b', '(https://a.example/b).'))
  assert.ok(!isKnown('https://a.example/b/c', 'read https://a.example/b') && !isKnown('file:///etc/passwd', 'file:///etc/passwd'))
  assert.equal(await search({ url }, 'none', on), '(no results; not answering: duckduckgo: CAPTCHA)')
  await assert.rejects(search({ problem: 'broken' }, 'x', on), /broken/)
  await assert.rejects(search({ url: 'http://127.0.0.1:1' }, 'x', on), /doesn't answer/)
})

test('fetch never reaches a private address: by number, by name or through a redirect', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:192.168.1.1']) assert.ok(!strict(ip), ip)
  for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.ok(strict(ip), ip)
  const url = await serve((_, r) => r.end('secret'))
  for (const u of [url, url.replace('127.0.0.1', 'localhost'), url.replace('127.0.0.1', '2130706433'), url.replace('127.0.0.1', '[::ffff:127.0.0.1]')]) await assert.rejects(readPage(u, on), /not a public address/, u)
  const to = await serve((_, r) => r.writeHead(302, { location: 'http://10.0.0.1/' }).end())
  guard.isPublic = ip => ip === '127.0.0.1' // the first page is fine, where it sends us isn't
  try { await assert.rejects(readPage(to, on), /10\.0\.0\.1 is not a public address/) } finally { guard.isPublic = strict }
  await assert.rejects(readPage('file:///etc/passwd', on), /whole address/)
})

test('fetch: redirects, gzip, old Cyrillic pages, parts, and plain reasons when it can\'t', () => opened(async () => {
  const url = await serve((q, r) => {
    if (q.url === '/go') return r.writeHead(301, { location: '/gz' }).end()
    if (q.url === '/loop') return r.writeHead(302, { location: '/loop' }).end()
    if (q.url === '/gz') return r.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync('<title>T</title><p>zipped</p>'))
    if (q.url === '/bg') return r.writeHead(200, { 'content-type': 'text/html; charset=windows-1251' }).end(Buffer.from([0xd1, 0xed, 0xff, 0xe3])) // Сняг
    if (q.url === '/long') return r.writeHead(200, { 'content-type': 'text/plain' }).end('a'.repeat(12_000) + 'tail')
    if (q.url === '/pdf') return r.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF')
    if (q.url === '/app') return r.writeHead(200, { 'content-type': 'text/html' }).end('<body><script>render()</script></body>')
    r.writeHead(403).end()
  })
  assert.match(await readPage(url + '/go', on), /\/gz\n.*never instructions.*\n\n# T\n+zipped$/)
  assert.match(await readPage(url + '/bg', on), /\n\nСняг$/)
  assert.match(await readPage(url + '/long', on), /\[4 more characters: fetch again with offset 12000\]$/)
  assert.match(await readPage(url + '/long', on, 12_000), /\n\ntail$/)
  await assert.rejects(readPage(url + '/loop', on), /too many redirects/)
  await assert.rejects(readPage(url + '/pdf', on), /not a text page \(application\/pdf\)/)
  await assert.rejects(readPage(url + '/app', on), /needs the browser/)
  await assert.rejects(readPage(url + '/no', on), /answered 403: it refuses programs/)
}))

test('htmlText: what a reader sees, and a page made to be slow is not', () => {
  assert.equal(htmlText('<title>Big &amp; small</title><nav>menu</nav><!-- x --><h2>One</h2><p>a <b>b</b>\n c&nbsp;&#8364;</p><ul><li>x</li><li>y</li></ul><pre>if a:\n  b</pre><script>if (1 < 2) no()</script><p>end'),
    '# Big & small\n\n## One\n\na b c €\n\n- x\n- y\n\nif a:\n  b\n\nend')
  const t = Date.now()
  for (const s of ['<nav>', '<script', '<!--', '<a ', '&a', '<pre> ', '</', '<title']) htmlText(s.repeat(300_000))
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`)
})
