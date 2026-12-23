import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = (process.env.HOME = mkdtempSync(join(tmpdir(), 'ryosanki-remote-'))) // never the user's
mkdirSync(join(home, '.ryosanki'))
const { address, answers, hangUp, HOST, isUp, look, magicPacket, onConnect, reach, SSH, sshRun, test: tryModel, tunnelled, waits } = await import('./remote.ts')
const { chatQuery, loadProviders, PROVIDERS, saveProvider, until } = await import('./openai.ts')
const { addProvider, listProviders, nameFor } = await import('./providers.ts')

// ssh's part, played by a script: -L forwards for real, a command runs here, and files say what's wrong with "the computer".
const at = (name: string) => join(home, name)
writeFileSync(at('ssh'), `#!${process.execPath}
const fs = require('fs'), net = require('net'), { spawn } = require('child_process')
const a = process.argv.slice(2), has = f => fs.existsSync(${JSON.stringify(home)} + '/' + f)
fs.appendFileSync(${JSON.stringify(at('log'))}, JSON.stringify(a) + '\\n')
const die = s => (console.error(s), process.exit(255))
if (has('asleep')) die(a.includes('box.local') ? 'ssh: Could not resolve hostname box.local: nodename nor servname provided, or not known' : 'ssh: connect to host gpubox port 22: Operation timed out')
if (has('stranger')) die('me@gpubox: Permission denied (publickey).')
const l = a.indexOf('-L')
if (l >= 0) {
  const [ip, from, to, port] = a[l + 1].split(':')
  net.createServer(s => { const r = net.connect(+port, to); s.pipe(r).pipe(s); s.on('error', () => r.destroy()); r.on('error', () => s.destroy()) }).listen(+from, ip)
} else spawn('sh', ['-c', a.at(-1)], { stdio: 'inherit' }).on('close', c => process.exit(c))
`)
chmodSync(at('ssh'), 0o755)
Object.assign(waits, { ssh: at('ssh'), again: 50, wake: 3000, start: 3000, boot: 200 })

type Json = any
const servers: Server[] = []
// routes: path → its JSON answer (a function gets the request's body)
const serve = async (routes: Record<string, Json>, port = 0) => {
  const s = createServer((req, res) => {
    let body = ''
    req.on('data', d => (body += d)).on('end', () => {
      const route = routes[req.url!.split('?')[0]]
      const out = typeof route === 'function' ? route(body ? JSON.parse(body) : {}, req.headers) : route
      if (typeof out === 'string') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(out)
      res.writeHead(out === undefined ? 404 : (out.status ?? 200), { 'content-type': 'application/json' }).end(JSON.stringify(out ?? {}))
    })
  }).listen(port, '127.0.0.1')
  await new Promise(ok => s.once('listening', ok))
  servers.push(s)
  return (s.address() as AddressInfo).port
}
const free = async () => { const p = await serve({}); await new Promise(ok => servers.pop()!.close(ok)); return p }
const notes: string[] = []
onConnect(n => void notes.push(`${n.name}:${n.what}`))
beforeEach(() => { notes.length = 0; hangUp('gpubox'); for (const f of ['asleep', 'stranger', 'log', 'ran']) rmSync(at(f), { force: true }) })
after(() => { hangUp('gpubox'); for (const s of servers) s.closeAllConnections(), s.close() })
const list = { '/v1/models': { data: [{ id: 'm', owned_by: 'llamacpp', context_length: 1048576, status: { args: ['--ctx-size', '65536', '--parallel', '2'] } }] } }

test('ssh: one tunnel for every job that asks, closed by hangUp', async () => {
  const port = await serve(list)
  const ssh = { host: 'gpubox', port }
  const [a, b] = await Promise.all([reach('gpubox', ssh), reach('gpubox', ssh)])
  assert.equal(a, b)
  assert.ok(await answers(a))
  assert.deepEqual(notes, ['gpubox:CONNECTED'])
  const args = readFileSync(at('log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[])
  assert.equal(args.length, 1)
  assert.deepEqual(args[0].slice(-2), ['--', 'gpubox'])
  assert.ok(args[0].includes('BatchMode=yes') && args[0].includes('ExitOnForwardFailure=yes'))
  hangUp('gpubox')
  await new Promise(ok => setTimeout(ok, 200))
  assert.equal(await answers(a), false)
})

test('ssh: a computer that sleeps is switched on, and its server started', async () => {
  const port = await free()
  writeFileSync(at('asleep'), '')
  setTimeout(() => rmSync(at('asleep')), 300)
  const seen = setInterval(() => existsSync(at('ran')) && (clearInterval(seen), void serve(list, port)), 50)
  const base = await reach('gpubox', { host: 'gpubox', port, wake: '02:00:00:00:00:01', start: `touch '${at('ran')}'` })
  assert.ok(await answers(base))
  assert.deepEqual(notes, ['gpubox:WAKING', 'gpubox:STARTING', 'gpubox:CONNECTED'])
})

test('ssh: what went wrong, how to fix it, and no second wait for the same failure', async () => {
  const port = await free()
  const fails = (ssh: Json, re: RegExp, again = true) => assert.rejects(reach('gpubox', ssh, { again }), re)
  writeFileSync(at('stranger'), '')
  await fails({ host: 'gpubox', port }, /GPUBOX: ssh couldn't sign in · .*`ssh gpubox`/)
  rmSync(at('stranger'))
  await fails({ host: 'gpubox', port }, /couldn't sign in/, false) // remembered
  await fails({ host: 'gpubox', port }, /nothing answers on port \d+ there · start the AI server/)
  assert.ok(isUp('gpubox')) // the tunnel is open, only the AI isn't running (/providers asks for the start command)
  await fails({ host: 'gpubox', port, start: 'echo sudo: a password is required >&2; exit 1' }, /its start command failed \(sudo: a password is required\)/)
  writeFileSync(at('asleep'), '')
  await fails({ host: 'elsewhere', port }, /ELSEWHERE doesn't answer .* is it switched on/)
  waits.ssh = '/nowhere/ssh'
  assert.equal((await sshRun('gpubox', 'true')).code, 255)
  waits.ssh = at('ssh')
})

test('ssh: Esc leaves at once', async () => {
  writeFileSync(at('asleep'), '')
  const stop = new AbortController()
  const p = reach('gpubox', { host: 'gpubox', port: 1, wake: '02:00:00:00:00:01' })
  p.catch(() => {})
  setTimeout(() => stop.abort(new Error('esc')), 100)
  const t0 = Date.now()
  await assert.rejects(until(p, stop.signal), /esc/)
  assert.ok(Date.now() - t0 < 1000)
  await assert.rejects(p)
})

test('ssh: hanging up while it connects leaves nothing running; a server that loads is waited for; a .local name can be woken', async () => {
  const port = await free()
  const p = reach('gpubox', { host: 'gpubox', port, start: `touch '${at('ran')}'` })
  p.catch(() => {})
  setTimeout(() => hangUp('gpubox'), 20)
  await assert.rejects(p, /closed/)
  assert.ok(!existsSync(at('ran')) && !isUp('gpubox'))
  const t0 = Date.now()
  const loading = await serve({ '/v1/models': () => (Date.now() - t0 < 600 ? { status: 503 } : list['/v1/models']) })
  assert.ok(await answers(await reach('gpubox', { host: 'gpubox', port: loading, start: `touch '${at('ran')}'` })))
  assert.ok(!existsSync(at('ran')))
  hangUp('gpubox')
  notes.length = 0
  writeFileSync(at('asleep'), '')
  setTimeout(() => rmSync(at('asleep')), 200)
  await reach('gpubox', { host: 'box.local', port: loading, wake: '02:00:00:00:00:01' })
  assert.deepEqual(notes, ['gpubox:WAKING', 'gpubox:CONNECTED'])
})

test('a host can never be an option of ssh', () => {
  for (const ok of ['gpubox', 'me@192.168.1.5', 'a-b.local', 'me@fe80::1']) assert.ok(HOST.test(ok), ok)
  for (const bad of ['-oProxyCommand=x', 'a b', 'a;b', '$(x)', '']) assert.ok(!HOST.test(bad), bad)
  assert.ok(!SSH.safeParse({ host: '-oProxyCommand=x', port: 1 }).success)
  assert.ok(!SSH.safeParse({ host: 'a', port: 0 }).success)
  const p = magicPacket('01-23-45-67-89-ab')
  assert.equal(p.length, 102)
  assert.equal(p.subarray(96).toString('hex'), '0123456789ab')
})

test('look: models and their context from each kind of server; test reads the real one', async () => {
  const llama = `http://127.0.0.1:${await serve({ ...list, '/v1/chat/completions': { choices: [{}] }, '/props': { default_generation_settings: { n_ctx: 30000 } } })}/v1`
  const a = await look(llama)
  assert.deepEqual([a.kind, a.models[0].context], ['llama.cpp', 32768])
  assert.equal(await tryModel(llama, a.models[0], a.kind), 30000)
  const ollama = `http://127.0.0.1:${await serve({
    '/v1/models': { data: [{ id: 'chat' }, { id: 'vec' }] }, '/api/tags': { models: [] }, '/v1/chat/completions': { choices: [{}] }, '/api/ps': { models: [{ name: 'chat', context_length: 4096 }] },
    '/api/show': (b: Json) => (b.model === 'chat' ? { capabilities: ['completion', 'tools', 'vision'], model_info: { 'x.context_length': 262144 } } : { capabilities: ['embedding'] }),
  })}/v1`
  const b = await look(ollama)
  assert.deepEqual(b, { kind: 'ollama', models: [{ id: 'chat', context: undefined, tools: true, images: true, chat: true }, { id: 'vec', context: undefined, tools: false, images: false, chat: false }] })
  assert.equal(await tryModel(ollama, b.models[0], b.kind), 4096) // what it runs with, not the model's maximum
  const web = `http://127.0.0.1:${await serve({ '/v1/models': (_: Json, h: Json) => (h.authorization === 'Bearer k' ? { data: [{ id: 'v/x', context_length: 200000, supported_parameters: ['temperature'], architecture: { input_modalities: ['text', 'image'] } }] } : { status: 401 }), '/v1/chat/completions': { status: 500 } })}/v1`
  await assert.rejects(look(web), { status: 401 })
  const c = await look(web, 'k')
  assert.deepEqual(c, { kind: 'server', models: [{ id: 'v/x', chat: true, context: 200000, tools: false, images: true }] })
  await assert.rejects(tryModel(web, c.models[0], c.kind, 'k'), /answered with an error \(500\)/)
})

test('look and test: a service that serves less than the maximum, and an error sent as 200', async () => {
  const base = `http://127.0.0.1:${await serve({ '/v1/models': { data: [{ id: 'x', context_length: 1048576, top_provider: { context_length: 262144 } }] }, '/v1/chat/completions': { error: { message: 'no capacity' } } })}/v1`
  const { kind, models } = await look(base)
  assert.equal(models[0].context, 262144)
  await assert.rejects(tryModel(base, models[0], kind), /x didn't answer \(no capacity\)/)
})

// The screen's logic with a scripted user: Enter on a row, then what the model list is left at.
const press = async (key: string, what: 'toggle' | 'enter', on?: (ids: string[]) => boolean[], menu = 0) => {
  const out: string[] = []
  await listProviders({
    write: (t: string) => void out.push(t), working() {}, prefill() {}, choose: async () => [undefined], pickMode: async () => menu, askForm: async () => undefined,
    pickToggles: async (_: string, rows: { label: string }[]) => ({ entered: true, on: on!(rows.map(r => r.label)) }),
    pickMcp: async (_: Json, act: Json) => (out.push(JSON.stringify(await act(key, what))), true),
  } as Json)
  return out.join('\n')
}
test('/providers: only the row you chose changes, only models that answered are saved', async () => {
  const baseUrl = `http://127.0.0.1:${await serve({ '/v1/models': { data: [{ id: 'a', max_model_len: 50000 }, { id: 'broken', max_model_len: 50000 }] }, '/v1/chat/completions': (b: Json) => (b.model === 'a' ? { choices: [{}] } : { status: 500 }) })}/v1`
  const work = { baseUrl, key: 'sk-work', models: { a: { context: 9000 } } }
  writeFileSync(PROVIDERS, JSON.stringify({ work, home: { baseUrl: baseUrl + '/', key: 'sk-home', off: true, models: { a: { context: 8000 } } } }))
  const out = await press('home', 'enter', ids => ids.map(() => true))
  const saved = JSON.parse(readFileSync(PROVIDERS, 'utf8'))
  assert.deepEqual(saved, { work, home: { baseUrl: baseUrl + '/', key: 'sk-home', models: { a: { context: 8000 } } } }) // on again, its own context kept
  assert.match(out, /broken answered with an error \(500\)/)
  assert.ok(!/sk-(work|home)/.test(out))
  await press('home', 'enter', undefined, 1) // 削除 REMOVE
  assert.deepEqual(JSON.parse(readFileSync(PROVIDERS, 'utf8')), { work })
  await press('work', 'toggle')
  assert.equal(JSON.parse(readFileSync(PROVIDERS, 'utf8')).work.off, true)
})

test('tunnelled: only a port that ssh itself listens on', async () => {
  assert.equal(await tunnelled(await serve({})), false)
  assert.equal(await tunnelled(await free()), false)
})

test('add_provider: nothing runs before the yes, every value is shown, only a model that answered is saved', async () => {
  const mine = { baseUrl: 'https://x.com/v1', key: 'sk-1', models: { a: { context: 1000 } } }
  const file = () => JSON.parse(readFileSync(PROVIDERS, 'utf8'))
  writeFileSync(PROVIDERS, JSON.stringify({ mine }))
  const port = await serve({ '/v1/models': { data: [{ id: 'good', max_model_len: 50000 }, { id: 'bad', max_model_len: 50000 }, { id: 'my-embed' }] }, '/v1/chat/completions': (b: Json) => (b.model === 'good' ? { choices: [{}] } : { status: 500 }) })
  const { signal } = new AbortController()
  let shown = ''
  const yes = async (d: string) => ((shown = d), { ok: true })
  const box = { ssh: 'gpubox', port, start: 'systemctl start ai', wake: '02:00:00:00:00:01' }
  await assert.rejects(addProvider(box, async () => ({ ok: false, why: 'other port' }), signal), /declined and said: "other port"/)
  assert.ok(!existsSync(at('log'))) // no ssh yet
  assert.match(await addProvider(box, yes, signal), /gpubox\/good, context 50000\nnot saved: bad answered with an error/)
  for (const x of ['gpubox', String(port), 'systemctl start ai', '02:00:00:00:00:01']) assert.ok(shown.includes(x), x)
  assert.deepEqual(file(), { mine, gpubox: { ssh: { host: 'gpubox', port, start: box.start, wake: box.wake }, models: { good: { context: 50000, price: { input: 0, output: 0 } } } } })
  assert.ok(!isUp('+tool'))
  shown = ''
  await assert.rejects(addProvider({ port, ssh: '-oProxyCommand=x' }, yes, signal), /host/)
  await assert.rejects(addProvider({ port, start: 'x' }, yes, signal), /over ssh/)
  assert.equal(shown, '') // bad values never reach the user
  await assert.rejects(addProvider({ port, models: ['none'] }, yes, signal), /it has no none\. It has: good, bad/)
  await assert.rejects(addProvider({ port, models: ['bad'] }, yes, signal), /nothing saved: bad answered/)
  assert.deepEqual(Object.keys(file()), ['mine', 'gpubox'])
})

test('address and names', () => {
  assert.equal(address('8080'), 'http://localhost:8080/v1')
  assert.equal(address('localhost:1234'), 'http://localhost:1234/v1')
  assert.equal(address('192.168.1.5:8000/v1/'), 'http://192.168.1.5:8000/v1')
  assert.equal(address('openrouter.ai/api/v1/chat/completions'), 'https://openrouter.ai/api/v1')
  assert.equal(address('https://me:pw@x.com'), undefined)
  assert.equal(address('no way'), undefined)
  const web = { baseUrl: 'https://api.openai.com/v1' }
  assert.equal(nameFor(web, 'server', {}), 'openai')
  assert.equal(nameFor(web, 'server', { openai: { baseUrl: 'https://other/v1', models: {} } }), 'openai-2')
  assert.equal(nameFor(web, 'server', { mine: { baseUrl: web.baseUrl + '/', models: {} } }), 'mine') // the same address: that one again
  assert.equal(nameFor({ baseUrl: 'http://localhost:11434/v1' }, 'ollama', {}), 'ollama')
  assert.equal(nameFor({ ssh: { host: 'me@gpubox', port: 1 } }, 'llama.cpp', {}), 'gpubox')
})

test('saveProvider keeps the rest of the file, private; a message goes through the tunnel; off says so', async () => {
  const mine = { key: 'sk-1', baseUrl: 'https://x.com/v1', models: { a: { context: 1000 } } }
  writeFileSync(PROVIDERS, JSON.stringify({ mine }))
  const port = await serve({ ...list, '/v1/chat/completions': `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n` })
  const box = { ssh: { host: 'gpubox', port }, models: { m: { context: 9000 } } }
  saveProvider('gpubox', box)
  assert.deepEqual(JSON.parse(readFileSync(PROVIDERS, 'utf8')), { mine, gpubox: box })
  assert.equal(statSync(PROVIDERS).mode & 0o777, 0o600)
  assert.throws(() => saveProvider('bad', { models: {} }), /baseUrl or ssh/)
  let said = ''
  for await (const m of chatQuery({ prompt: 'hello', options: { model: 'gpubox/m' } })) if (m.type === 'result' && m.subtype === 'success') said = m.result
  assert.equal(said, 'hi')
  saveProvider('gpubox', { ...box, off: true })
  assert.deepEqual(loadProviders().models.map(m => m.name), ['mine/a'])
  assert.throws(() => chatQuery({ prompt: 'x', options: { model: 'gpubox/m' } }), /GPUBOX is turned off · turn it on in \/providers/)
  saveProvider('gpubox', undefined)
  assert.deepEqual(JSON.parse(readFileSync(PROVIDERS, 'utf8')), { mine })
})
