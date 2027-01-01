import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { registerHooks } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Events, Models } from './claude.ts'

// A provider made of scripted answers, and a home of its own (never the user's), set before the modules read it.
const home = (process.env.HOME = mkdtempSync(join(tmpdir(), 'ryosanki-openai-')))
const dir = mkdtempSync(join(tmpdir(), 'ryosanki-project-'))
process.env.MOCK_KEY = 'sk-mock-secret-1234567890'
type Json = any
let script: ((res: ServerResponse, body: Json) => void)[] = []
let asked: { body: Json; auth?: string }[] = []
const server = createServer((req, res) => {
  let text = ''
  req.on('data', d => (text += d)).on('end', () => {
    const body = JSON.parse(text)
    asked.push({ body, auth: req.headers.authorization })
    ;(script.shift() ?? say('out of script'))(res, body)
  })
}).listen(0, '127.0.0.1')
await new Promise(ok => server.once('listening', ok))
after(() => void (server.closeAllConnections(), server.close()))
const closed = createServer().listen(0, '127.0.0.1') // a port nobody listens on any more
await new Promise(ok => closed.once('listening', ok))
const nobody = `127.0.0.1:${(closed.address() as AddressInfo).port}`
closed.close()
beforeEach(() => void ((script = []), (asked = [])))

const file = join(home, '.ryosanki', 'providers.json')
mkdirSync(join(home, '.ryosanki'))
writeFileSync(file, JSON.stringify({
  mock: {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`, keyEnv: 'MOCK_KEY',
    models: {
      'org/big': { context: 100_000, effort: true, images: true, price: { input: 1, output: 10, cached: 0.1 } },
      plain: { context: 100_000 }, small: { context: 2000 }, mute: { context: 100_000, tools: false },
    },
  },
  down: { baseUrl: `http://${nobody}/v1`, models: { x: { context: 1000 } } },
}))
chmodSync(file, 0o644)
// Claude is played by the same scripted server, with org/big's price, so a turn can mix it with a provider's model.
const real = import.meta.resolve('@anthropic-ai/claude-agent-sdk')
registerHooks({
  resolve: (name, ctx, next) => (name === '@anthropic-ai/claude-agent-sdk' && ctx.parentURL?.endsWith('/claude.ts') ? { url: 'fake:sdk', format: 'module', shortCircuit: true } : next(name, ctx)),
  load: (url, ctx, next) => (url === 'fake:sdk' ? { source: `export * from '${real}'; export const query = q => globalThis.fakeClaude(q)`, format: 'module', shortCircuit: true } : next(url, ctx)),
})
;(globalThis as Json).fakeClaude = (q: Json) => {
  const inner = chatQuery({ ...q, options: { ...q.options, model: 'mock/org/big' } })
  const as = async function* () { for await (const m of inner) yield m.type === 'result' ? { ...m, modelUsage: { [q.options.model]: m.modelUsage['mock/org/big'] } } : m }
  return Object.assign(as(), { getContextUsage: () => inner.getContextUsage() })
}
const { choicesOf, claudeTurn, fromConn, grep, inside, modelInfo } = await import('./claude.ts')
const { costOf } = await import('./context.ts')
const { backgroundUse, tally } = await import('./stats.ts')
const { openStore } = await import('./store.ts')
const { chatQuery, failure, loadProviders, parseArgs, tokensOf, WindowFull } = await import('./openai.ts')

const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
const usage = (input: number, output: number, cached = 0) => `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: input, completion_tokens: output, prompt_tokens_details: { cached_tokens: cached } } })}\n\n`
const sse = (...parts: string[]) => (res: ServerResponse) => (res.writeHead(200, { 'content-type': 'text/event-stream' }), parts.forEach(p => res.write(p)), void res.end())
const DONE = 'data: [DONE]\n\n'
const say = (text: string, input = 100) => sse(': waiting\n\n', chunk({ role: 'assistant', content: text.slice(0, 3) }), chunk({ content: text.slice(3) }), chunk({}, 'stop'), usage(input, 10), DONE)
const call = (index: number, id: string, name: string, args: object | string) => chunk({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }] })
const use = (name: string, args: object | string, input = 100) => sse(call(0, `c${asked.length}`, name, args), chunk({}, 'tool_calls'), usage(input, 10), DONE)
const fail = (status: number, message: string, headers = {}) => (res: ServerResponse) => void res.writeHead(status, headers).end(JSON.stringify({ error: { message } }))

type Log = { text: string; thoughts: string[]; notices: string[]; asks: string[]; state: string }
async function turn(models: Models = {}, on: Partial<Events> = {}, abort = new AbortController(), images: Parameters<typeof claudeTurn>[4] = []) {
  const log: Log = { text: '', thoughts: [], notices: [], asks: [], state: '' }
  const r = await claudeTurn('hello', dir, {
    activity: () => {}, thought: t => log.thoughts.push(t), text: t => (log.text += t), tool: () => {},
    ask: async (name, detail) => (log.asks.push(`${name} ${detail}`), { ok: true }), approve: () => {}, choose: async qs => qs.map(() => undefined), background: () => {}, exit: () => {},
    memory: () => {}, state: t => (log.state = t), recall: async () => 'none', open: () => undefined, take: () => [], notice: t => log.notices.push(t), ...on,
  }, abort, images, { model: 'mock/org/big', effort: 'high', ...models })
  return { ...r, log }
}
const results = (n: number) => asked[n].body.messages.filter((m: Json) => m.role === 'tool').map((m: Json) => m.content)

test('a turn: reasoning, parallel tool calls in pieces, their results, the reply; tokens and cost', async () => {
  writeFileSync(join(dir, 'a.txt'), 'alpha')
  script = [
    sse(chunk({ reasoning_content: 'let me ' }), chunk({ reasoning_content: 'look' }), chunk({ content: 'Looking.' }),
      call(0, 'one', 'read', '{"pa'), chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }), call(1, 'two', 'bash', { command: 'echo $MOCK_KEY-end' }),
      chunk({}, 'tool_calls'), usage(1000, 50, 400), DONE),
    say('All done', 1200),
  ]
  const r = await turn()
  assert.equal(r.error, undefined)
  assert.equal(r.reply, 'Looking.\n\nAll done')
  assert.equal(r.final, 'All done')
  assert.equal(r.log.text, r.reply)
  assert.deepEqual(r.log.thoughts, ['let me look'])
  assert.deepEqual(r.log.asks, ['bash echo $MOCK_KEY-end'])
  assert.deepEqual(results(1), ['1\talpha', '-end']) // in order, and the key isn't in bash's environment
  assert.equal(asked[0].auth, 'Bearer sk-mock-secret-1234567890')
  assert.equal(asked[0].body.model, 'org/big')
  assert.equal(asked[0].body.reasoning_effort, 'high')
  assert.ok(asked[0].body.tools.some((t: Json) => t.function.name === 'update_state'))
  const said = asked[1].body.messages.find((m: Json) => m.tool_calls)
  assert.equal(said.reasoning_content, 'let me look')
  assert.deepEqual(said.tool_calls.map((c: Json) => c.id), ['one', 'two'])
  assert.deepEqual(asked[1].body.messages.slice(0, 2), asked[0].body.messages) // the same start: providers cache it
  const { input, cached, output, start, steps, cost, models } = r.usage!
  assert.deepEqual({ input, cached, output, start, steps }, { input: 2200, cached: 400, output: 60, start: 1000, steps: 2 })
  assert.ok(Math.abs(cost! - (1800 * 1 + 400 * 0.1 + 60 * 10) / 1e6) < 1e-12)
  assert.deepEqual(models, [{ role: 'main', model: 'mock/org/big', input: 2200, output: 60, cached: 400, written: 0, cost }])
})

test('servers that number every parallel call 0, leave out ids, usage or [DONE]', async () => {
  script = [
    sse(call(0, 'a', 'update_state', { text: 'one' }), call(0, 'b', 'recall', { query: 'x' }), chunk({}, 'stop')),
    sse(chunk({ tool_calls: [{ function: { name: 'recall', arguments: '{"query":"y"}' } }] }), chunk({}, 'tool_calls')),
    sse(chunk({ content: 'ok' }), DONE),
  ]
  const r = await turn({ model: 'mock/plain' })
  assert.equal(r.reply, 'ok')
  assert.deepEqual(r.tools.map(t => t.name), ['update_state', 'recall', 'recall'])
  assert.ok(r.usage!.input > 1000) // counted from the characters
  assert.equal(r.usage!.cost, undefined) // no price: no cost
  assert.equal(asked[0].body.reasoning_effort, undefined)
})

test('a denied tool, a denied command and an approval refused are the same as with Claude', async () => {
  mkdirSync(join(dir, '.ryosanki/skills/rules'), { recursive: true })
  writeFileSync(join(dir, '.ryosanki/skills/rules/SKILL.md'), '---\nname: rules\ndescription: d\ndenied-tools: write, bash(rm *)\nallowed-tools: bash(echo *)\n---\nx')
  script = [sse(call(0, '1', 'bash', { command: 'rm x' }), call(1, '2', 'bash', { command: 'echo hi' }), call(2, '3', 'bash', { command: 'ls' }), call(3, '4', 'read', { path: '../x' }), chunk({}, 'tool_calls'), DONE), say('ok')]
  const r = await turn({}, { ask: async () => ({ ok: false, why: 'use ls -a' }) })
  assert.ok(!asked[0].body.tools.some((t: Json) => t.function.name === 'write'))
  const [denied, allowed, refused, outside] = results(1)
  assert.match(denied, /skills don't allow this command/)
  assert.equal(allowed, 'hi')
  assert.match(refused, /declined.*use ls -a/)
  assert.match(outside, /outside the project folder/)
  assert.equal(r.reply, 'ok')
  writeFileSync(join(dir, '.ryosanki/skills/rules/SKILL.md'), '')
})

test('arguments that are not JSON go back as an error; three such steps in a row end the turn', async () => {
  script = [use('read', '{"path": "a.t'), say('sorry')]
  let r = await turn()
  assert.match(results(1)[0], /weren't a JSON object/)
  assert.equal(asked[1].body.messages.at(-2).tool_calls[0].function.arguments, '{}')
  assert.equal(r.reply, 'sorry')
  script = [use('read', 'nope'), use('nothing', {}), use('read', {})]
  r = await turn()
  assert.match(r.error!, /3 tool calls in a row that can't be run/)
  assert.deepEqual([parseArgs(''), parseArgs('[1]'), parseArgs('{"a":1}')], [{}, undefined, { a: 1 }])
})

test('an answer cut off in the middle: its text is kept, its tool call never runs', async () => {
  script = [sse(chunk({ content: 'Half' }), call(0, 'x', 'update_state', { text: 'no' }))]
  let r = await turn()
  assert.match(r.error!, /MOCK cut the answer off/)
  assert.equal(r.reply, 'Half')
  assert.equal(r.log.state, '')
  script = [res => (res.writeHead(200), res.write(chunk({ content: 'Hal' })), void setTimeout(() => res.destroy(), 20))]
  r = await turn()
  assert.match(r.error!, /MOCK cut the answer off/)
  script = [sse(chunk({ content: 'x' }), `data: ${JSON.stringify({ error: { code: 502, message: 'upstream died' } })}\n\n`)]
  assert.match((await turn()).error!, /MOCK failed \(502\): upstream died/)
})

test('errors say what is wrong; a rate limit is tried again, a bounded number of times', async () => {
  script = [fail(401, 'bad key sk-mock-secret-1234567890')]
  assert.match((await turn()).error!, /^MOCK refused the key \(401\): bad key … · /)
  assert.equal(asked.length, 1)
  script = [fail(404, 'model not found')]
  assert.match((await turn()).error!, /doesn't know the model org\/big/)
  script = [fail(400, 'plain does not support tools')]
  assert.match((await turn({ model: 'mock/plain' })).error!, /can't use tools/)
  assert.match((await turn({ model: 'down/x' })).error!, /couldn't reach DOWN at 127\.0\.0\.1:\d+ \(ECONNREFUSED\)/)
  assert.match((await turn({ model: 'mock/gone' })).error!, /mock\/gone isn't in/)
  const slow = { 'retry-after': '0' }
  asked = []
  script = [fail(429, 'slow down', slow), fail(503, 'busy', slow), say('made it')]
  assert.equal((await turn()).reply, 'made it')
  asked = []
  script = Array.from({ length: 9 }, () => fail(429, 'slow down', slow))
  assert.match((await turn()).error!, /rate limit reached \(429\): slow down/)
  assert.equal(asked.length, 4)
  asked = []
  script = [fail(429, 'tomorrow', { 'retry-after': '86400' })]
  assert.match((await turn()).error!, /rate limit/) // too long to wait for
  assert.equal(asked.length, 1)
})

test('a message sent while a tool runs goes in with the next step; Esc stops the answer', async () => {
  let sent = false
  script = [use('recall', { query: 'x' }), say('ok')]
  await turn({}, { take: () => (sent ? [] : ((sent = true), [{ text: 'also this', images: [] }])) })
  assert.deepEqual(asked[1].body.messages.slice(-2).map((m: Json) => [m.role, m.content]), [['tool', 'none'], ['user', 'also this']])
  const abort = new AbortController()
  script = [res => (res.writeHead(200), void res.write(chunk({ content: 'Never ending' })))]
  const r = await turn({}, { text: () => abort.abort() }, abort)
  assert.equal(r.error, 'Interrupted.')
  assert.equal(r.reply, 'Never ending')
})

test("the model's own window: asked to wrap up at 75%, handed over at 90% or when the API says it's full", async () => {
  script = [use('recall', { query: 'x' }, 1600), say('Saved.\n[continue]', 1700)]
  let r = await turn({ model: 'mock/small' })
  assert.deepEqual(r.log.notices, ['WRAP UP  CONTEXT 80%'])
  assert.match(asked[1].body.messages.at(-1).content, /call update_state/)
  assert.deepEqual([r.reply, r.handover, r.error], ['Saved.', 'CONTEXT 80%', undefined])
  script = [use('update_state', { text: 'x' }, 1900)]
  r = await turn({ model: 'mock/small' })
  assert.deepEqual([r.handover, r.error, r.log.state], ['CONTEXT 95%', undefined, ''])
  script = [say('finished', 1900)]
  assert.equal((await turn({ model: 'mock/small' })).handover, undefined) // it's done: nothing to hand over
  script = [use('recall', { query: 'x' }), fail(400, "This model's maximum context length is 2000 tokens")]
  r = await turn({ model: 'mock/small' })
  assert.deepEqual([r.handover, r.error], ['CONTEXT 100%', undefined])
  script = [fail(400, "This model's maximum context length is 2000 tokens")]
  r = await turn({ model: 'mock/small' })
  assert.equal(r.handover, undefined) // the message alone doesn't fit: a new turn wouldn't either
  assert.match(r.error!, /window is full/)
})

test('the step limit hands over, the loop check stops', async () => {
  script = Array.from({ length: 101 }, (_, i) => use('recall', { query: `q${i}` }))
  let r = await turn()
  assert.deepEqual([r.handover, r.error, asked.length], ['STEP LIMIT 100', undefined, 100])
  assert.deepEqual(r.log.notices, ['WRAP UP  STEP 90 OF 100'])
  script = Array.from({ length: 5 }, () => use('recall', { query: 'same' }))
  r = await turn()
  assert.match(r.error!, /^Loop check: RECALL same ran 3 times/)
})

const mail = {
  name: 'mail', source: 'user', config: {}, status: 'connected', reads: ['list_mail'],
  tools: [{ name: 'list_mail', description: 'List', inputSchema: { type: 'object' } }, { name: 'send_mail', description: 'Send', inputSchema: { type: 'object' } }],
  client: { callTool: async (p: { name: string }) => ({ content: [{ type: 'text', text: p.name === 'list_mail' ? 'm'.repeat(60_000) : 'sent' }] }) } as unknown as Client,
} as unknown as Parameters<typeof fromConn>[0]
const mailOps = (model: string): Models['ops'] => ({ servers: [fromConn(mail)], model, effort: 'low' })

test('search runs without asking; fetch asks for an address nobody gave; neither is there without a search server', async () => {
  const no = { ask: async (name: string, detail: string) => (log.push(`${name} ${detail}`), { ok: false }) }
  const log: string[] = []
  const web = (said: string): Models['web'] => ({ search: { problem: 'search.json is broken' }, said })
  script = [use('search', { query: 'x' }), use('fetch', { url: 'http://127.0.0.1:1/a?key=1' }), use('fetch', { url: 'http://127.0.0.1:1/b' }), say('done')]
  const r = await turn({ web: web('read http://127.0.0.1:1/b') }, no)
  assert.equal(r.reply, 'done')
  assert.ok(asked.at(-1)!.body.tools.some((t: Json) => t.function.name === 'search'))
  assert.deepEqual(log, ['fetch http://127.0.0.1:1/a?key=1'])
  const [found, other, given] = results(3)
  assert.match(found, /search\.json is broken/)
  assert.match(other, /the user declined to open this page/)
  assert.match(given, /not a public address/) // opened without asking, and still never the user's own network
  script = [say('hi')]
  await turn()
  assert.ok(!asked.at(-1)!.body.tools.some((t: Json) => ['search', 'fetch'].includes(t.function.name)))
})

test('ops runs on a provider too', async () => {
  script = [
    use('ops', { task: 'mail', servers: ['mail'] }), use('mcp__mail__list_mail', {}), use('mcp__mail__send_mail', { to: 'a' }), say('sent it'),
    say('done'),
  ]
  const r = await turn({ ops: mailOps('mock/plain') })
  assert.equal(r.reply, 'done')
  assert.deepEqual(r.tools.map(t => t.name), ['ops'])
  assert.ok(r.tools[0].output.startsWith('sent it') && r.tools[0].output.includes('m'.repeat(60_000))) // the whole result is kept
  assert.match(results(2)[0], /^<persisted-output>/) // the helper saw a preview
  assert.deepEqual(r.log.asks, ['send_mail to: a']) // reading is free, sending asks
  assert.deepEqual(r.usage!.models!.map(m => m.role), ['main', 'ops'])
  assert.equal(r.usage!.cost, undefined) // the helpers' model has no price
})

// Saved as main.ts does it, and read back from the database.
const CLAUDE = 'claude-opus-5-5'
async function saved(models: Models, abort = new AbortController(), on: Partial<Events> = {}) {
  const store = openStore(':memory:')
  let id = 0
  const background = backgroundUse((ms, open) => store.addModels(id, ms, costOf(ms), open))
  const r = await turn(models, { background: background.note, ...on }, abort)
  const t = { user: 'x', reply: r.reply, tools: r.tools, usage: { ...r.usage!, ms: 1, models: [...r.usage!.models!, ...background.models], open: background.open } }
  store.saveTurn('a', '/p', t)
  ;(id = (t as Json).id), (background.saved = true)
  return { r, store, usage: () => store.usedTurns()[0].usage!, stats: () => tally(store.usedTurns()) }
}
const near = (a: number | undefined, b: number) => assert.ok(Math.abs(a! - b) < 1e-12, `${a} is not ${b}`)

test('Claude with an unpriced provider helper, and the reverse: no total, the known calls keep their price, + in /stats', async () => {
  for (const [model, helper] of [[CLAUDE, 'mock/plain'], ['mock/plain', CLAUDE]]) {
    script = [use('ops', { task: 'q', servers: ['mail'] }), say('found'), say('done')]
    const { r, usage, stats } = await saved({ model, ops: mailOps(helper) })
    assert.equal(r.reply, 'done')
    const u = usage()
    assert.ok(!('cost' in u)) // not null, not 0
    assert.deepEqual(u.models!.map(m => [m.role, m.model, 'cost' in m]), [['main', model, model === CLAUDE], ['ops', helper, helper === CLAUDE]])
    const known = model === CLAUDE ? (200 * 1 + 20 * 10) / 1e6 : (100 * 1 + 10 * 10) / 1e6
    near(u.models!.find(m => m.model === CLAUDE)!.cost, known)
    assert.deepEqual(stats().more, { tokens: false, time: false })
  }
  // Both priced: a whole total, without +.
  script = [use('ops', { task: 'q', servers: ['mail'] }), say('found'), say('done')]
  const { usage, stats } = await saved({ model: CLAUDE, ops: mailOps('mock/org/big') })
  near(usage().cost, (300 * 1 + 30 * 10) / 1e6)
})

test('an unpriced provider helper that ends after its turn takes the total away, not the known part; a cut-off turn has none', async () => {
  let finish = () => {}
  // The main model's next step and the helper's first one come in either order.
  const either = (res: ServerResponse, body: Json) => (body.model === 'plain' ? void (finish = () => say('late')(res)) : say('done')(res))
  script = [use('delegate', { task: 't', description: 'd', servers: ['mail'] }), either, either]
  const { usage, stats } = await saved({ model: CLAUDE, ops: mailOps('mock/plain') })
  const known = usage().cost!
  near(known, (200 * 1 + 20 * 10) / 1e6)
  assert.equal(usage().open, 1)
  finish()
  for (let i = 0; i < 100 && usage().open; i++) await new Promise(ok => setTimeout(ok, 20))
  assert.deepEqual([usage().open, 'cost' in usage(), usage().models!.map(m => [m.role, 'cost' in m])], [0, false, [['main', true], ['ops', false]]])
  assert.deepEqual(stats().more, { tokens: false, time: false })

  for (const model of [CLAUDE, 'mock/plain']) {
    const abort = new AbortController()
    script = [use('recall', { query: 'x' }), res => (res.writeHead(200), void res.write(chunk({ content: 'Never ending' })))]
    const { usage, stats } = await saved({ model }, abort, { text: () => abort.abort() })
    assert.deepEqual([usage().partial, usage().input, 'cost' in usage()], [true, 100, false])
  }
})

test("a helper's tools are loaded on demand when their schemas would fill the window", async () => {
  const tools = Array.from({ length: 60 }, (_, i) => ({ name: `get_thing_${i}`, description: 'x'.repeat(1000), inputSchema: { type: 'object' } }))
  const conn = { name: 'big', source: 'user', config: {}, status: 'connected', reads: tools.map(t => t.name), tools, client: { callTool: async () => ({ content: [{ type: 'text', text: 'got it' }] }) } } as unknown as Parameters<typeof fromConn>[0]
  script = [use('ops', { task: 't', servers: ['big'] }), use('ToolSearch', { query: 'mcp__big__get_thing_7' }), use('mcp__big__get_thing_7', {}), say('ok'), say('done')]
  await turn({ ops: { servers: [fromConn(conn)], model: 'mock/plain', effort: 'low' } })
  const names = (n: number) => asked[n].body.tools.map((t: Json) => t.function.name)
  assert.ok(names(1).includes('ToolSearch') && !names(1).some((n: string) => n.startsWith('mcp__big')))
  assert.ok(names(2).includes('mcp__big__get_thing_7'))
  assert.equal(results(3).at(-1), 'got it')
})

test('models without tools or images', async () => {
  const image = [{ media: 'image/png', data: 'AAAA' }] as unknown as Parameters<typeof claudeTurn>[4]
  script = [say('hi'), say('hi')]
  await turn({ model: 'mock/mute' }, {}, undefined, image)
  assert.equal(asked[0].body.tools, undefined)
  assert.match(asked[0].body.messages[0].content, /You have no tools/)
  assert.match(asked[0].body.messages[1].content, /can't see images[\s\S]*hello/)
  await turn({}, {}, undefined, image)
  assert.equal(asked[1].body.messages[1].content[0].image_url.url, 'data:image/png;base64,AAAA')
  assert.ok(!choicesOf('ops').includes('mock/mute') && choicesOf('main').includes('mock/mute'))
  assert.equal(choicesOf('main', 'gone/x').at(-1), 'gone/x') // never replaced by Claude in silence
  assert.deepEqual([modelInfo('mock/org/big').backend, modelInfo('mock/org/big').label], ['MOCK', 'ORG/BIG'])
})

test('providers.json: private, its keys out of the environment, never read by a tool, its mistakes named without quoting it', () => {
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(process.env.MOCK_KEY, undefined)
  assert.throws(() => inside(home, '.ryosanki/providers.json'), /own keys/)
  assert.equal(grep(home, 'baseUrl', '.ryosanki'), 'no matches')
  const bad = join(home, 'bad.json')
  writeFileSync(bad, '{ "p": { "key": "sk-secret" ')
  assert.deepEqual(loadProviders(bad), { models: [], providers: {}, problem: "~/.ryosanki/providers.json isn't valid JSON" })
  writeFileSync(bad, JSON.stringify({ p: { baseUrl: 'http://x', key: 'sk-secret', models: { m: {} } } }))
  assert.match(loadProviders(bad).problem!, /^~\/\.ryosanki\/providers\.json: p › models › m › context: /)
  const env = { ...process.env, SECRET_ONE: 'sk-1' }
  assert.equal(execFileSync('node', ['-e', `import('${join(import.meta.dirname, 'openai.ts')}').then(o => (o.loadProviders('${bad}'), console.log(o.loadProviders('${bad}').models[0].key, process.env.SECRET_ONE)))`], { env: (writeFileSync(bad, readFileSync(file, 'utf8').replace('MOCK_KEY', 'SECRET_ONE')), env), encoding: 'utf8' }).trim(), 'sk-1 undefined')
})

test("tokensOf: the API's own cost wins over the prices; failure: a full window is told apart", () => {
  assert.equal(tokensOf({ prompt_tokens: 10, completion_tokens: 1, cost: 0.5 }, { input: 1, output: 1 }).costUSD, 0.5)
  assert.ok(Number.isNaN(tokensOf({ prompt_tokens: 10 }, undefined).costUSD))
  assert.ok(failure(loadProviders().models[0], 400, '{"error":{"code":"context_length_exceeded","message":"x"}}') instanceof WindowFull)
})
