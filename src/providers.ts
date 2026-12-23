// /providers (P-A, 2026-12-23, docs/local-drafts.ts): the AI servers besides Claude, in /mcp's shape. It finds what runs on
// this computer, adds one over ssh or by its address, reads each model's context from the server where it says it, and
// saves a model only after it answered. ~/.ryosanki/providers.json stays the one place they live in.
import { homedir } from 'node:os'
import { styleText } from 'node:util'
import { keyOf, loadProviders, PROVIDERS, saveProvider, until, type Provider } from './openai.ts'
import { address, type Found, findLocal, hangUp, HOST, isUp, look, MAC, PORTS, reach, SSH, sshError, sshRun, test, type Server, type Ssh } from './remote.ts'
import { ADD, alert, clip, kn, mcpMark, orange, orangeDim, red, telemetry, type Field, type McpRow, type startUI } from './ui.ts'

const FILE = PROVIDERS.replace(homedir(), '~')
const MANY = 40 // more models than this (OpenRouter has hundreds): ask for part of the name first
const SMALL = 16_000 // a window below this fills up within a message or two
const isLocal = (base: string) => /^https?:\/\/(localhost|127\.|\[::1\])/.test(base)
const where = (p: Provider) => (p.ssh ? `ssh ${p.ssh.host}` : new URL(p.baseUrl!).host)
const bare = (url?: string) => url?.replace(/\/+$/, '')
const size = (n?: number) => (n ? `${Math.round(n / 1000)}K` : '?')
const count = (s: Server) => `${s.kind === 'server' ? 'an AI server' : s.kind}, ${s.models.length} model${s.models.length === 1 ? '' : 's'}`

// The name it gets: the program for this computer, else the computer's or the service's. A name in use for another
// address gets a number; the same address is that provider again.
export function nameFor(p: Pick<Provider, 'baseUrl' | 'ssh'>, kind: string, have: Record<string, Provider>) {
  const host = p.ssh ? p.ssh.host.split('@').at(-1)! : new URL(p.baseUrl!).hostname
  const word = !p.ssh && isLocal(p.baseUrl!) ? (kind === 'server' ? 'local' : kind) : /^[\d.:]+$/.test(host) || !host.includes('.') ? host : host.split('.').at(-2)!
  const name = word.toLowerCase().replace(/[^\w.-]+/g, '-')
  const same = (x: Provider) => (p.ssh ? x.ssh?.host === p.ssh.host && x.ssh.port === p.ssh.port : bare(x.baseUrl) === bare(p.baseUrl))
  const mine = Object.keys(have).find(n => same(have[n]))
  if (mine) return mine
  let n = 1
  while (have[n === 1 ? name : `${name}-${n}`]) n++
  return n === 1 ? name : `${name}-${n}`
}

// A model as it's saved: what it said about itself, and no price for one's own computer.
const entry = (m: Partial<Found>, context: number, own: boolean) => ({ context, ...(m.tools === false && { tools: false }), ...(m.images && { images: true }), ...(own && { price: { input: 0, output: 0 } }) })

// add_provider (2026-12-24, the user: "I thought … ryosanki will set it up for me"): the main model adds a server on this
// computer or over ssh. ask: the 提訴 box with every value, in bypass too, because the start command is kept and run in
// later sessions. Only then it connects, and only models that answer are saved. No keys: those the user types themselves.
export type Adding = { port: number; ssh?: string; start?: string; wake?: string; models?: string[] }
export async function addProvider(a: Adding, ask: (detail: string) => Promise<{ ok: boolean; why?: string }>, signal: AbortSignal) {
  const { problem, providers: have } = loadProviders()
  if (problem) throw new Error(problem)
  if (!a.ssh && (a.start || a.wake)) throw new Error('start and wake are for a computer reached over ssh')
  const parsed = a.ssh ? SSH.safeParse({ host: a.ssh, port: a.port, ...(a.start && { start: a.start }), ...(a.wake && { wake: a.wake }) }) : undefined
  if (parsed && !parsed.success) throw new Error(`${parsed.error.issues[0].path.join(' ')}: ${parsed.error.issues[0].message}`)
  const to: Omit<Provider, 'models'> = parsed ? { ssh: parsed.data } : { baseUrl: `http://localhost:${a.port}/v1` }
  const d = await ask([
    a.ssh ? `ssh ${a.ssh}, port ${a.port} there` : `this computer, port ${a.port}`,
    ...(a.start ? [`START:  ${a.start}`, '        run there by itself, now and in later sessions, when the AI doesn’t answer'] : []),
    ...(a.wake ? [`WAKE:   ${a.wake}  switches it on when a message needs it`] : []),
    `MODELS: ${a.models?.join(', ') ?? 'all it has'}`, `tested first, then saved in ${FILE}`,
  ].join('\n'))
  if (!d.ok) throw new Error(d.why ? `the user declined and said: "${d.why}". Do what they said instead.` : 'the user declined. Nothing was saved; ask what they want instead.')
  try {
    const base = to.ssh ? await until(reach('+tool', to.ssh, { again: true }), signal) : to.baseUrl!
    const server = await until(look(base), signal).catch(e => {
      if (signal.aborted) throw e
      throw new Error([401, 403].includes(e?.status) ? 'it wants a key: the user adds it in /providers, where they type the key themselves' : `nothing answers on port ${a.port}`)
    })
    const lost = a.models?.filter(id => !server.models.some(m => m.id === id)) ?? []
    if (lost.length) throw new Error(`it has no ${lost.join(', ')}. It has: ${server.models.map(m => m.id).slice(0, MANY).join(', ')}`)
    const name = nameFor(to, server.kind, have)
    const old = have[name]?.models ?? {}
    const [models, failed]: [Provider['models'], string[]] = [{}, []]
    for (const m of server.models.filter(m => (a.models ? a.models.includes(m.id) : m.chat) && !(m.id in old))) {
      try {
        const context = await until(test(base, m, server.kind), signal)
        if (context) models[m.id] = entry(m, context, true)
        else failed.push(`${m.id} answered, but the server doesn't say its context: the user adds it in /providers, which asks`)
      } catch (e) {
        if (signal.aborted) throw e
        failed.push((e as Error).message)
      }
    }
    const all = { ...old, ...models }
    if (!Object.keys(all).length) throw new Error(`nothing saved: ${failed.join('; ') || 'it has no chat models'}`)
    saveProvider(name, { ...have[name], ...to, off: undefined, models: all })
    return [`saved ${name}. In /model now:`, ...Object.keys(all).map(id => `- ${name}/${id}, context ${all[id].context}${all[id].context < SMALL ? ' (too small for real work: raise it in the server)' : ''}`), ...failed.map(f => `not saved: ${f}`)].join('\n')
  } finally {
    hangUp('+tool')
  }
}

export async function listProviders(ui: ReturnType<typeof startUI>) {
  const problem = loadProviders().problem
  if (problem) return ui.write(`${alert(' 警告 ')} ${red(problem)}\n\n`)
  const notes = new Map<string, string>() // a row's last problem
  let found: Awaited<ReturnType<typeof findLocal>> = []
  let stop = new AbortController()
  const wait = <T>(p: Promise<T>) => until(p, stop.signal)
  const title = (what: string) => `${orange('供給')} ${styleText('bold', what)}`
  const decided = (pairs: [string, string | number][], note: string) => ui.write(`${orangeDim('決定')} ${telemetry(pairs)}  ${styleText('dim', note)}\n\n`)

  // 協議: the main model takes over, with the local-ai skill.
  const talk = () => ui.prefill('Set up an AI provider for me on: ')

  async function rows(): Promise<McpRow[]> {
    const have = loadProviders().providers
    const names = Object.keys(have)
    const [near, up] = await Promise.all([
      findLocal(names.flatMap(n => have[n].baseUrl?.replace(/\/+$/, '') ?? [])),
      Promise.all(names.map(async n => (have[n].baseUrl && isLocal(have[n].baseUrl!) && !have[n].off ? look(have[n].baseUrl!.replace(/\/+$/, ''), keyOf(have[n]), 700).then(() => true, () => false) : undefined))),
    ])
    found = near
    const nameW = Math.max(0, ...names.map(n => n.length), ...found.map(f => f.kind.length))
    const whereW = Math.max(0, ...names.map(n => where(have[n]).length), ...found.map(f => new URL(f.base).host.length))
    const models = (n: number) => `${n} MODEL${n === 1 ? '' : 'S'}`
    return [
      { section: '', name: 'ADD PROVIDER', key: ADD, on: true, cols: notes.get(ADD) ?? 'a program on this computer, another computer over ssh, or a web address', tools: [] },
      ...found.map(f => ({ section: f.tunnel ? 'FOUND THROUGH AN SSH TUNNEL  it runs on another computer · Enter: use it while the tunnel is open' : 'FOUND ON THIS COMPUTER  Enter: use it', name: f.kind.padEnd(nameW), key: `+${f.base}`, on: true, cols: `${new URL(f.base).host.padEnd(whereW)}  ${notes.get(`+${f.base}`) ?? models(f.models.length)}`, tools: [] })),
      ...names.map((n, i): McpRow => {
        const p = have[n]
        const [state, says]: [McpRow['state'], string] =
          p.off ? ['off', 'OFF']
          : notes.has(n) ? ['failed', notes.get(n)!]
          : p.ssh ? ['connected', isUp(n) ? 'CONNECTED' : 'READY']
          : up[i] !== undefined ? (up[i] ? ['connected', 'CONNECTED'] : ['failed', 'NOT RUNNING'])
          : p.keyEnv && !keyOf(p) ? ['needs-auth', `${p.keyEnv} ISN'T SET`]
          : ['connected', keyOf(p) ? 'KEY SET' : 'NO KEY']
        return { section: `YOURS  ${FILE}`, name: n.padEnd(nameW), key: n, on: !p.off, state, cols: `${where(p).padEnd(whereW)}  ${says.padEnd(11)}  ${models(Object.keys(p.models).length)}`, tools: [] }
      }),
    ]
  }

  // The server's models as switches; the new ones each give one answer before they're saved.
  async function choose(to: Omit<Provider, 'models'>, base: string, server: Server, key?: string, mine?: string) {
    const have = loadProviders().providers
    const name = mine ?? nameFor(to, server.kind, have) // mine: Enter on one of yours (two can have the same address)
    const old = have[name]?.models ?? {}
    let list = [...server.models, ...Object.keys(old).filter(id => !server.models.some(m => m.id === id)).map(id => ({ id, chat: true, context: old[id].context, tools: old[id].tools }))]
    if (list.length > MANY) {
      const [a] = await ui.choose([{ from: 'RYOSANKI', header: 'MODEL', question: `${name} has ${list.length} models. Type a part of the names you want.`, options: [] }])
      if (a?.talk) return talk()
      const part = a?.text?.toLowerCase()
      if (!part) return
      list = list.filter(m => m.id in old || m.id.toLowerCase().includes(part))
      if (!list.length) throw new Error(`no model has "${clip(part, 30)}" in its name`)
    }
    const first = list.find(m => m.chat)?.id
    const r = await ui.pickToggles(title(`${name.toUpperCase()} ${list.length} MODELS`), list.map(m => m.chat
      ? { label: m.id, detail: telemetry([['CONTEXT', size(old[m.id]?.context ?? m.context)], ...(m.tools === undefined ? [] : [['TOOLS', m.tools ? 'YES' : 'NO'] as [string, string]])]) }
      : { label: m.id, value: '—', detail: 'not a chat model' }), list.map(m => (Object.keys(old).length ? m.id in old : m.id === first)))
    if (!r?.entered) return
    const on = list.filter((m, i) => m.chat && r.on[i])
    if (!on.length) throw new Error('no model chosen: nothing changed')
    const models: Provider['models'] = {}
    const failed: string[] = []
    for (const [i, m] of on.entries()) {
      if (old[m.id]) { models[m.id] = old[m.id]; continue }
      ui.working(`testing ${m.id}${on.length > 1 ? ` (${i + 1} of ${on.length})` : ''}: loading it can take a minute…`)
      let context: number | undefined
      try { context = await wait(test(base, m, server.kind, key)) } catch (e) {
        if (stop.signal.aborted) throw e
        failed.push((e as Error).message)
        continue
      }
      if (!context) {
        const [a] = await ui.choose([{ from: 'RYOSANKI', header: 'CONTEXT', question: `${m.id} answered, but the server doesn't say its context window. How many tokens does it run with?`, options: [32_768, 131_072, 200_000].map(n => ({ label: String(n), description: kn(n) })) }])
        if (a?.talk) return talk()
        const said = /^([\d.]+)\s*(k?)$/i.exec((a?.text ?? a?.picked[0] ?? '').replace(/[,_]/g, '').trim())
        context = said ? Math.round(+said[1] * (said[2] ? 1000 : 1)) : undefined
        if (!context) { failed.push(`${m.id}: no context given`); continue }
      }
      models[m.id] = entry(m, context, !!to.ssh || isLocal(base))
    }
    const n = Object.keys(models).length
    if (n) {
      saveProvider(name, { ...have[name], ...to, off: undefined, models })
      const tight = Object.keys(models).filter(id => models[id].context < SMALL)
      decided([['PROVIDER', name.toUpperCase()], ['MODELS', n]], `saved · choose them in /model${tight.length ? ` · ${tight.join(', ')} runs with only ${kn(models[tight[0]].context)} of context: raise it in the server${server.kind === 'ollama' ? ' (OLLAMA_CONTEXT_LENGTH)' : ''}, then in ${FILE}` : ''}`)
    }
    if (failed.length) throw new Error(failed.join(' · '))
  }

  async function overSsh() {
    const WANTS = 'it wants a key'
    // The first ssh also looks for the usual servers there, and for the address Wake-on-LAN needs.
    const peek = `for p in ${PORTS.map(p => p[1]).join(' ')}; do curl -s -m 2 -o /dev/null http://127.0.0.1:$p/v1/models && echo port $p; done; cat /sys/class/net/"$(ip route show default 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | head -n 1)"/address 2>/dev/null; true`
    let server: Server | undefined
    let ssh: Ssh | undefined
    const fields: Field[] = [
      { label: 'SSH', text: '', hint: 'a name from ~/.ssh/config, or user@host' },
      { label: 'PORT', text: '', hint: 'the AI server’s port there' },
      { label: 'START', text: '', hint: 'optional: run there when the AI doesn’t answer' },
      { label: 'WAKE', text: '', hint: 'optional: its network card’s address, to switch the computer on' },
    ]
    const values = await ui.askForm(title('ADD OVER SSH'), fields, async (i, f, signal, busy) => {
      const val = (label: string) => f.find(x => x.label === label)?.text.trim() ?? ''
      const [host, port, start, wake, key] = ['SSH', 'PORT', 'START', 'WAKE', 'KEY'].map(val)
      const step = f[i].label
      const connect = async (command?: string) => {
        ssh = { host, port: +port, ...(command && { start: command }) }
        try { server = await until(reach('+new', ssh, { again: true, check: true }).then(b => look(b, key || undefined)), signal) } catch (e) {
          server = undefined
          const status = (e as { status?: number }).status
          if (status === 401 || status === 403) throw new Error(key ? 'it refused that key' : WANTS)
          if (signal.aborted || command || !isUp('+new')) throw e // else: the tunnel is open, only the AI isn't running
        }
      }
      if (step === 'SSH') {
        if (!HOST.test(host)) throw new Error('type a name from ~/.ssh/config, or user@host')
        busy(`signing in to ${host}…`)
        const r = await until(sshRun(host, peek), signal)
        if (r.code === 255) throw sshError(host, r.said)
        f[1].text ||= /^port (\d+)$/m.exec(r.out)?.[1] ?? ''
        const mac = r.out.split('\n').find(l => MAC.test(l) && !/^00:00:00/.test(l))
        if (mac) f.at(-1)!.hint = `optional: ${mac} switches it on, if Wake-on-LAN is set up there`
        return 'signs in with your key'
      }
      if (step === 'PORT') {
        if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) throw new Error('type the port the AI server listens on, e.g. 8080 (llama.cpp) or 11434 (Ollama)')
        busy('opening the tunnel…')
        const at = f.findIndex(x => x.label === 'KEY')
        if (at > 0) f.splice(at, 1) // asked for again if this one wants it
        try { await connect() } catch (e) {
          if ((e as Error).message !== WANTS) throw e
          f.splice(i + 1, 0, { label: 'KEY', text: '', hint: `its key, saved in ${FILE}, readable only by you`, secret: true })
          return 'answers, and wants a key'
        }
        return server ? count(server) : 'nothing answers there yet: type the command that starts it'
      }
      if (step === 'KEY') return await connect(), 'key set'
      if (step === 'START') {
        if (server) return start ? 'saved, not tried: the AI is running already' : 'none: it has to be running'
        if (!start) throw new Error(`nothing answers on port ${port}: type the command that starts the AI server, or start it there and press Enter on PORT again (↑)`)
        busy('starting it, waiting for the first answer…')
        await connect(start)
        return `started: ${count(server!)}`
      }
      if (wake && !MAC.test(wake)) throw new Error('an address looks like 00:11:22:aa:bb:cc')
      return wake ? 'used when the computer is off' : 'none'
    })
    if (!values || !ssh || !server) return
    const [start, wake, key] = ['START', 'WAKE', 'KEY'].map(l => fields.find(x => x.label === l)?.text.trim())
    const base = await wait(reach('+new', ssh)) // the checks' tunnel
    await choose({ ssh: { host: ssh.host, port: ssh.port, ...(start && { start }), ...(wake && { wake }) }, ...(key && { key }) }, base, server, key)
  }

  async function byAddress(near: boolean) {
    let server: Server | undefined
    const values = await ui.askForm(title(near ? 'ADD FROM THIS COMPUTER' : 'ADD A WEB ADDRESS'), [
      { label: 'ADDRESS', text: '', hint: near ? 'its port, e.g. 8080' : 'e.g. https://openrouter.ai/api/v1' },
      { label: 'KEY', text: '', hint: near ? 'optional: most local servers need none' : `its API key, saved in ${FILE}, readable only by you`, secret: true },
    ], async (i, f, signal, busy) => {
      const base = address(f[0].text)
      const key = f[1].text.trim()
      if (!base) throw new Error('type an address, like https://openrouter.ai/api/v1 or localhost:8080')
      busy(`asking ${new URL(base).host}…`)
      try { server = await until(look(base, i ? key || undefined : undefined, 10_000), signal) } catch (e) {
        const status = (e as { status?: number }).status
        if (status === 401 || status === 403) { if (i === 0) return 'answers, and wants a key'; throw new Error(key ? 'it refused that key' : 'it wants a key') }
        throw new Error(`${new URL(base).host} ${status ? `has no list of models at ${new URL(base).pathname}/models (${status}): is the address complete?` : near ? "doesn't answer: is the server running?" : "doesn't answer like an AI server"}`)
      }
      return i ? (key ? 'key set' : 'none') : count(server)
    })
    if (!values || !server) return
    const [at, key] = values
    await choose({ baseUrl: address(at)!, ...(key && { key }) }, address(at)!, server, key || undefined)
  }

  async function act(key: string, what: 'toggle' | 'enter') {
    stop = new AbortController()
    notes.delete(key)
    try {
      const p = loadProviders().providers[key]
      if (key === ADD) {
        const i = await ui.pickMode(title('ADD PROVIDER'), [
          { label: 'THIS COMPUTER', detail: 'Ollama, LM Studio, llama.cpp, vLLM… on a port of its own' },
          { label: 'ANOTHER COMPUTER', detail: 'over ssh: Ryosanki connects, starts it and can switch it on' },
          { label: 'WEB ADDRESS', detail: 'OpenAI, OpenRouter or any OpenAI-compatible API, with its key' },
          { label: 'SET IT UP FOR ME', detail: 'say which computer; the main model does the rest, asking before each change' },
        ], -1)
        if (i === 3) talk()
        else if (i === 1) await overSsh()
        else if (i !== undefined) await byAddress(i === 0)
      } else if (key.startsWith('+')) {
        const f = found.find(x => `+${x.base}` === key)
        if (f) await choose({ baseUrl: f.base }, f.base, f)
      } else if (p && what === 'toggle') {
        const { off, ...rest } = p
        saveProvider(key, off ? rest : { ...rest, off: true })
        if (!off) hangUp(key)
      } else if (p) {
        const i = await ui.pickMode(title(key.toUpperCase()), [
          { label: '機体 MODELS', detail: 'choose which of its models are in /model' },
          { label: '削除 REMOVE', detail: `take it out of ${FILE}${p.key ? ', its key too' : ''}` },
        ], -1)
        if (i === 1) {
          saveProvider(key, undefined)
          hangUp(key)
          decided([['PROVIDER', key.toUpperCase()]], 'removed')
        }
        if (i !== 0) return rows()
        ui.working(p.ssh ? `connecting to ${p.ssh.host}…` : `asking ${where(p)}…`)
        const base = p.ssh ? await wait(reach(key, p.ssh, { again: true, check: true })) : p.baseUrl!.replace(/\/+$/, '')
        const { models: _, off: __, ...to } = p
        await choose(to, base, await wait(look(base, keyOf(p), 10_000)), keyOf(p), key)
      }
    } catch (e) {
      if (!stop.signal.aborted) {
        const status = (e as { status?: number }).status
        notes.set(key, status === 401 || status === 403 ? 'WANTS A KEY' : /^(TypeError|TimeoutError)$/.test((e as Error).name) ? "DOESN'T ANSWER" : (e as Error).message)
        if (/ · |:/.test(notes.get(key)!)) ui.write(`${alert(' 警告 ')} ${red(notes.get(key)!)}\n\n`) // too long for its row
      }
    }
    hangUp('+new')
    return rows()
  }

  const start = await rows()
  const shown = await ui.pickMcp(start, act, () => stop.abort(new Error('cancelled')), {
    name: '/providers', kanji: '供給', keys: '(↑↓ · ENTER · SPACE ON/OFF · ESC)',
    title: rs => `PROVIDERS ${rs.filter(r => !r.key.startsWith('+')).length}`,
    footer: () => { const { providers, models } = loadProviders(); const n = Object.keys(providers).length; return `${n} PROVIDER${n === 1 ? '' : 'S'} · ${models.length} MODEL${models.length === 1 ? '' : 'S'} in /model` },
  })
  if (!shown) ui.write(start.filter(r => r.key !== ADD).map(r => `${r.key.startsWith('+') ? '+' : mcpMark(r)} ${r.name}  ${r.cols}`).join('\n') + '\n\n') // piped: the list
}
