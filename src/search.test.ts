import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = (process.env.HOME = mkdtempSync(join(tmpdir(), 'ryosanki-search-'))) // never the user's
mkdirSync(join(home, '.ryosanki'))
// Nothing is downloaded or started: these stand in for the programs the install script runs. Ports 8888–8891 are "taken".
const bin = join(home, 'bin')
mkdirSync(bin)
const fake = (name: string, text: string) => (writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`), chmodSync(join(bin, name), 0o755))
fake('curl', `case "$*" in
  *:8892/config*) [ -f "$HOME/running" ] && echo '{"public_instance": false}'; exit 0 ;;
  *:8892/healthz*) [ -f "$HOME/running" ] && printf OK; exit 0 ;;
  *:8892/*) exit 7 ;;
  *-o*src.tgz) [ ! -f "$HOME/offline" ] || { echo 'curl: (6) Could not resolve host: github.com' >&2; exit 6; }; touch "$HOME/.ryosanki/searxng/src.tgz" ;;
esac`)
fake('tar', 'mkdir -p "$HOME/.ryosanki/searxng/src/searx"')
fake('uv', 'echo "uv $*" >> "$HOME/log"')
fake('uname', 'cat "$HOME/system"')
fake('loginctl', 'exit 1')
fake('sleep', '')
for (const n of ['systemctl', 'launchctl']) fake(n, `echo "${n} $*" >> "$HOME/log"; case "$*" in *restart*|bootstrap*) touch "$HOME/running" ;; bootout*) exit 3 ;; *disable*) rm -f "$HOME/running" ;; esac`)
fake('ssh', 'for last; do :; done; echo "ssh $*" >> "$HOME/log"; exec sh -c "$last"')
process.env.PATH = `${bin}:${process.env.PATH}`
const { addSearch, install, searchScreen } = await import('./search.ts')
const { health, loadSearch, saveSearch } = await import('./web.ts')

const on = new AbortController().signal
const file = (name: string) => join(home, name)
const D = file('.ryosanki/searxng')
let results: object[] = []
let asked = [] as string[]
const server = createServer((q, r) => {
  asked.push(q.url!)
  if (q.url === '/config') return r.end(JSON.stringify({ engines: [['yahoo', true], ['google', false]].map(([name, enabled]) => ({ name, enabled, categories: ['general', 'web'] })).concat({ name: 'bing images', enabled: true, categories: ['images', 'web'] }) }))
  r.end(JSON.stringify(/engines=google/.test(q.url!) ? { results: [], unresponsive_engines: [['google', 'CAPTCHA']] } : { results }))
})
const free = await new Promise<boolean>(ok => server.once('error', () => ok(false)).listen(8892, '127.0.0.1', () => ok(true)))
const skip = !free && 'port 8892 is in use'
after(() => void server.close())
beforeEach(() => {
  for (const f of ['running', 'offline', 'log', '.ryosanki/search.json']) rmSync(file(f), { force: true })
  writeFileSync(file('system'), 'Linux\n')
  results = [{ title: 'Wikipedia', url: 'https://en.wikipedia.org/', content: '', engines: ['yahoo'] }]
  asked = []
  health.clear()
})

type Json = any
// The screen with a scripted user: each [key, what] in turn; returns the rows after the last one, and what was written.
const press = async (keys: [string, 'toggle' | 'enter'][], menu = 0, form?: string[]) => {
  let rows: Json[] = []
  const out: string[] = []
  await searchScreen({
    write: (t: string) => void out.push(t), working() {}, prefill: (t: string) => void out.push(`PREFILL ${t}`), pickMode: async () => menu,
    askForm: async (_: string, fields: Json[], check: Json) => { if (form) for (const [i, v] of form.entries()) (fields[i].text = v), await check(i, fields, on, () => {}); return form },
    pickMcp: async (start: Json, act: Json) => { rows = start; for (const [k, w] of keys) rows = await act(k, w); return true },
  } as Json)
  return { rows, out: out.join('\n'), row: (k: string) => rows.find(r => r.key === k) }
}

test('install: every step in order on Linux, over ssh, then saved; a running one is used as it is', { skip }, async () => {
  const steps: string[] = []
  const r = await install('box', s => void steps.push(s), on).catch(e => e) // the test search goes through a tunnel the stand-in ssh can't make
  assert.deepEqual(steps, ['LOOK', 'UV', 'SEARXNG', 'PACKAGES', 'START', 'TEST'])
  assert.equal(r.step, 'TEST')
  assert.ok(!existsSync(file('.ryosanki/search.json')))
  assert.match(readFileSync(join(D, 'settings.yml'), 'utf8'), /bind_address: "127\.0\.0\.1", port: 8892, secret_key: "[0-9a-f]{64}"/)
  assert.match(readFileSync(file('.config/systemd/user/ryosanki-searxng.service'), 'utf8'), new RegExp(`ExecStart=${D}/venv/bin/python -m searx.webapp`))
  steps.length = 0
  await install(undefined, s => void steps.push(s), on)
  assert.deepEqual(steps, ['LOOK', 'TEST'])
  assert.deepEqual(loadSearch(), { url: 'http://127.0.0.1:8892', installed: true })
  writeFileSync(join(D, 'settings.yml'), '') // someone else's: never offered to uninstall
  await install(undefined, () => {}, on)
  assert.deepEqual(loadSearch(), { url: 'http://127.0.0.1:8892' })
})

test('install on macOS: a plist that launchd can read; what it leaves for the user is said', { skip }, async () => {
  writeFileSync(file('system'), 'Darwin\n')
  assert.equal((await install(undefined, () => {}, on)).note, '')
  assert.match(readFileSync(file('Library/LaunchAgents/ryosanki.searxng.plist'), 'utf8'), new RegExp(`<string>${D}/venv/bin/python</string>[\\s\\S]*<string>${D}/settings.yml</string>`))
  assert.match(readFileSync(file('log'), 'utf8'), /launchctl bootstrap gui\/\d+ /)
  rmSync(file('running'))
  writeFileSync(file('system'), 'Linux\n')
  assert.match((await install(undefined, () => {}, on)).note, /enable-linger/)
})

test('/search: not set up, a step fails and the AI can take over, then it installs, and uninstall leaves nothing', { skip }, async () => {
  const first = await press([])
  assert.ok(first.row('+there') && first.row('+have') && first.row('+talk') && !first.row('+fix'))
  assert.match((await press([['+talk', 'enter']])).out, /PREFILL Set up web search for me on: $/)
  writeFileSync(file('offline'), '')
  const bad = await press([['+here', 'enter'], ['+fix', 'enter']])
  assert.match(bad.out, /SEARXNG failed: curl: \(6\)[\s\S]*PREFILL Setting up web search on this computer stopped at SEARXNG: curl: \(6\)/)
  assert.ok(!existsSync(file('.ryosanki/search.json')))
  rmSync(file('offline'))
  const good = await press([['+here', 'enter']])
  assert.match(good.out, /THIS COMPUTER:8892/)
  assert.match(good.row('server').cols, /READY/)
  await press([['server', 'enter']], 2)
  assert.ok(!existsSync(D) && !existsSync(file('.ryosanki/search.json')) && !existsSync(file('.config/systemd/user/ryosanki-searxng.service')))
})

test('/search: one that runs already, its engines on and off, what each did, and search off', { skip }, async () => {
  const added = await press([['+have', 'enter']], 0, ['', '8892'])
  assert.deepEqual(added.rows.map(r => [r.key, r.on]), [['server', true], ['engine yahoo', true], ['engine google', false]]) // no image search
  assert.match(added.row('engine yahoo').cols, /ANSWERS/)
  const tried = await press([['engine google', 'enter']])
  assert.match(tried.row('engine google').cols, /BLOCKED.*CAPTCHA/)
  assert.equal(loadSearch()!.engines, undefined) // trying one doesn't turn it on
  await press([['engine google', 'toggle']])
  assert.deepEqual(loadSearch()!.engines, ['yahoo', 'google'])
  const one = await press([['engine google', 'toggle'], ['engine yahoo', 'toggle']])
  assert.deepEqual(loadSearch()!.engines, ['yahoo'])
  assert.match(one.row('server').cols, /one engine has to stay on/)
  await press([['server', 'enter']])
  assert.match(asked.findLast(u => u.startsWith('/search'))!, /engines=yahoo$/)
  await press([['server', 'toggle']])
  assert.equal(loadSearch()!.off, true)
  await press([['server', 'toggle']])
  assert.ok(!('off' in loadSearch()!))
  await press([['server', 'enter']], 1)
  assert.equal(loadSearch(), undefined)
})

test('add_search: nothing before the yes, every value is shown, saved only when a search found something', { skip }, async () => {
  let shown = ''
  const yes = async (d: string) => ((shown = d), { ok: true })
  await assert.rejects(addSearch({ port: 8892 }, async () => ({ ok: false, why: 'not now' }), on), /said: "not now"/)
  await assert.rejects(addSearch({ port: 8892, ssh: '-oProxyCommand=x' }, yes, on), /ssh: a name/)
  assert.deepEqual([asked, shown], [[], ''])
  const found = results
  results = []
  await assert.rejects(addSearch({ port: 8892 }, yes, on), /nothing saved/)
  assert.equal(loadSearch(), undefined)
  results = found
  assert.match(await addSearch({ port: 8892 }, yes, on), /^saved[\s\S]*1\. Wikipedia/)
  assert.match(shown, /^this computer, port 8892\n/)
  saveSearch(undefined)
  await addSearch({ install: true }, yes, on)
  assert.match(shown, /^install SearXNG on this computer\n/)
  assert.ok(loadSearch()!.installed)
})
