// Every other provider: an agent loop over the OpenAI-compatible Chat Completions API (OpenAI, OpenRouter, Ollama,
// llama.cpp, vLLM…) with plain fetch. It takes the Agent SDK's query() call and yields its messages, so claude.ts runs the
// same turn, tools, helpers, limits, steering and loop check on any model; only who answers differs (query() there
// picks this one for a model named provider/id). Providers live in ~/.ryosanki/providers.json (README).
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolResultSchema, ListToolsResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { HOME } from './home.ts'
import { reach, SSH, type Ssh } from './remote.ts'

export const PROVIDERS = join(HOME, 'providers.json')
const WHERE = '~/.ryosanki/providers.json'
// context: the model's window in tokens (required: the handover depends on it). effort: it takes reasoning_effort.
// price: USD per million tokens; without it (and without a cost in the API's answer) no cost is saved.
const MODEL = z.strictObject({
  context: z.number().int().positive(), effort: z.boolean().default(false), tools: z.boolean().default(true), images: z.boolean().default(false),
  price: z.strictObject({ input: z.number().min(0), output: z.number().min(0), cached: z.number().min(0).optional() }).optional(),
})
// baseUrl, or ssh: the server is on another computer (remote.ts). off: turned off in /providers.
const PROVIDER = z.strictObject({
  baseUrl: z.url({ protocol: /^https?$/ }).optional(), ssh: SSH.optional(), key: z.string().min(1).optional(), keyEnv: z.string().min(1).optional(), off: z.boolean().optional(), models: z.record(z.string().regex(/^\S+$/), MODEL),
}).refine(p => !p.baseUrl !== !p.ssh, 'needs a baseUrl or ssh (one of them)')
const FILE = z.record(z.string().regex(/^[\w.-]+$/), PROVIDER)
export type Provider = z.input<typeof PROVIDER>
export type ProviderModel = `${string}/${string}`
type Model = z.infer<typeof MODEL> & { name: ProviderModel; provider: string; id: string; baseUrl: string; ssh?: Ssh; key?: string; keyEnv?: string }

// Keys named by keyEnv, taken out of process.env the first time they're seen: bash commands, MCP servers and the Claude
// CLI inherit process.env and must not get them.
const envKeys = new Map<string, string>()
// Read on every call, like the login, so an edit counts from the next message. problem never quotes the file: it holds keys.
export function loadProviders(file = PROVIDERS): { models: Model[]; providers: Record<string, Provider>; problem?: string } {
  if (!existsSync(file)) return { models: [], providers: {} }
  try {
    if (statSync(file).mode & 0o077) chmodSync(file, 0o600) // made by hand: readable only by the user from now on
    const text = readFileSync(file, 'utf8')
    for (const [, name] of text.matchAll(/"keyEnv"\s*:\s*"([^"]+)"/g)) // before parsing: a file with a mistake in it leaks nothing either
      if (process.env[name]) envKeys.set(name, process.env[name]), delete process.env[name]
    let json: unknown
    try { json = JSON.parse(text) } catch { return { models: [], providers: {}, problem: `${WHERE} isn't valid JSON` } }
    const r = FILE.safeParse(json)
    if (!r.success) return { models: [], providers: {}, problem: `${WHERE}: ${r.error.issues[0].path.join(' › ') || 'file'}: ${r.error.issues[0].message}` }
    return {
      providers: json as Record<string, Provider>, // as written, so saving one doesn't fill in defaults
      models: Object.entries(r.data).flatMap(([provider, { models, off, ...p }]) =>
        Object.entries(off ? {} : models).map(([id, m]) => ({ ...m, name: `${provider}/${id}` as const, provider, id, baseUrl: p.baseUrl?.replace(/\/+$/, '') ?? '', ssh: p.ssh, keyEnv: p.keyEnv, key: p.key ?? envKeys.get(p.keyEnv ?? '') }))),
    }
  } catch (e) {
    return { models: [], providers: {}, problem: `couldn't read ${WHERE} (${(e as NodeJS.ErrnoException).code})` }
  }
}
// /providers adds, changes or (undefined) removes one; what the user wrote for the others stays as it is.
export function saveProvider(name: string, p: Provider | undefined, file = PROVIDERS) {
  const { problem } = loadProviders(file)
  if (problem) throw new Error(problem)
  const { [name]: _, ...rest } = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {}
  const next = p ? { ...rest, [name]: p } : rest
  const r = FILE.safeParse(next)
  if (!r.success) throw new Error(`${r.error.issues[0].path.join(' › ')}: ${r.error.issues[0].message}`)
  writeFileSync(`${file}.new`, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  renameSync(`${file}.new`, file)
}
// A provider's key, from the file or its environment variable.
export const keyOf = (p: Provider) => p.key ?? envKeys.get(p.keyEnv ?? '')
export const isProviderModel = (name?: string): name is ProviderModel => !!name?.includes('/')
function find(name: string) {
  const { models, providers, problem } = loadProviders()
  const m = models.find(m => m.name === name)
  if (!m && providers[name.split('/')[0]]?.off) throw new Error(`${name.split('/')[0].toUpperCase()} is turned off · turn it on in /providers, or pick another model with /model`)
  if (!m) throw new Error(`${problem ?? `${name} isn't in ${WHERE}`} · fix the file, or pick another model with /model`)
  return m
}

// The model's window is full: claude.ts hands the turn over instead of failing it.
export class WindowFull extends Error {}

// What went wrong in the provider's words, and after ' · ' how to fix it (claude.ts's errors read the same way).
export function failure(m: Model, status: number, body: string) {
  let said = body
  try {
    const j = JSON.parse(body)
    const e = j.error ?? j
    said = typeof e === 'string' ? e : [e.message ?? j.message ?? j.detail, e.metadata?.raw].filter(Boolean).map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(': ') || body
  } catch {}
  if (m.key) said = said.replaceAll(m.key, '…')
  said = stripVTControlCharacters(said).replace(/\s+/g, ' ').trim().slice(0, 300)
  const p = m.provider.toUpperCase()
  const why = `${status ? ` (${status})` : ''}${said ? `: ${said}` : ''}`
  if (/context_length_exceeded/.test(body) || /context (length|window|size)|maximum context|too many tokens|prompt is too long/i.test(said)) return new WindowFull(`${m.name}: the context window is full${why} · check its context in ${WHERE}`)
  if (status === 401 || status === 403) return new Error(`${p} ${m.key ? 'refused the key' : 'wants a key'}${why} · ${!m.key && m.keyEnv ? `${m.keyEnv} isn't set` : `check its key in ${WHERE}`}`)
  if (status === 402 || /insufficient_quota/.test(body)) return new Error(`${p}: out of credit${why}`)
  if (/tool|function call/i.test(said) && /support/i.test(said)) return new Error(`${m.name} can't use tools${why} · pick another model with /model, or set "tools": false to only talk to it`)
  if (/image|vision|multimodal/i.test(said) && /support|invalid|unknown/i.test(said)) return new Error(`${m.name} can't see images${why} · take "images" out of ${WHERE}`)
  if (status === 404 || /model/i.test(said) && /not (found|exist|a valid)|unknown|does not exist/i.test(said)) return new Error(`${p} doesn't know the model ${m.id}${why} · check its id and baseUrl in ${WHERE}`)
  if (status === 429) return new Error(`${p}: rate limit reached${why} · try again later`)
  return new Error(`${p} failed${why}`)
}

// Summaries and picks ask for no thinking (effort 'none'): a local model that thinks took 9 s instead of 1 for one line,
// and the next message waited for it. Models whose API refuses that are asked without it from then on.
const thinks = new Set<string>()
const RETRIES = 3 // after 1, 2 and 4 s, or as long as the API asks for, up to MAX_WAIT
const MAX_WAIT = 30_000
const AGAIN = [408, 429, 500, 502, 503, 504, 529]
const DROPPED = ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']
// Esc doesn't wait for a computer that's being switched on (the connection goes on for the next message).
export const until = <T>(p: Promise<T>, signal: AbortSignal) =>
  new Promise<T>((ok, no) => {
    const stop = () => no(signal.reason)
    signal.aborted ? stop() : signal.addEventListener('abort', stop, { once: true })
    p.then(ok, no).finally(() => signal.removeEventListener('abort', stop))
  })
// ponytail: Node's fetch gives up when a server sends nothing for 5 minutes; a slow local model on a long prompt could hit it.
async function send(m: Model, body: { reasoning_effort?: string }, signal: AbortSignal): Promise<Response> {
  for (let tries = 0; ; tries++) {
    let res: Response
    const base = m.ssh ? await until(reach(m.provider, m.ssh, { check: tries > 0 }), signal) : m.baseUrl
    try {
      // redirect: the conversation goes to the address in the file or nowhere.
      res = await fetch(`${base}/chat/completions`, { method: 'POST', redirect: 'error', signal, headers: { 'content-type': 'application/json', ...(m.key && { authorization: `Bearer ${m.key}` }) }, body: JSON.stringify(body) })
    } catch (e) {
      const code = ((e as Error).cause as { code?: string } | undefined)?.code
      if (signal.aborted) throw e
      if (tries < RETRIES && DROPPED.includes(code ?? '')) { await sleep(1000 * 2 ** tries, undefined, { signal }); continue }
      throw new Error(`couldn't reach ${m.provider.toUpperCase()} at ${m.ssh?.host ?? new URL(base).host} (${code ?? ((e as Error).cause as Error | undefined)?.message ?? (e as Error).name}) · is the server running, and its baseUrl right?`)
    }
    if (res.ok) return res
    const text = await res.text().catch(() => '')
    if (body.reasoning_effort === 'none' && [400, 422].includes(res.status) && /reasoning|effort/i.test(text)) {
      thinks.add(m.name)
      return send(m, { ...body, reasoning_effort: undefined }, signal)
    }
    const after = res.headers.get('retry-after')
    const wait = after ? (Number.isNaN(Number(after)) ? Math.max(0, Date.parse(after) - Date.now()) || 0 : Number(after) * 1000) : 1000 * 2 ** tries
    if (tries >= RETRIES || !AGAIN.includes(res.status) || wait > MAX_WAIT || /insufficient_quota/.test(text)) throw failure(m, res.status, text)
    await sleep(wait, undefined, { signal })
  }
}

// The chunks of a server-sent event stream. A connection that breaks just ends it: without a finish_reason or [DONE]
// (done) step() knows the answer was cut off.
async function* chunks(res: Response) {
  const text = new TextDecoder()
  let buf = ''
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += text.decode(chunk, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop()!
      for (const l of lines) {
        const data = l.startsWith('data:') ? l.slice(5).trim() : ''
        if (data) yield data === '[DONE]' ? { done: true } : JSON.parse(data)
      }
    }
    if (buf.startsWith('data:')) yield buf.includes('[DONE]') ? { done: true } : JSON.parse(buf.slice(5))
  } catch {}
}

type Tokens = { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; thinkingTokens: number; costUSD: number }
const none = (): Tokens => ({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, thinkingTokens: 0, costUSD: 0 })
const add = (a: Tokens, b: Tokens) => { for (const k in a) a[k as keyof Tokens] += b[k as keyof Tokens] }
// One call's usage in the SDK's terms (inputTokens: neither read from the cache nor written to it). costUSD: what the
// API says it charged (OpenRouter), else from the file's prices, else NaN: unknown, and so is every sum with it.
export function tokensOf(u: any, price: Model['price']): Tokens {
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0
  const written = u.prompt_tokens_details?.cache_write_tokens ?? 0
  const [input, output] = [Math.max(0, (u.prompt_tokens ?? 0) - cached - written), u.completion_tokens ?? 0]
  const costUSD = typeof u.cost === 'number' ? u.cost : price ? ((input + written) * price.input + cached * (price.cached ?? price.input) + output * price.output) / 1e6 : NaN
  return { inputTokens: input, outputTokens: output, cacheReadInputTokens: cached, cacheCreationInputTokens: written, thinkingTokens: u.completion_tokens_details?.reasoning_tokens ?? 0, costUSD }
}
const inApi = (t: Tokens) => ({ input_tokens: t.inputTokens, cache_read_input_tokens: t.cacheReadInputTokens, cache_creation_input_tokens: t.cacheCreationInputTokens, output_tokens: t.outputTokens })

type Call = { id: string; name: string; args: string; extra?: unknown }
type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
type ChatMessage = { role: string; content: string | null | Part[]; [k: string]: unknown }
const image = (media: string, data: string): Part => ({ type: 'image_url', image_url: { url: `data:${media};base64,${data}` } })
const BLIND = '[an image is here, but this model can\'t see images: say so if it matters]'

// The SDK's messages are its own types with dozens of fields nobody here reads.
const sdk = (m: object) => m as SDKMessage
const stream = (event: object) => sdk({ type: 'stream_event', event })

// One call: streams the SDK's events while it answers, returns the whole answer.
async function* step(m: Model, messages: ChatMessage[], tools: object[], effort: string | undefined, id: string, signal: AbortSignal) {
  const body = { model: m.id, messages, stream: true, stream_options: { include_usage: true }, ...(tools.length && { tools }), ...((effort === 'none' ? !thinks.has(m.name) : m.effort && effort) && { reasoning_effort: effort }) }
  const res = await send(m, body, signal)
  yield stream({ type: 'message_start', message: { id, usage: inApi(none()) } }) // the input's size comes with the last chunk
  let [text, finish] = ['', '']
  let usage: Tokens | undefined
  const thought: Record<string, unknown> = {} // reasoning, under the name the API uses for it: some want it back with the tool results
  const calls: Call[] = []
  const slots: Call[] = [] // the call each stream index is filling
  let open = ''
  let index = -1
  const block = (type: string, name?: string) => {
    const end = open ? [stream({ type: 'content_block_stop', index })] : []
    open = type
    return type ? [...end, stream({ type: 'content_block_start', index: ++index, content_block: { type, name } })] : end
  }
  const delta = (d: object) => stream({ type: 'content_block_delta', index, delta: d })
  for await (const c of chunks(res)) {
    if (c.error) throw failure(m, Number(c.error.code) || 0, JSON.stringify(c))
    if (c.done) finish ||= 'stop'
    if (c.usage) usage = tokensOf(c.usage, m.price)
    const choice = c.choices?.[0]
    if (!choice) continue
    const d = choice.delta ?? {}
    const field = ['reasoning_content', 'reasoning'].find(k => typeof d[k] === 'string' && d[k])
    if (Array.isArray(d.reasoning_details)) thought.reasoning_details = [...((thought.reasoning_details as unknown[]) ?? []), ...d.reasoning_details]
    if (field) {
      thought[field] = ((thought[field] as string) ?? '') + d[field]
      if (open !== 'thinking') yield* block('thinking')
      yield delta({ type: 'thinking_delta', thinking: d[field] })
    }
    if (d.content) {
      text += d.content
      if (open !== 'text') yield* block('text')
      yield delta({ type: 'text_delta', text: d.content })
    }
    for (const t of d.tool_calls ?? []) {
      // A new id is a new call: some servers send every call with index 0, or with none.
      let call = t.id ? calls.find(x => x.id === t.id) : (slots[t.index ?? 0] ?? undefined)
      if (!call) {
        calls.push((call = { id: t.id || `${id}_${calls.length}`, name: t.function?.name ?? '', args: '', extra: t.extra_content }))
        slots[t.index ?? 0] = call
        yield* block('tool_use', call.name)
      } else if (!call.name) call.name = t.function?.name ?? ''
      const args = t.function?.arguments
      if (!args) continue
      call.args += typeof args === 'string' ? args : JSON.stringify(args)
      yield delta({ type: 'input_json_delta', partial_json: typeof args === 'string' ? args : '' })
    }
    finish = choice.finish_reason || finish
  }
  signal.throwIfAborted()
  yield* block('')
  // Counted from the characters when the API doesn't say, so the window's limit still works.
  usage ??= tokensOf({ prompt_tokens: Math.ceil(JSON.stringify([messages, tools]).replace(/data:image[^"]+/g, '').length / 4), completion_tokens: Math.ceil((text + calls.map(c => c.args)).length / 4) }, m.price)
  yield stream({ type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: inApi(usage) })
  const p = m.provider.toUpperCase()
  if (!finish) throw new Error(`${p} cut the answer off before its end · send a message to go on`)
  if (finish === 'content_filter') throw new Error(`${p} stopped the answer: its content filter`)
  if (finish === 'length' && !calls.length) throw new Error(`${p} stopped the answer: the model's output limit · send a message to go on`)
  return { text, thought, calls, usage }
}

// A tool's arguments: an object, or undefined when the model wrote something else.
export function parseArgs(args: string): Record<string, unknown> | undefined {
  try {
    const a = JSON.parse(args.trim() || '{}')
    return a && typeof a === 'object' && !Array.isArray(a) ? a : undefined
  } catch {}
}

// Results too long for the window: a helper gets a preview and pages through the rest with read_saved (the SDK does the same).
// Characters of one tool result: on a provider at most a quarter of the window.
export const resultMax = (model: string) => isProviderModel(model) ? Math.min(50_000, find(model).context) : 50_000
let results = ''
export const resultsDir = () => results
function save(text: string) {
  if (!results) (results = mkdtempSync(join(tmpdir(), 'ryosanki-results-'))), process.on('exit', () => rmSync(results, { recursive: true, force: true }))
  const file = join(results, `${process.hrtime.bigint()}.txt`)
  writeFileSync(file, text, { mode: 0o600 })
  return `<persisted-output>\nOutput too large (${Math.round(text.length / 1000)}KB). Full output saved to: ${file}\n\nPreview (first 2KB):\n${text.slice(0, 2000)}\n…\n</persisted-output>`
}

type Tool = { full: string; spec: { name: string; description?: string; parameters: object }; call: (args: Record<string, unknown>) => Promise<CallToolResult> }
const OWN = ['ryosanki', 'files'] // Ryosanki's own tools go by their bare names; a connected server's keep mcp__server__tool
const MAX_BAD = 3 // steps in a row whose every tool call can't be run

async function* run(m: Model, prompt: string | AsyncIterable<SDKUserMessage>, o: Options): AsyncGenerator<SDKMessage, void> {
  const signal = (o.abortController ?? new AbortController()).signal
  const aborted = new Promise<never>((_, no) => signal.aborted ? no(signal.reason) : signal.addEventListener('abort', () => no(signal.reason), { once: true }))
  aborted.catch(() => {})
  // What's sent while it works waits here and goes in at the next step.
  const queue: SDKUserMessage[] = []
  let ended = false
  let wake = () => {}
  const read = async () => {
    if (typeof prompt === 'string') queue.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null })
    else for await (const x of prompt) queue.push(x), wake()
    ended = true
    wake()
  }
  void read()

  const clients: Client[] = []
  const tools = new Map<string, Tool>()
  const later = new Set<string>() // tools to be loaded with ToolSearch
  try {
    for (const [server, c] of Object.entries(m.tools ? (o.mcpServers ?? {}) : {})) {
      const [near, far] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'ryosanki', version: '1' })
      clients.push(client)
      await (c as unknown as { instance: McpServer }).instance.connect(far)
      await client.connect(near)
      for (const t of (await client.request({ method: 'tools/list' }, ListToolsResultSchema)).tools) {
        const { $schema: _, ...parameters } = t.inputSchema as Record<string, unknown>
        const full = `mcp__${server}__${t.name}`
        const own = OWN.includes(server)
        const base = (own ? t.name : full).replace(/[^\w-]/g, '_').slice(0, 64)
        let name = base
        for (let n = 2; tools.has(name); n++) name = `${base.slice(0, 60)}_${n}`
        // No time limit of its own: approvals and questions wait for the user, and each tool has its own.
        tools.set(name, { full, spec: { name, description: t.description, parameters }, call: args => client.request({ method: 'tools/call', params: { name: t.name, arguments: args } }, CallToolResultSchema, { timeout: 2 ** 31 - 1 }) })
        if (!own) later.add(name)
      }
    }
    // A helper's servers can have more schemas than a small window holds: past a tenth of it they're loaded when asked for.
    if (Array.isArray(o.tools) && o.tools.includes('ToolSearch') && JSON.stringify([...later].map(n => tools.get(n)!.spec)).length / 4 > m.context / 10) {
      tools.set('ToolSearch', {
        full: 'ToolSearch',
        spec: { name: 'ToolSearch', description: `Load tools before you call them: words to look for, or exact names separated by commas. Not loaded yet: ${[...later].join(', ')}`, parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
        call: async a => {
          const words = String(a.query ?? '').replace(/^select:/, '').toLowerCase().split(/[\s,]+/).filter(Boolean)
          const score = (n: string) => words.reduce((s, w) => s + (n.toLowerCase() === w ? 100 : n.toLowerCase().includes(w) ? 3 : tools.get(n)!.spec.description?.toLowerCase().includes(w) ? 1 : 0), 0)
          const found = [...later].filter(n => score(n)).sort((x, y) => score(y) - score(x)).slice(0, 5)
          found.forEach(n => later.delete(n))
          return { content: [{ type: 'text', text: found.length ? `Loaded, call them now: ${found.join(', ')}` : 'No tool matches (or it is loaded already).' }] }
        },
      })
    } else later.clear()

    const system = [o.systemPrompt, !m.tools && "You have no tools in this conversation, whatever is said above: you can't read or change files or run anything. Answer from what you're given, and say what you can't do."].filter(Boolean).join('\n\n')
    const messages: ChatMessage[] = system ? [{ role: 'system', content: system }] : []
    const toChat = ({ message: { content } }: SDKUserMessage): ChatMessage => {
      if (typeof content === 'string') return { role: 'user', content }
      const parts = content.flatMap((b): Part[] => b.type === 'text' ? [{ type: 'text', text: b.text }] : b.type === 'image' && b.source.type === 'base64' ? [m.images ? image(b.source.media_type, b.source.data) : { type: 'text', text: BLIND }] : [])
      return { role: 'user', content: parts.every(p => p.type === 'text') ? parts.map(p => p.text).join('\n') : parts }
    }
    const life = none() // the query's, over every message: modelUsage in the SDK's results is cumulative
    const limit = resultMax(m.name)
    let n = 0
    while (true) {
      while (!queue.length && !ended) await Promise.race([aborted, new Promise<void>(ok => (wake = ok))])
      if (!queue.length) return
      const used = none()
      const result = (subtype: string, text = '') => sdk({ type: 'result', subtype, result: text, errors: [], usage: inApi(used), modelUsage: { [m.name]: { ...life } }, total_cost_usd: life.costUSD })
      let bad = 0
      for (let turn = 1; ; turn++) {
        messages.push(...queue.splice(0).map(toChat))
        const id = `step_${++n}_${Date.now()}`
        const r = yield* step(m, messages, [...tools].filter(([name]) => !later.has(name)).map(([, t]) => ({ type: 'function', function: t.spec })), o.effort as string | undefined, id, signal)
        add(used, r.usage)
        add(life, r.usage)
        const calls = r.calls.map(c => ({ ...c, input: parseArgs(c.args) }))
        yield sdk({
          type: 'assistant', parent_tool_use_id: null,
          message: { id, role: 'assistant', usage: inApi(r.usage), content: [
            ...(r.thought.reasoning_content || r.thought.reasoning ? [{ type: 'thinking', thinking: r.thought.reasoning_content ?? r.thought.reasoning }] : []),
            ...(r.text ? [{ type: 'text', text: r.text }] : []),
            ...calls.map(c => ({ type: 'tool_use', id: c.id, name: tools.get(c.name)?.full ?? c.name, input: c.input ?? {} })),
          ] },
        })
        if (!calls.length) {
          messages.push({ role: 'assistant', content: r.text })
          yield result('success', r.text)
          break
        }
        // Arguments that aren't JSON go back as {}: some servers parse the history and fail on them.
        messages.push({ role: 'assistant', content: r.text || null, ...r.thought, tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name || 'unknown', arguments: c.input ? c.args.trim() || '{}' : '{}' }, ...(c.extra !== undefined && { extra_content: c.extra }) })) })
        const seen: Part[] = []
        let unusable = 0
        for (const c of calls) { // one after the other, in order: a later call may build on an earlier one
          const tool = tools.get(c.name)
          let text: string
          let failed = true
          if (!tool) (text = `Error: there is no tool "${c.name}". Tools: ${[...tools.keys()].join(', ')}`), unusable++
          else if (!c.input) (text = "Error: the arguments weren't a JSON object, so the tool didn't run. Send the call again with valid JSON (escape quotes and newlines in strings; if it was cut off, do it in smaller parts)."), unusable++
          else {
            const may = await Promise.race([aborted, o.canUseTool?.(tool.full, c.input, { signal } as never)])
            if (may?.behavior === 'deny') text = may.message
            else {
              const out = await Promise.race([aborted, tool.call(c.input).catch((e): CallToolResult => ({ isError: true, content: [{ type: 'text', text: `Error: ${(e as Error).message}` }] }))])
              failed = !!out.isError
              text = out.content.map(b => {
                if (b.type === 'text') return b.text
                if (b.type !== 'image') return b.type === 'resource' && 'text' in b.resource ? b.resource.text : `[${b.type}]`
                if (m.images) seen.push({ type: 'text', text: `The image from ${c.name}:` }, image(b.mimeType, b.data))
                return m.images ? '[the image is in the next message]' : BLIND
              }).join('\n') || (out.structuredContent ? JSON.stringify(out.structuredContent) : '')
              if (failed && /input validation error|invalid arguments/i.test(text)) unusable++
              if (text.length > limit) text = tools.has('read_saved') && c.name !== 'read_saved' ? save(text) : `${text.slice(0, limit)}\n[cut: ${text.length - limit} more characters; ask for less at a time]`
            }
          }
          messages.push({ role: 'tool', tool_call_id: c.id, content: text })
          yield sdk({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, content: text, is_error: failed }] } })
          signal.throwIfAborted()
        }
        if (seen.length) messages.push({ role: 'user', content: seen })
        bad = unusable === calls.length ? bad + 1 : 0
        if (bad >= MAX_BAD) throw new Error(`${m.name} sent ${bad} tool calls in a row that can't be run · try another model with /model`)
        await new Promise(setImmediate) // what the user sent meanwhile is in the queue by then
        if (turn >= (o.maxTurns ?? Infinity)) {
          yield result('error_max_turns')
          break
        }
      }
    }
  } finally {
    for (const c of clients) void c.close()
  }
}

// The SDK's query() for a provider's model.
export function chatQuery({ prompt, options = {} }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  const m = find(options.model ?? '')
  return Object.assign(run(m, prompt, options), { getContextUsage: async () => ({ rawMaxTokens: m.context }) }) as unknown as Query
}
