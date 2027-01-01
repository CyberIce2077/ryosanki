// /search (W-C with E-A, E-B and E-C, 2027-01-02, docs/search-drafts.ts), in /mcp's shape: the search server and its
// engines, and setting one up. Ryosanki installs SearXNG by itself, here or over ssh, with one script for macOS and Linux;
// when a step fails, the main model can take over (web-search skill). add_search is the same for the main model.
import { styleText } from 'node:util'
import { until } from './openai.ts'
import { HOST, shScript, sshError, sshRun } from './remote.ts'
import { alert, orange, orangeDim, red, telemetry, type McpRow, type startUI } from './ui.ts'
import { engines, health, last, loadSearch, saveSearch, search, tryOut, type Search } from './web.ts'

const dim = (s: string) => styleText('dim', s)
const green = (s: string) => styleText('green', s)
const HOME_DIR = '~/.ryosanki/searxng'
const STEPS = [['LOOK', 'is one running already, is there room'], ['UV', 'brings its own Python'], ['SEARXNG', 'the search program'], ['PACKAGES', 'what it needs'], ['START', 'now, and with the computer'], ['TEST', 'one real search']] as const
type Step = (typeof STEPS)[number][0]

// Everything in one folder, no sudo, no git (on a Mac without Apple's tools, git opens a dialog). It prints "@@ STEP"
// lines, then "@@ READY port", or "@@ FOUND port" when one runs already. In a function, so nothing it runs reads the script.
const INSTALL = String.raw`
main() {
set -eu
say() { echo "@@ $*"; }
no() { echo "$*" >&2; exit 1; }
D="$HOME/.ryosanki/searxng"
say LOOK
command -v curl >/dev/null || no "curl is missing there: install it first"
PORT=
for p in 8888 8889 8890 8891 8892; do
  if curl -s -m 5 "http://127.0.0.1:$p/config" | grep -q '"public_instance"'; then
    if grep -qs "port: $p," "$D/settings.yml"; then say FOUND "$p" ours; else say FOUND "$p"; fi
    return
  fi
  rc=0; curl -s -m 3 -o /dev/null "http://127.0.0.1:$p/" || rc=$?
  if [ -z "$PORT" ] && [ "$rc" = 7 ]; then PORT=$p; fi
done
[ -n "$PORT" ] || no "ports 8888 to 8892 are all in use there"
[ "$(df -Pk "$HOME" | awk 'NR==2 {print $4}')" -gt 1000000 ] || no "less than 1 GB is free there"
case "$(uname -s)" in
  Darwin) ;;
  Linux) export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; systemctl --user show-environment >/dev/null 2>&1 || no "no systemd for this user there, so nothing can start it with the computer" ;;
  *) no "only macOS and Linux" ;;
esac
say UV
mkdir -p "$D"; chmod 700 "$D"
rm -rf "$D/src" "$D/venv" "$D/cache"; mkdir "$D/src"
U="$(command -v uv || true)"
if [ -z "$U" ] && [ -x "$HOME/.local/bin/uv" ]; then U="$HOME/.local/bin/uv"; fi
if [ -z "$U" ]; then
  curl -fLsS -m 120 https://astral.sh/uv/install.sh -o "$D/uv.sh"
  UV_UNMANAGED_INSTALL="$D/bin" sh "$D/uv.sh" >/dev/null 2>"$D/uv.log" || no "uv: $(tail -n 1 "$D/uv.log")"
  rm -f "$D/uv.sh" "$D/uv.log"; U="$D/bin/uv"
fi
export UV_PYTHON_INSTALL_DIR="$D/python" UV_CACHE_DIR="$D/cache"
say SEARXNG
curl -fLsS -m 600 https://github.com/searxng/searxng/archive/refs/heads/master.tar.gz -o "$D/src.tgz"
tar -xzf "$D/src.tgz" -C "$D/src" --strip-components 1; rm -f "$D/src.tgz"
cat > "$D/src/searx/version_frozen.py" <<V
VERSION_STRING = VERSION_TAG = DOCKER_TAG = "ryosanki"
GIT_URL = "https://github.com/searxng/searxng"
GIT_BRANCH = "master"
V
say PACKAGES
"$U" venv -q --managed-python --python 3.13 "$D/venv"
"$U" pip install -q --python "$D/venv/bin/python" -r "$D/src/requirements.txt"
rm -rf "$D/cache"
(umask 077; cat > "$D/settings.yml" <<Y
use_default_settings: true
server: { bind_address: "127.0.0.1", port: $PORT, secret_key: "$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')", limiter: false }
search: { formats: [html, json] }
engines:
  - { name: google cse, disabled: true }
  - { name: yahoo, disabled: false }
  - { name: mojeek, disabled: false, inactive: false }
Y
)
say START
if [ "$(uname -s)" = Darwin ]; then
  P="$HOME/Library/LaunchAgents/ryosanki.searxng.plist"; mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$P" <<X
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>ryosanki.searxng</string>
<key>ProgramArguments</key><array><string>$D/venv/bin/python</string><string>-m</string><string>searx.webapp</string></array>
<key>WorkingDirectory</key><string>$D/src</string>
<key>EnvironmentVariables</key><dict><key>SEARXNG_SETTINGS_PATH</key><string>$D/settings.yml</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
X
  launchctl bootout "gui/$(id -u)/ryosanki.searxng" 2>/dev/null && sleep 2 || true
  launchctl bootstrap "gui/$(id -u)" "$P"
else
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/ryosanki-searxng.service" <<X
[Unit]
Description=SearXNG, web search for Ryosanki
[Service]
WorkingDirectory=$D/src
Environment=SEARXNG_SETTINGS_PATH=$D/settings.yml
ExecStart=$D/venv/bin/python -m searx.webapp
Restart=on-failure
[Install]
WantedBy=default.target
X
  systemctl --user daemon-reload
  systemctl --user enable -q ryosanki-searxng
  systemctl --user restart ryosanki-searxng
  loginctl enable-linger >/dev/null 2>&1 || say NOTE "it stops when nobody is signed in there; sudo loginctl enable-linger $(id -un) changes that"
fi
i=0
until [ "$(curl -s -m 2 "http://127.0.0.1:$PORT/healthz" || true)" = OK ]; do
  i=$((i + 1)); [ "$i" -lt 40 ] || no "installed, but it doesn't answer on port $PORT"; sleep 1
done
say READY "$PORT"
}
main </dev/null
`.replaceAll('\\${', '${')
const UNINSTALL = String.raw`
if [ "$(uname -s)" = Darwin ]; then
  launchctl bootout "gui/$(id -u)/ryosanki.searxng" 2>/dev/null; rm -f "$HOME/Library/LaunchAgents/ryosanki.searxng.plist"
else
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  systemctl --user disable -q --now ryosanki-searxng; rm -f "$HOME/.config/systemd/user/ryosanki-searxng.service"; systemctl --user daemon-reload
fi
rm -rf "$HOME/.ryosanki/searxng"
`

const at = (host: string | undefined, port: number): Search => (host ? { ssh: { host, port } } : { url: `http://127.0.0.1:${port}` })
const place = (c: Search) => (c.ssh ? c.ssh.host : /^(127\.0\.0\.1|localhost)$/.test(new URL(c.url!).hostname) ? 'this computer' : new URL(c.url!).hostname)
const portOf = (c: Search) => c.ssh?.port ?? (+new URL(c.url!).port || (c.url!.startsWith('https') ? 443 : 80))
class StepError extends Error { step: Step; constructor(step: Step, message: string) { super(message); this.step = step } }

// Installs it (or finds the one that runs), tries one search, saves it. step: the one that starts now.
export async function install(host: string | undefined, step: (s: Step, note?: string) => void, signal: AbortSignal) {
  let now: Step = 'LOOK'
  let [port, ours, note] = [0, true, '']
  const go = (s: Step) => step((now = s))
  try {
    await shScript(host, INSTALL, l => {
      const [, word, rest = ''] = /^@@ (\S+) ?(.*)$/.exec(l) ?? []
      if (word === 'NOTE') note = rest
      else if (word === 'READY' || word === 'FOUND') (port = parseInt(rest)), (ours = word === 'READY' || rest.endsWith('ours'))
      else if (STEPS.some(([s]) => s === word)) go(word as Step)
    }, signal)
    if (!port) throw new Error('it ended before it was done')
    go('TEST')
    const c = at(host, port)
    const said = await tryOut(c, signal)
    saveSearch({ ...c, ...(ours && { installed: true }) })
    return { c, said, note }
  } catch (e) {
    throw new StepError(now, (e as Error).message)
  }
}

// add_search: the 提訴 box with every value, in bypass too, then the same as /search does.
export async function addSearch(a: { port?: number; ssh?: string; install?: boolean }, ask: (detail: string) => Promise<{ ok: boolean; why?: string }>, signal: AbortSignal) {
  if (a.ssh && !HOST.test(a.ssh)) throw new Error('ssh: a name from ~/.ssh/config, or user@host')
  const [where, port] = [a.ssh ? `ssh ${a.ssh}` : 'this computer', a.port ?? 8888]
  const d = await ask([
    ...(a.install ? [`install SearXNG on ${where}`, `in ${HOME_DIR} there, about 250 MB with its own Python, no admin password`, 'it starts with the computer'] : [`${where}, port ${port}${a.ssh ? ' there' : ''}`]),
    'what you search for goes to public search engines; searches run without asking from then on', 'tested with one search first, then saved in ~/.ryosanki/search.json',
  ].join('\n'))
  if (!d.ok) throw new Error(d.why ? `the user declined and said: "${d.why}". Do what they said instead.` : 'the user declined. Nothing was changed; ask what they want instead.')
  let r: { said: string; note?: string }
  if (a.install) r = await install(a.ssh, () => {}, signal).catch(e => { throw new Error(`stopped at ${e.step}: ${e.message}`) })
  else {
    const c = at(a.ssh, port)
    r = { said: await tryOut(c, signal).catch(e => { throw new Error(`nothing saved: ${e.message}`) }) }
    saveSearch(c)
  }
  return `saved. search and fetch are there from the next message; /search shows it.${r.note ? ` Tell the user: ${r.note}.` : ''} The test search found:\n${r.said.split('\n').slice(0, 2).join('\n')}`
}

const blocked = (why: string) => /captcha|too many|denied|suspended/i.test(why)
export async function searchScreen(ui: ReturnType<typeof startUI>) {
  let stop = new AbortController()
  let shown: McpRow[] = [] // the rows on screen: changed in place while the install runs
  let failed: { host?: string; step: Step; why: string } | undefined
  let note = '' // the server row's last problem
  const title = (what: string) => `${orange('検索')} ${styleText('bold', what)}`
  const warn = (what: string) => ui.write(`${alert(' 警告 ')} ${red(`WEB SEARCH: ${what}`)}\n\n`)
  const decided = (c: Search, what: string) => ui.write(`${orangeDim('決定')} ${telemetry([['WEB SEARCH', `${place(c).toUpperCase()}:${portOf(c)}`]])}  ${dim(what)}\n\n`)
  const row = (key: string, name: string, cols: string, more: Partial<McpRow> = {}): McpRow => ({ section: '', key, name, cols, on: true, tools: [], ...more })

  async function rows(): Promise<McpRow[]> {
    const c = loadSearch()
    if (!c || c.problem) return (shown = [
      ...(c?.problem ? [row('problem', 'FILE', c.problem, { state: 'failed' })] : []),
      ...(failed ? [row('+fix', 'LET THE AI FIX IT     ', `${failed.step} failed: ${failed.why}`)] : []),
      ...(process.platform === 'win32' ? [] : [row('+here', 'ON THIS COMPUTER      ', 'installs SearXNG here · free, no account · about 250 MB')]),
      row('+there', 'ON ANOTHER COMPUTER   ', 'one you reach over ssh, best if it is always on'),
      row('+have', 'I HAVE ONE            ', 'its port, here or over ssh; tested, then saved'),
      row('+talk', 'LET THE AI DO IT      ', 'say where; it asks before each change'),
    ])
    const where = `${dim(c.ssh ? `ssh ${c.ssh.host}` : place(c))}  PORT:${portOf(c)}`
    const server = (cols: string, more: Partial<McpRow>) => row('server', 'SERVER    ', `${where}  ${cols}`, more)
    if (c.off) return (shown = [server('OFF', { on: false, state: 'off' })])
    stop = new AbortController()
    let list: { name: string; enabled: boolean }[]
    try { list = await engines(c, stop.signal) } catch (e) { return (shown = [server(red((e as Error).message), { state: 'failed' })]) }
    const used = c.engines ?? list.filter(x => x.enabled).map(x => x.name)
    const known = [...used, ...list.map(x => x.name).filter(n => !used.includes(n))]
    const width = Math.max(...known.map(n => n.length), 10)
    return (shown = [
      server(`${green('READY')}${last.ms ? `  LAST SEARCH:${(last.ms / 1000).toFixed(1)}s` : ''}${note ? `  ${note}` : ''}`, { state: 'connected' }),
      ...known.map(name => {
        const [on, why] = [used.includes(name), health.get(name)]
        return row(`engine ${name}`, name.padEnd(width), why === undefined ? '' : !why ? (on ? green('ANSWERS') : 'ANSWERS') : blocked(why) ? `${red('BLOCKED')}  ${dim(`${why} · comes back by itself`)}` : `${red('FAILED')}  ${dim(why)}`, { section: 'SEARCH ENGINES  Space: on or off · Enter: try it', on, state: on ? (why ? 'failed' : 'connected') : 'off' })
      }),
    ])
  }

  async function setUp(host?: string) {
    const i = await ui.pickMode(title(`INSTALL ON ${(host ?? 'this computer').toUpperCase()}`), [
      { label: '導入 INSTALL', detail: `SearXNG in ${HOME_DIR} there · starts with the computer · no admin password` },
      { label: '中止 BACK', detail: 'what you search for goes to DuckDuckGo, Yahoo and Mojeek from that computer’s address' },
    ], -1)
    if (i !== 0) return
    failed = undefined
    const mark = (now: number) => shown.splice(0, shown.length, ...STEPS.map(([name, what], n) => row(name, name.padEnd(10), n === now ? orange(`◢ ${what}…`) : dim(what), { on: n < now, state: n < now ? 'connected' : 'off' })))
    try {
      const r = await install(host, s => { const n = STEPS.findIndex(([x]) => x === s); mark(n); ui.working(`step ${n + 1} of ${STEPS.length}: ${STEPS[n][1]}`) }, stop.signal)
      decided({ ...r.c }, `tested · search and fetch are on from the next message${r.note ? ` · ${r.note}` : ''}`)
    } catch (e) {
      if (stop.signal.aborted) return
      failed = { host, step: (e as StepError).step, why: (e as Error).message }
      warn(`${failed.step} failed: ${failed.why}`)
    }
  }
  const sshField = (hint: string) => ({ label: 'SSH', text: '', hint })
  async function signIn(host: string, signal: AbortSignal) {
    if (!HOST.test(host)) throw new Error('type a name from ~/.ssh/config, or user@host')
    const r = await until(sshRun(host, 'uname -sm'), signal)
    if (r.code) throw sshError(host, r.said)
    return `signs in with your key · ${r.out.trim()}`
  }

  async function act(key: string, what: 'toggle' | 'enter') {
    stop = new AbortController()
    note = ''
    const c = loadSearch()
    try {
      if (key === '+here') await setUp()
      else if (key === '+there') {
        const v = await ui.askForm(title('INSTALL ON ANOTHER COMPUTER'), [sshField('a name from ~/.ssh/config, or user@host')], (_, f, signal, busy) => (busy(`signing in to ${f[0].text.trim()}…`), signIn(f[0].text.trim(), signal)))
        if (v) await setUp(v[0])
      } else if (key === '+have') {
        let mine: Search | undefined
        const v = await ui.askForm(title('I HAVE ONE'), [sshField('empty: this computer'), { label: 'PORT', text: '8888', hint: 'SearXNG’s port there' }], async (i, f, signal, busy) => {
          const [host, port] = f.map(x => x.text.trim())
          if (i === 0) return host ? (busy(`signing in to ${host}…`), signIn(host, signal)) : 'this computer'
          if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) throw new Error('type its port, e.g. 8888')
          busy('one search…')
          await tryOut((mine = at(host || undefined, +port)), signal)
          return 'answers, and finds things'
        })
        if (v && mine) saveSearch(mine), (failed = undefined), decided(mine, 'tested · search and fetch are on from the next message')
      } else if (key === '+talk') ui.prefill('Set up web search for me on: ')
      else if (key === '+fix' && failed) ui.prefill(`Setting up web search on ${failed.host ?? 'this computer'} stopped at ${failed.step}: ${failed.why}. Find out why and finish it.`)
      else if (key === 'problem') saveSearch(undefined)
      else if (c && key === 'server' && what === 'toggle') saveSearch({ ...c, off: c.off ? undefined : true })
      else if (c && key === 'server') {
        const menu = [
          { label: '試験 TEST', detail: 'one search with the engines that are on' },
          { label: '削除 FORGET', detail: 'Ryosanki stops using it; the server stays as it is' },
          ...(c.installed ? [{ label: '削除 UNINSTALL', detail: `stops it and deletes ${HOME_DIR} ${c.ssh ? 'there' : ''}` }] : []),
        ]
        const i = await ui.pickMode(title(`SERVER · ${place(c).toUpperCase()}`), menu, -1)
        if (i === 0) ui.working('one search…'), await tryOut(c, stop.signal)
        if (i === 2) ui.working('uninstalling…'), await shScript(c.ssh?.host, UNINSTALL, () => {}, stop.signal)
        if (i === 1 || i === 2) saveSearch(undefined), decided(c, i === 1 ? 'forgotten · search is off' : 'uninstalled · search is off')
      } else if (c && key.startsWith('engine ')) {
        const name = key.slice(7)
        if (what === 'enter') {
          ui.working(`asking ${name}…`)
          health.delete(name)
          await search({ ...c, engines: [name] }, 'wikipedia', stop.signal)
          if (!health.has(name)) health.set(name, 'no results')
        } else {
          const used = c.engines ?? shown.filter(r => r.key.startsWith('engine ') && r.on).map(r => r.key.slice(7))
          const next = used.includes(name) ? used.filter(n => n !== name) : [...used, name]
          if (next.length) saveSearch({ ...c, engines: next })
          else note = red('one engine has to stay on')
        }
      }
    } catch (e) {
      if (!stop.signal.aborted) note = red((e as Error).message)
    }
    return rows()
  }

  const start = await rows()
  const open = await ui.pickMcp(start, act, () => stop.abort(new Error('cancelled')), {
    name: '/search', kanji: '検索', keys: '(↑↓ · ENTER · SPACE ON/OFF · ESC)', title: rs => (rs.some(r => r.key === 'server') ? 'WEB SEARCH' : rs.some(r => r.key === 'LOOK') ? 'INSTALLING SEARXNG' : 'SET UP WEB SEARCH'),
    footer: rs => (rs.some(r => r.key === 'server') ? `${rs.filter(r => r.key.startsWith('engine ') && r.on).length} SEARCH ENGINES ON · ~/.ryosanki/search.json` : 'the main model can’t search the web yet'),
  })
  if (!open) ui.write(start.map(r => `${r.name}  ${r.cols}`).join('\n') + '\n\n') // piped: the list
}
