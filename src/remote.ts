// AI servers Ryosanki reaches by itself (2026-12-23): what runs on this computer (Ollama, LM Studio, llama.cpp, vLLM), and
// one on another computer over ssh (S-A): when a message needs it, wake the computer, open the tunnel with the system's
// ssh, start the server, and close the tunnel when Ryosanki exits. Everything run here comes from the user's own
// ~/.ryosanki/providers.json or the /providers screen, never from a project.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { connect as dial, createServer, type AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { z } from 'zod'

// host: a name from ~/.ssh/config or user@host (never something ssh could read as an option). port: the server's, there.
// start: run there when the server doesn't answer. wake: the network card's address (Wake-on-LAN).
export const HOST = /^[a-z0-9_][\w.@:-]*$/i
export const MAC = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i
export const SSH = z.strictObject({ host: z.string().regex(HOST), port: z.number().int().min(1).max(65535), start: z.string().min(1).optional(), wake: z.string().regex(MAC).optional() })
export type Ssh = z.infer<typeof SSH>

// Tests shorten the waits and put a script in ssh's place.
export const waits = { ssh: 'ssh', connect: 10, wake: 150_000, start: 180_000, boot: 15_000, again: 1000, forget: 30_000 }
const FLAGS = () => ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${waits.connect}`, '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3']
// Never a prompt over the screen, from a jump host either (BatchMode doesn't reach those).
const ENV = () => ({ ...process.env, SSH_ASKPASS: '/usr/bin/false', SSH_ASKPASS_REQUIRE: 'force' })
const lastLine = (s: string) => stripVTControlCharacters(s).split('\n').map(l => l.trim()).filter(l => l && !/^(Warning|\*\*)/.test(l)).at(-1)?.slice(0, 200) ?? ''
const off = (said: string) => /timed out|no route|host is down|unreachable|refused/i.test(said)

// What went wrong with ssh, and after ' · ' how to fix it (the errors in openai.ts read the same way).
export function sshError(host: string, said: string) {
  const name = host.toUpperCase()
  if (/host key verification|authenticity/i.test(said)) return new Error(`${name}: this computer doesn't know its ssh key yet · run \`ssh ${host}\` once in a terminal and accept it`)
  if (/permission denied|too many authentication/i.test(said)) return new Error(`${name}: ssh couldn't sign in · it needs a key without a password prompt: try \`ssh ${host}\` in a terminal (ssh-copy-id sets one up)`)
  if (/could not resolve/i.test(said)) return new Error(`${name}: no computer with that name · check it with \`ssh ${host}\` in a terminal`)
  if (/address already in use|forwarding/i.test(said)) return new Error(`${name}: ssh couldn't open the tunnel (${said}) · use an ssh name without LocalForward in ~/.ssh/config`)
  if (off(said)) return new Error(`${name} doesn't answer (${said}) · is it switched on? Or pick another model with /model`)
  return new Error(`${name}: ssh failed${said ? ` (${said})` : ''} · try \`ssh ${host}\` in a terminal`)
}

// One command there. Resolves with its exit code and what it said last.
export function sshRun(host: string, command: string, ms = 20_000) {
  return new Promise<{ code: number; out: string; said: string }>(done => {
    const c = execFile(waits.ssh, [...FLAGS(), '--', host, command], { timeout: ms, env: ENV() }, (e, out, err) => (children.delete(c), done({ code: e ? (typeof e.code === 'number' ? e.code : 255) : 0, out, said: lastLine(err) })))
    children.add(c)
  })
}

// A script for sh, there or (without a host) here: every line it prints goes to onLine. Ends with its error's last line.
export function shScript(host: string | undefined, text: string, onLine: (line: string) => void, signal: AbortSignal) {
  return new Promise<void>((ok, no) => {
    const c = host ? spawn(waits.ssh, [...FLAGS(), '--', host, 'sh -s'], { env: ENV() }) : spawn('sh', ['-s'], { env: ENV(), detached: true }) // a group of its own, so stopping it stops what it started
    const kill = () => { try { host ? c.kill() : process.kill(-c.pid!) } catch {} }
    const end = (e?: Error) => (children.delete(c), signal.removeEventListener('abort', kill), e ? no(e) : ok())
    let [out, err] = ['', '']
    children.add(c)
    signal.addEventListener('abort', kill)
    c.stdout.setEncoding('utf8').on('data', d => { const lines = (out + d).split('\n'); out = lines.pop()!; lines.forEach(onLine) })
    c.stderr.setEncoding('utf8').on('data', d => (err = (err + d).slice(-4000)))
    c.stdin.on('error', () => {}) // it ended before reading everything: its exit says why
    c.on('error', end)
    c.on('close', code => end(signal.aborted ? new Error('stopped') : code === 0 ? undefined : host && code === 255 ? sshError(host, lastLine(err)) : new Error(lastLine(err) || `exit ${code}`)))
    c.stdin.end(text)
  })
}

// The magic packet, to the whole local network: 6 × ff, then the address 16 times.
export function magicPacket(mac: string) {
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => Buffer.from(mac.replace(/[:-]/g, ''), 'hex'))])
}
const wakeUp = (mac: string) =>
  new Promise<void>(done => {
    const s = createSocket('udp4')
    const end = () => { try { s.close() } catch {} done() }
    s.on('error', end)
    s.bind(() => (s.setBroadcast(true), s.send(magicPacket(mac), 9, '255.255.255.255', end)))
  })

const freePort = () => new Promise<number>((ok, no) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => ok(port)) }); s.on('error', no) })
const listens = (port: number) => new Promise<boolean>(done => { const s = dial(port, '127.0.0.1', () => (s.destroy(), done(true))); s.on('error', () => done(false)) })

const children = new Set<ChildProcess>()
process.on('exit', () => children.forEach(c => c.kill())) // ponytail: a crash (SIGKILL) leaves ssh behind until its connection ends
function start(args: string[]) {
  const c = spawn(waits.ssh, args, { stdio: ['ignore', 'ignore', 'pipe'], env: ENV() })
  const p = { child: c, said: '', gone: false, code: null as number | null }
  children.add(c)
  c.stderr!.on('data', d => (p.said = (p.said + d).slice(-4000)))
  c.on('error', e => ((p.said = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'ssh is not installed' : e.message), (p.gone = true), children.delete(c)))
  c.on('close', code => ((p.code = code), (p.gone = true), children.delete(c)))
  return p
}
type Proc = ReturnType<typeof start>

async function tunnel(host: string, port: number) {
  const local = await freePort()
  const p = start([...FLAGS(), '-o', 'ExitOnForwardFailure=yes', '-N', '-L', `127.0.0.1:${local}:127.0.0.1:${port}`, '--', host])
  while (!p.gone && !(await listens(local))) await sleep(100)
  return p.gone ? { said: lastLine(p.said) } : { local, p }
}

// Does an AI server answer there? Any answer but "still loading" counts: one that wants a key answers 401.
const state = async (base: string, ms = 5000): Promise<'up' | 'loading' | 'down'> => {
  try { return (await fetch(`${base}/models`, { signal: AbortSignal.timeout(ms), redirect: 'error' })).status < 500 ? 'up' : 'loading' } catch { return 'down' }
}
export const answers = async (base: string) => (await state(base)) === 'up'

export type Note = { name: string; what: 'WAKING' | 'STARTING' | 'CONNECTED'; ms: number; note: string }
let tell: (n: Note) => void = () => {}
export const onConnect = (f: typeof tell) => void (tell = f)

type Link = { key: string; closed?: boolean; base?: string; p?: Proc; run?: Proc; opening?: Promise<string>; failed?: { at: number; error: Error } }
const links = new Map<string, Link>()
export const isUp = (name: string) => { const l = links.get(name); return !!l?.base && !l.p!.gone }
export function hangUp(name: string) {
  const l = links.get(name)
  if (l) l.closed = true // one that's still connecting stops at its next step
  l?.p?.child.kill()
  l?.run?.child.kill()
  links.delete(name)
}

// The address of a provider on another computer, connecting first when needed (one connection for every job that asks).
// check: a request just failed, so make sure the server still answers. again: try now, even right after a failure.
export function reach(name: string, ssh: Ssh, { check = false, again = false } = {}): Promise<string> {
  const key = JSON.stringify(ssh)
  let l = links.get(name)
  if (l && l.key !== key) hangUp(name), (l = undefined) // edited in the file
  if (!l) links.set(name, (l = { key }))
  const link = l
  if (link.opening) return link.opening
  if (!check && isUp(name)) return Promise.resolve(link.base!)
  // Several jobs ask within one message: a computer that's off is waited for once, not by each.
  if (!again && link.failed && Date.now() - link.failed.at < waits.forget) return Promise.reject(link.failed.error)
  link.opening = open(name, ssh, link).then(
    base => ((link.failed = undefined), base),
    e => { link.failed = { at: Date.now(), error: e }; throw e },
  ).finally(() => (link.opening = undefined))
  return link.opening
}
async function open(name: string, { host, port, start: command, wake }: Ssh, link: Link) {
  const who = (name.startsWith('+') ? host : name).toUpperCase() // +new: being added
  const t0 = Date.now()
  const did: string[] = []
  const still = <T>(x: T) => { if (link.closed) throw new Error(`${who}: closed`); return x }
  const dig = async () => {
    const t = await tunnel(host, port)
    if (link.closed) t.p?.child.kill()
    return still(t)
  }
  if (!link.p || link.p.gone) {
    let t = await dig()
    const asleep = (said: string) => off(said) || (!!wake && /could not resolve/i.test(said)) // box.local has no address while it's off
    if (!t.p && wake && asleep(t.said)) {
      tell({ name, what: 'WAKING', ms: 0, note: 'switching it on, waiting for ssh…' })
      did.push('switched on')
      while (!t.p && asleep(t.said) && Date.now() - t0 < waits.wake) {
        await wakeUp(wake)
        still(await sleep(waits.again))
        t = await dig()
      }
    }
    if (!t.p) throw sshError(host, t.said)
    link.p = t.p
    link.base = `http://127.0.0.1:${t.local}/v1`
    did.push('tunnel open')
  }
  const base = link.base!
  if (!(await answers(base))) {
    const t1 = Date.now()
    // It may just be starting with the computer, so it gets a moment before the command runs.
    const patience = did.includes('switched on') ? waits.boot : 0
    let now = await state(base)
    // One that's loading its model isn't started a second time.
    while (now !== 'up' && Date.now() - t1 < (now === 'loading' ? waits.start : patience)) still(await sleep(waits.again)), (now = await state(base))
    still(now)
    if (now !== 'up') {
      if (!command) throw new Error(`${who}: nothing answers on port ${port} there · start the AI server, or give /providers a start command`)
      tell({ name, what: 'STARTING', ms: Date.now() - t0, note: command })
      const run = (link.run = start([...FLAGS(), '--', host, command])) // a server in the foreground keeps this running: that's fine
      const t2 = Date.now()
      while (!(await answers(base))) {
        if (run.gone && run.code !== 0) throw new Error(`${who}: its start command failed${lastLine(run.said) ? ` (${lastLine(run.said)})` : ` (exit ${run.code})`} · try it there, then change it in /providers`)
        if (Date.now() - t2 > waits.start) throw new Error(`${who}: started, but nothing answers on port ${port} after ${Math.round(waits.start / 60_000)} minutes · check the server there`)
        still(0)
        if (link.p!.gone) throw sshError(host, lastLine(link.p!.said))
        await sleep(waits.again)
      }
      did.unshift('ran its start command')
    }
  }
  if (did.length) tell({ name, what: 'CONNECTED', ms: Date.now() - t0, note: did.join(' · ') })
  return base
}

// ---------- what a server has ----------
export type Found = { id: string; context?: number; tools?: boolean; images?: boolean; chat: boolean }
export type Server = { kind: string; models: Found[] }
const get = async (url: string, key?: string, body?: object, ms = 4000) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms), redirect: 'error', headers: { ...(key && { authorization: `Bearer ${key}` }), ...(body && { 'content-type': 'application/json' }) }, ...(body && { method: 'POST', body: JSON.stringify(body) }) })
  if (!res.ok) throw Object.assign(new Error(`${res.status}`), { status: res.status })
  return (await res.json()) as any
}
const maybe = <T>(p: Promise<T>) => p.catch(() => undefined)
const size = (n: unknown) => (Number.isInteger(n) && (n as number) > 0 ? (n as number) : undefined)
const root = (base: string) => base.replace(/\/v1\/?$/, '')
const EMBEDS = /embed|rerank|bge-|whisper|tts/i // names of models that don't chat, for servers that don't say

// The models of an OpenAI-compatible server and what it says about them. Throws when none answers.
export async function look(base: string, key?: string, ms = 4000): Promise<Server> {
  const list = (await get(`${base}/models`, key, undefined, ms))?.data
  if (!Array.isArray(list)) throw new Error('not an AI server')
  const ids = list.filter(m => typeof m?.id === 'string')
  const local = /^http:\/\/(localhost|127\.|\[::1\])/.test(base) // the servers' own APIs are only asked where the key can't leak
  const tags = local ? await maybe(get(`${root(base)}/api/tags`, key)) : undefined
  if (Array.isArray(tags?.models)) {
    const models = await Promise.all(ids.map(async ({ id }): Promise<Found> => {
      const show = await maybe(get(`${root(base)}/api/show`, key, { model: id }))
      const can = show?.capabilities as string[] | undefined
      // Not the model's own maximum: Ollama runs with less and silently cuts what doesn't fit (test() reads the real one).
      return { id, context: size(Number(/^num_ctx\s+(\d+)/m.exec(show?.parameters ?? '')?.[1])), tools: can?.includes('tools'), images: can?.includes('vision'), chat: can ? can.includes('completion') : !EMBEDS.test(id) }
    }))
    return { kind: 'ollama', models }
  }
  const lm = local ? await maybe(get(`${root(base)}/api/v0/models`, key)) : undefined
  if (Array.isArray(lm?.data) && lm.data.some((m: any) => m?.type))
    return { kind: 'lmstudio', models: lm.data.map((m: any) => ({ id: m.id, context: size(m.loaded_context_length), tools: m.capabilities?.includes('tool_use'), images: m.type === 'vlm', chat: m.type !== 'embeddings' })) }
  const llama = ids.some(m => m.owned_by === 'llamacpp')
  return {
    kind: llama ? 'llama.cpp' : ids.some(m => m.owned_by === 'vllm') ? 'vllm' : 'server',
    models: ids.map(m => {
      const args: string[] = Array.isArray(m.status?.args) ? m.status.args : []
      const arg = (n: string) => Number(args[args.indexOf(n) + 1 || args.length])
      return {
        id: m.id, chat: !EMBEDS.test(m.id),
        // llama.cpp's context_length is the model's own maximum (seen live: 1M for one that runs with 131k), so it doesn't count.
        context: size(m.meta?.n_ctx) ?? size(Math.floor(arg('--ctx-size') / (arg('--parallel') || 1))) ?? size(m.max_model_len) ?? (llama ? undefined : size(Math.min(m.context_length, m.top_provider?.context_length ?? Infinity))), // OpenRouter: what's really served can be less
        ...(Array.isArray(m.supported_parameters) && { tools: m.supported_parameters.includes('tools') }), images: !!(m.architecture?.input_modalities ?? []).includes('image'),
      }
    }),
  }
}

// One short answer from the model, before anything is saved, and the window it really runs with (known once it's loaded).
export async function test(base: string, m: Found, kind: string, key?: string): Promise<number | undefined> {
  let said: any
  try {
    said = await get(`${base}/chat/completions`, key, { model: m.id, messages: [{ role: 'user', content: 'Say hi.' }] , ...(kind !== 'server' && { max_tokens: 16 }) }, 300_000)
  } catch (e) {
    const status = (e as { status?: number }).status
    throw new Error(`${m.id} ${status === 401 || status === 403 ? 'refused the key' : status ? `answered with an error (${status})` : `didn't answer`}`)
  }
  if (!said?.choices?.[0]) throw new Error(`${m.id} didn't answer${typeof said?.error?.message === 'string' ? ` (${said.error.message.slice(0, 200)})` : ''}`) // some send errors as 200
  if (kind === 'ollama') return size(((await maybe(get(`${root(base)}/api/ps`, key)))?.models as any[] | undefined)?.find(x => x.name === m.id || x.model === m.id)?.context_length) ?? m.context
  if (kind === 'llama.cpp') return size((await maybe(get(`${root(base)}/props?model=${encodeURIComponent(m.id)}`, key)))?.default_generation_settings?.n_ctx) ?? m.context
  if (kind === 'lmstudio') return (await maybe(look(base, key)))?.models.find(x => x.id === m.id)?.context ?? m.context
  return m.context
}

// Where the usual servers listen on this computer.
export const PORTS: [string, number][] = [['ollama', 11434], ['lmstudio', 1234], ['llama.cpp', 8080], ['vllm', 8000]]
// Is the port an ssh tunnel's? Then the server runs on another computer (without lsof: not known, so no).
export const tunnelled = (port: string | number) =>
  new Promise<boolean>(done => execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fc'], { timeout: 2000 }, (_, out) => done(/^cssh$/m.test(String(out)))))
export async function findLocal(known: string[]) {
  const all = await Promise.all(PORTS.map(async ([, port]) => {
    const base = `http://localhost:${port}/v1`
    const s = known.some(k => k.replace('127.0.0.1', 'localhost') === base) ? undefined : await maybe(look(base, undefined, 700))
    return s?.models.length ? { base, tunnel: await tunnelled(port), ...s } : undefined
  }))
  return all.filter(s => !!s).sort((a, b) => +a.tunnel - +b.tunnel)
}

// What the user types for an address: a port, host:port, or a URL; /v1 is added to a bare one.
export function address(text: string): string | undefined {
  const t = text.trim()
  const url = /^\d+$/.test(t) ? `http://localhost:${t}` : /^https?:\/\//i.test(t) ? t : /^(localhost|127\.|10\.|192\.168\.|[\w-]+:)/.test(t) ? `http://${t}` : `https://${t}`
  try {
    const u = new URL(url)
    if (!u.hostname || u.username) return
    return (u.origin + (u.pathname === '/' ? '/v1' : u.pathname)).replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  } catch {}
}
