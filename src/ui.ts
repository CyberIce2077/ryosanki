// Full-screen terminal UI like Claude Code's: the alternate screen (so exiting restores the terminal
// exactly as it was), the conversation on top, the input pinned to the bottom, the mouse wheel scrolling
// the conversation, mouse selection that copies on release, and "/" opening a command menu above the input.
import { canMove, leaveJobs, listJobs, moveToBackground, sendingKeys, stopJob, type JobView } from './jobs.ts'
import { listTasks, stopTask, type TaskView } from './tasks.ts'
import { execFile, execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface, emitKeypressEvents } from 'node:readline'
import { PassThrough } from 'node:stream'
import { promisify, stripVTControlCharacters, styleText } from 'node:util'
import type { Activity } from './claude.ts'
import { turnTokens, type Answer, type Decision, type Image, type Question, type Turn } from './context.ts'

// A row of the /model picker: a role (MAIN, OPS) and the models it can use (label, already styled detail, the
// effort's index or undefined when the role has no effort); at: the one in use. A row with one option is fixed
// (shown, skipped by ↑↓). Picked: each row's model and every option's effort (each model keeps its own).
export type Option = { label: string; detail: string; level?: number }
export type Choice = { name: string; options: Option[]; at: number }
export type Picked = { at: number[]; levels: (number | undefined)[][] }
// A row of /skills: the skill's name, its columns (agents, mode, source, tokens) and rules, on/off, locked (a job
// description: always on).
export type SkillRow = { name: string; cols: string; rules: string; tokens: number; on: boolean; locked: boolean }
// A row of /mcp: its section (USER, PROJECT), name, columns, on/off, and its tools for the detail view.
// state: the server's connection, shown by its mark (2026-12-16: a ✓ that only meant "on" read as connected).
export type McpRow = { section: string; name: string; key: string; cols: string; on: boolean; tools: string[]; state?: 'connected' | 'needs-auth' | 'failed' | 'off' }
// Like Claude Code's /mcp: green ✓ connected, orange △ needs sign-in, red ✗ failed, dim ○ off.
export const mcpMark = (r: McpRow) => (r.state === 'needs-auth' ? orange('△') : r.state === 'failed' ? red('✗') : r.on ? green('✓') : styleText('dim', '○'))
// Another screen in /mcp's shape (/providers): its title, keys and state line. Enter always goes to act; keys that start
// with + are things to add.
export type Look = { name: string; kanji: string; title: (rows: McpRow[]) => string; keys: string; footer: (rows: McpRow[]) => string }
// A box with a line per field (/providers → ssh): Enter checks a field and goes to the next. check returns the note after its
// ✓, or throws what's wrong; it may fill in the fields after it.
export type Field = { label: string; text: string; hint: string; secret?: boolean; note?: string; bad?: boolean }
export type Check = (i: number, fields: Field[], signal: AbortSignal, busy: (text: string) => void) => Promise<string>
type Form = { fields: Field[]; at: number; check: Check; busy?: string; stop?: AbortController }
export type McpAct = (key: string, what: 'toggle' | 'enter') => Promise<McpRow[]>
export const ADD = '+add' // the /mcp row that adds a server (key)
// /computer (S-A, 2026-12-17): rows in sections like /mcp's (section: 'NAME  subtitle'); access: an app's current one
// (an index in ACCESS), Enter opens the radio list for it. act: Space (toggle) or Enter on a row without access (a
// missing permission opens System Settings) or an access picked (its index); it may return a note for the state line.
export type ComputerRow = { section: string; key: string; mark: string; text: string; off?: boolean; access?: number }
export type ComputerView = { rows: ComputerRow[]; footer: string }
export const ACCESS = [
  { label: '操作 READ AND ACT', detail: 'screenshots, read the window, press, right-click, menus, type, keys' },
  { label: '観測 READ ONLY   ', detail: 'screenshots and read the window; pressing or typing asks (提訴)' },
  { label: '禁止 NEVER       ', detail: 'refused without asking; the main model is told to leave it alone' },
  { label: '削除 REMOVE      ', detail: 'off the list: the next use asks again' },
]
// A row of /permissions or /settings; value: a row that's no switch (AUTH: the login in use), Enter opens its boxes.
// section and mark: a saved approval (/permissions), under its section's heading like an app in /computer.
export type Row = { label: string; detail: string; value?: string; section?: string; mark?: string }
export type Saved = { rows: () => Row[]; remove: (label: string) => void }
export type Toggled = { on: boolean[]; open?: number; entered: boolean } // entered: closed with Enter, not Esc
type Secret = { text: string; lead: string; keep?: string }
export type Command = { name: string; desc: string; run: (args: string) => void | Promise<void> } // args: the text after the name
type Key = { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean }
// A key that types text. Not DEL (\x7f, what Backspace sends): it passes `>= ' '`, and Backspace at the start of the
// input typed an invisible character, moving the cursor right (fixed 2026-12-13).
// The keys of a screen of rows: what its title says, and press: true when the key changed the view.
export type TableKeys = { hint: string; press: (typed: string, name: string) => boolean }
export const printable = (str: string | undefined, key: Key): str is string => !!str && !key.ctrl && !key.meta && str >= ' ' && str !== '\x7f'

// Palette (docs/DESIGN.md): orange for structure and what's selected, dim orange for rules, colour fills
// for states. 256-colour codes work in every terminal; plain text with NO_COLOR or without a colour terminal.
const colors = process.stdout.hasColors?.(256) ?? false
const fg = (n: number) => (s: string) => (colors ? `\x1b[38;5;${n}m${s}\x1b[39m` : s)
export const orange = fg(208)
export const orangeDim = fg(94)
// State colours as text, the same as the fills: blue = working, green = ready, red = error.
export const blue = fg(74)
export const green = fg(78)
export const red = fg(196)
export const eva02 = fg(160) // EVA-02 red as text: the sync rate, the response timer, the active picker box
// A filled badge: bold text (black unless given) on a colour, like the panels' state fills.
const fill = (n: number, text = '30') => (s: string) => (colors ? `\x1b[48;5;${n};${text};1m${s}\x1b[22;39;49m` : s)
export const onBlue = fill(74)
export const alert = fill(196, '38;5;231') // white on red: the 警告 (warning) badge on errors
export const onGreen = fill(78) // 承認 (approved)
export const onError = fill(196) // 否決 (denied)

// KEY:VALUE readouts like the panels' CODE:263 / FILE:MAGI_SYS: orange keys, dim values, two spaces apart.
export const telemetry = (pairs: [string, string | number][]) => pairs.map(([key, value]) => orange(`${key}:`) + styleText('dim', `${value}`)).join('  ')
export const onRed = fill(160) // EVA-02 red: the logo
export const eye = fill(160, '38;5;78') // green on red: EVA-02's eyes in the logo

// A meter like the panels' progress bar: coloured cells (orange unless given) for the fraction, dim orange
// for the rest.
export const bar = (fraction: number, n = 8, color = orange) => {
  const on = Math.round(Math.min(1, Math.max(0, fraction)) * n)
  return color('▰'.repeat(on)) + orangeDim('▱'.repeat(n - on))
}

// "00:03.42": minutes, seconds, hundredths, like EVA's internal-power countdown (this one counts up).
export const clock = (ms: number) => {
  const cs = Math.floor(ms / 10)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(cs / 6000))}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`
}

// Formal kanji numerals, as in the episode titles: 1 → 壱, 3 → 参, 12 → 拾弐, 26 → 弐拾陸. Digits past 999.
export function numeral(n: number) {
  if (n === 0) return '零'
  if (n < 1 || n > 999 || !Number.isInteger(n)) return String(n)
  const d = ['', '壱', '弐', '参', '肆', '伍', '陸', '漆', '捌', '玖']
  const h = Math.floor(n / 100)
  const t = Math.floor(n / 10) % 10
  return (h ? (h > 1 ? d[h] : '') + '百' : '') + (t ? (t > 1 ? d[t] : '') + '拾' : '') + d[n % 10]
}

// SGR mouse report: button;column;row, M = press or drag, m = release. Button 0 = left, +32 = dragging,
// 64/65 = wheel up/down; Shift/Alt/Ctrl add 4/8/16.
const MOUSE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g
const WHEEL = 1 // rows per wheel event; terminals already send one event per line scrolled

// Commands matching what's typed, while the input is a single "/word".
export const suggest = (input: string, commands: Command[]) =>
  /^\/\S*$/.test(input) ? commands.filter(c => c.name.startsWith(input)) : []

// East Asian wide and fullwidth characters (kanji, kana, hangul) and most emoji take 2 terminal cells.
// ponytail: main ranges only, not the full Unicode width table; add ranges when something misaligns
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u
// ✅ ❌ 🚀 and the other characters drawn as emoji by default (2027-01-01: they moved a table's border). Not the flag
// letters: two of them make one flag of 2 cells.
const EMOJI = /(?![\u{1f1e6}-\u{1f1ff}])\p{Emoji_Presentation}/u
const width1 = (ch: string) => (WIDE.test(ch) || EMOJI.test(ch) ? 2 : 1)
// Terminal cells a string takes on screen.
export const cells = (s: string) => [...stripVTControlCharacters(s)].reduce((n, ch) => n + width1(ch), 0)

// Split a line into rows of w terminal cells; ANSI style codes don't count, wide characters count 2.
// words (the conversation, 2026-12-20: "low / ercases" in a reply): break after the row's last space instead of
// mid-word. The space stays at the end of the row, so rows joined back (copy, cont) give the line exactly; a word
// wider than the row, or text without spaces (Japanese), still splits at the edge like a terminal.
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/y
// A tab is two spaces and a carriage return nothing: as raw characters the terminal moves its cursor where the
// row count doesn't expect it, and rows draw over each other.
export function wrap(line: string, w: number, words = false): string[] {
  line = line.replace(/\r/g, '').replace(/\t/g, '  ')
  const rows: string[] = []
  let row = ''
  let style = '' // codes seen so far, re-applied on each new row (rows are reset at their end)
  let visible = 0
  let text = false // the row has something besides spaces (a break in the indent would leave a blank row)
  let brk: { at: number; visible: number; style: string } | undefined // just after the row's last space
  for (let i = 0; i < line.length; ) {
    ANSI.lastIndex = i
    const m = ANSI.exec(line)
    if (m) {
      row += m[0]
      style += m[0]
      i += m[0].length
      continue
    }
    const ch = String.fromCodePoint(line.codePointAt(i)!)
    const n = width1(ch)
    if (visible && visible + n > w) {
      if (words && brk) {
        rows.push(row.slice(0, brk.at))
        row = brk.style + row.slice(brk.at)
        visible -= brk.visible
      } else {
        rows.push(row)
        row = style
        visible = 0
      }
      text = visible > 0
      brk = undefined
    }
    row += ch
    i += ch.length
    visible += n
    if (ch === ' ' && words && text) brk = { at: row.length, visible, style }
    else if (ch !== ' ') text = true
  }
  rows.push(row)
  return rows
}

// A selection point: row in the rendered rows (conversation, then the rows below it), 0-based cell column.
export type Point = { row: number; col: number }
const ordered = (a: Point, b: Point) => (a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a])

// Cells [from, to) of a styled row marked as selected: black on EVA-02 red, the row's own colours left out
// inside the selection and restored after it. Without colours: reverse video, as terminals do.
export function highlight(row: string, from: number, to: number, red = colors) {
  const [start, end] = red ? ['\x1b[0;48;5;160;30m', '\x1b[0m'] : ['\x1b[7m', '\x1b[27m']
  let text = ''
  let style = '' // the row's codes so far, replayed after the selection
  let cell = 0
  let on = false
  for (let i = 0; i < row.length; ) {
    ANSI.lastIndex = i
    const m = ANSI.exec(row)
    if (m) {
      style += m[0]
      if (!on || !red) text += m[0]
      i += m[0].length
      continue
    }
    const ch = String.fromCodePoint(row.codePointAt(i)!)
    if (!on && cell >= from && cell < to) (text += start), (on = true)
    if (on && cell >= to) (text += end + (red ? style : '')), (on = false)
    text += ch
    i += ch.length
    cell += width1(ch)
  }
  return on ? text + end + (red ? style : '') : text
}

// The text between two points, like a terminal copies it: rows that are wraps of one line join without a
// newline (cont[i]: row i continues row i - 1), trailing spaces dropped.
export function selectedText(rows: string[], cont: boolean[], a: Point, b: Point) {
  ;[a, b] = ordered(a, b)
  let text = ''
  for (let i = a.row; i <= b.row; i++) {
    const from = i === a.row ? a.col : 0
    const to = i === b.row ? b.col + 1 : Infinity
    if (i > a.row && !cont[i]) text += '\n'
    let cell = 0
    for (const ch of stripVTControlCharacters(rows[i] ?? '')) {
      if (cell >= from && cell < to) text += ch
      cell += width1(ch)
    }
  }
  return text.split('\n').map(l => l.trimEnd()).join('\n')
}

// The rows of the line that row is part of (a line wrapped over several rows is one line).
function lineRows(cont: boolean[], row: number) {
  let s = row
  let e = row
  while (s > 0 && cont[s]) s--
  while (cont[e + 1]) e++
  return [s, e]
}

// Triple-click: the whole line, every row it wraps over.
export const lineAt = (cont: boolean[], row: number) => {
  const [s, e] = lineRows(cont, row)
  return { a: { row: s, col: 0 }, b: { row: e, col: Infinity } }
}

// Double-click: the word under p, also across a wrap. Words are letters, digits and _ - . / ~ (paths and
// file names stay whole); any other character is selected on its own.
const WORD = /[\p{L}\p{N}_\-./~]/u
export function wordAt(rows: string[], cont: boolean[], p: Point) {
  const [s, e] = lineRows(cont, p.row)
  const chars: { ch: string; row: number; at: number }[] = []
  for (let r = s; r <= e; r++) {
    let cell = 0
    for (const ch of stripVTControlCharacters(rows[r] ?? '')) chars.push({ ch, row: r, at: cell }), (cell += width1(ch))
  }
  const i = chars.findIndex(c => c.row === p.row && p.col >= c.at && p.col < c.at + width1(c.ch))
  if (i < 0) return
  let a = i
  let b = i
  if (WORD.test(chars[i].ch)) {
    while (a > 0 && WORD.test(chars[a - 1].ch)) a--
    while (b < chars.length - 1 && WORD.test(chars[b + 1].ch)) b++
  }
  return { a: { row: chars[a].row, col: chars[a].at }, b: { row: chars[b].row, col: chars[b].at + width1(chars[b].ch) - 1 } }
}

// To the system clipboard: pbcopy on macOS, else OSC 52 (the terminal sets it; also works over SSH).
function copy(text: string) {
  if (process.platform === 'darwin')
    try {
      return void execFileSync('pbcopy', { input: text, stdio: ['pipe', 'ignore', 'ignore'] })
    } catch {}
  process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)
}

// macOS: does the clipboard hold an image? (Checked every 2 s for the hint above the input.)
// ponytail: macOS only (osascript); xclip / PowerShell when Ryosanki runs elsewhere
const hasClipboardImage = () =>
  new Promise<boolean>(done =>
    process.platform !== 'darwin' ? done(false) : execFile('osascript', ['-e', 'clipboard info'], { timeout: 2000 }, (err, out) => done(!err && /«class (PNGf|TIFF)»/.test(out))),
  )

// The clipboard's image as PNG, scaled down to 1568 px on its long side (larger only costs tokens).
async function clipboardImage(): Promise<Image | undefined> {
  if (process.platform !== 'darwin') return
  const run = promisify(execFile)
  const file = join(tmpdir(), `ryosanki-clipboard-${process.pid}.png`)
  try {
    await run('osascript', ['-e', `set f to open for access POSIX file "${file}" with write permission`, '-e', 'set eof f to 0', '-e', 'write (the clipboard as «class PNGf») to f', '-e', 'close access f'])
    const { stdout } = await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file])
    if (Math.max(...[...stdout.matchAll(/pixel\w+: (\d+)/g)].map(m => +m[1])) > 1568) await run('sips', ['-Z', '1568', file])
    return { data: readFileSync(file).toString('base64'), media: 'image/png' }
  } catch {
    return undefined
  } finally {
    rmSync(file, { force: true })
  }
}

// The clipboard's text (macOS: pbpaste).
const clipboardText = () =>
  new Promise<string>(done => (process.platform !== 'darwin' ? done('') : execFile('pbpaste', { timeout: 2000 }, (err, out) => done(err ? '' : out))))

// Typed input to the keypress parser. A lone Esc byte is the Esc key (terminals send sequences like the
// arrows in one read), so it's emitted now: readline would wait 500 ms for a sequence that never comes.
export const feed = (keys: PassThrough, s: string) =>
  s === '\x1b' ? void keys.emit('keypress', s, { name: 'escape', sequence: s }) : void keys.write(s)

// Bracketed paste: the terminal wraps pasted text in these, so a pasted newline doesn't send the message.
const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
// A long paste shows in the input as one placeholder, like Claude Code's; the full text is sent.
const PILL = /\[Pasted text #(\d+)(?: \+\d+ lines)?\]/g
const PILL_END = /\[(?:Pasted text #\d+(?: \+\d+ lines)?|Image #\d+)\]$/ // any placeholder, right before the cursor
const PILL_START = /^\s*\[(?:Pasted text #\d+(?: \+\d+ lines)?|Image #\d+)\]/ // one right after it
export const pill = (n: number, text: string) => {
  const extra = text.split('\n').length - 1
  return extra || text.length > 800 ? `[Pasted text #${n}${extra ? ` +${extra} lines` : ''}]` : undefined
}
// A pasted text rides along, hidden, after its placeholder in the conversation (and so in ryosanki.db), so a click on the
// placeholder shows it, after a resume too (2026-12-17, the user: "clicking on [Pasted text #1 +7 lines] would reveal
// the context same like claude"). The mark is taken out before anything is drawn.
const PASTED = /(\[Pasted text #\d+(?: \+\d+ lines)?\])\x1b\]ryosanki-paste;([A-Za-z0-9+/=]*)\x07/g
export const marked = (line: string, pastes: Map<number, string>) =>
  line.replace(PILL, (m, n: string) => (pastes.has(+n) ? `${m}\x1b]ryosanki-paste;${Buffer.from(pastes.get(+n)!).toString('base64')}\x07` : m))
export const unmarked = (line: string) => line.replace(PASTED, '$1')
// Each placeholder replaced by its text, dim, the text's later lines indented like the input's.
export const revealed = (line: string) =>
  line.replace(PASTED, (_, __, b: string) => Buffer.from(b, 'base64').toString().split('\n').map(l => styleText('dim', l)).join('\n  '))
export const expand = (line: string, pastes: Map<number, string>) => line.replace(PILL, (m, n: string) => pastes.get(+n) ?? m)

// Where Alt+Backspace deletes back to: the word (and the spaces after it) before the cursor, or a whole
// paste placeholder.
export function wordStart(text: string, cursor: number) {
  const before = text.slice(0, cursor)
  const p = before.match(PILL_END)
  return p ? cursor - p[0].length : before.replace(/\S*\s*$/, '').length
}

// Where Alt+→ goes: the end of the next word (a placeholder counts as one).
export function wordEnd(text: string, cursor: number) {
  const after = text.slice(cursor)
  return cursor + (after.match(PILL_START) ?? after.match(/^\s*\S*/)!)[0].length
}

// The input box's rows: the first line after the prompt, later lines (Shift+Enter) indented under it, each
// wrapped at w cells.
// A last row filled to the edge gets a blank one under it for the cursor (2026-12-17, the user's screenshot: the cursor
// sat on the rule under the input, at column 1, once the text reached the edge).
export const boxRows = (text: string, w: number, prompt = '❯') =>
  (rows => (cells(rows.at(-1)!) >= w ? [...rows, ''] : rows))(text.split('\n').flatMap((l, i) => wrap(`${i ? ' ' : prompt} ${l}`, w)))

// The part of the input under a mouse selection, as [from, to) in the text. Points are rows of the input box
// (0 = its first row) and cells, the input drawn like boxRows() draws it.
export function inputSpan(text: string, w: number, a: Point, b: Point): [number, number] {
  ;[a, b] = ordered(a, b)
  const at = (p: Point, end: boolean) => {
    let row = 0
    let i = 0 // index in text
    for (const line of text.split('\n')) {
      let visible = 2 // after "❯ " or the indent
      if (row === p.row && p.col < visible) return i // on the prompt: the line's start
      for (const ch of line) {
        const n = width1(ch)
        if (visible + n > w) {
          if (row === p.row) return i // past the end of p's row
          row++
          visible = 0
        }
        if (row === p.row && p.col < visible + n) return end ? i + ch.length : i
        visible += n
        i += ch.length
      }
      if (row === p.row) return i // past the end of the line
      row++
      i++ // the newline
    }
    return text.length
  }
  return [at(a, false), at(b, true)]
}

// The cursor one line up (-1) or down (1) in multi-line input, at the same column or the line's end;
// undefined on the first (last) line, where ↑ (↓) steps through the history instead.
export function lineMove(text: string, cursor: number, dir: -1 | 1) {
  const start = text.lastIndexOf('\n', cursor - 1) + 1
  const col = cursor - start
  if (dir < 0) {
    if (!start) return
    const prev = start >= 2 ? text.lastIndexOf('\n', start - 2) + 1 : 0
    return Math.min(prev + col, start - 1)
  }
  const end = text.indexOf('\n', cursor)
  if (end < 0) return
  const next = text.indexOf('\n', end + 1)
  return Math.min(end + 1 + col, next < 0 ? text.length : next)
}

// Steps while the main model works (design C+B 1, 2026-12-12): each thinking block and each tool run is a step,
// numbered in formal numerals (第壱段 = step 1). The live step is a block at the end of the conversation (a
// blue spinner, the step in kanji + English, its thinking under it); a finished step becomes one dim row.
const TOOL_KANJI: Record<string, string> = { read: '解析', grep: '探索', explore: '探査', ops: '作戦', skill: '技能', save_skill: '技能', add_provider: '供給', add_search: '供給', recall: '検索', history: '検索', search: '検索', open: '参照', fetch: '参照', write: '書込', edit: '書込', bash: '実行', job: '監視', update_state: '記録', update_memory: '記録', ask: '質問' }
export const kanjiFor = (tool: string) => TOOL_KANJI[tool] ?? '実行'
// The computer tool's steps (R-A): 観測 looking (APPS, LIST, WAIT), 撮影 a screenshot, 操作 acting.
export const computerKanji = (line: string) => (/^(APPS|LIST|WAIT)\b/.test(line) ? '観測' : /^SCREENSHOT\b/.test(line) ? '撮影' : '操作')
const step = (n: number) => `第${numeral(n)}段`
const SPIN = ['◢', '◣', '◤', '◥']
// /skills' state line: what the skills that are on add to the calls, and where the user's live.
// Token counts: 950, 12.1k, 4.1M (2026-12-15: a 4M turn read MAIN:4108.8k).
export const kn = (n: number) => (n < 1000 ? `${n}` : n < 999_950 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(1)}M`)

// Under each reply, live and when resumed (2026-12-14, picked by the user: cost and the sizes breakdown were for
// testing): MAIN and HELPERS (tokens of the main model and of the helper models, adding up to the turn), CACHED (the
// share of those tokens read from the cache), TIME last. STEPS was dropped from the line (asked); it and the rest
// (per model and job, written, the sizes meter) stay saved in ryosanki.db for /stats. TIME only on turns saved since then.
const secs = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${String(Math.round(ms / 1000) % 60).padStart(2, '0')}s`)
// The turn as it ran: its background helpers and, until 2027-01-01, its one-line summary (added after the reply) aren't on the line, so a resumed line reads as
// it did live; it stays saved for /stats.
export const lineTokens = (u: NonNullable<Turn['usage']>) => turnTokens({ ...u, ...(u.models && { models: u.models.filter(m => m.role !== 'summary' && !m.background) }) })
export const stats = (t: Turn) => {
  if (!t.usage) return ''
  const n = lineTokens(t.usage)
  return `${telemetry([['MAIN', kn(n.main)], ['HELPERS', kn(n.helpers)], ...(n.cached !== undefined ? [['CACHED', `${Math.round(n.cached * 100)}%`] as [string, string]] : []), ...(t.usage.ms ? [['TIME', secs(t.usage.ms)] as [string, string]] : [])])}\n\n`
}
// Resumed: the line under each reply is drawn again from the turn's saved numbers (2026-12-15, the user: MAIN:4108.8k
// should read MAIN:4.1M), so a format change reaches old turns too. A saved line is replaced only by the next turn whose
// MAIN is the one on it (in the old k-only format or today's), so it never lands on the wrong turn; otherwise it stays.
const oldK = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`)
export function redrawStats(text: string, left: Turn[]) {
  return text
    .split('\n')
    .map(l => {
      const main = stripVTControlCharacters(l).match(/^MAIN:(\S+)  HELPERS:/)?.[1]
      const i = main ? left.findIndex(t => t.usage && [oldK(lineTokens(t.usage).main), kn(lineTokens(t.usage).main)].includes(main)) : -1
      return i < 0 ? l : stats(left.splice(0, i + 1).at(-1)!).trimEnd()
    })
    .join('\n')
}
export const skillFooter = (k: { rows: SkillRow[]; paths: string }) => `~${kn(k.rows.reduce((n, r) => n + (r.on ? r.tokens : 0), 0))} TOKENS A CALL · ${k.paths}`
// /mcp's state line: how many servers are connected and how many wait for a sign-in.
export const mcpFooter = (rows: McpRow[]) => {
  const n = (re: RegExp) => rows.filter(r => re.test(r.cols)).length
  return [`${n(/CONNECTED /)} CONNECTED`, n(/NEEDS AUTH/) && `${n(/NEEDS AUTH/)} NEED SIGN-IN`, n(/FAILED/) && `${n(/FAILED/)} FAILED`, '~/.ryosanki/mcp.json'].filter(Boolean).join(' · ')
}
// "2.1 s", "1m 05s"
export const took = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)}m ${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}s`)

// The first n cells of plain text, with … when cut.
export function clip(text: string, n: number) {
  if (cells(text) <= n) return text
  let out = ''
  for (const ch of text) {
    if (cells(out) + width1(ch) > n - 1) break
    out += ch
  }
  return n > 0 ? out + '…' : ''
}

// Text in rows of at most w cells, broken between words (a word longer than a row is cut).
export function wordWrap(text: string, w: number) {
  const rows: string[] = []
  let row = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = row ? `${row} ${word}` : word
    if (cells(next) <= w) row = next
    else (row && rows.push(row)), rows.push(...wrap(word, w).slice(0, -1)), (row = wrap(word, w).at(-1)!)
  }
  return row ? [...rows, row] : rows
}

// A thinking summary's first line, without markdown: what a finished thinking step's row says.
export const headline = (thought: string) => thought.split('\n').map(l => l.replace(/\*\*|^[#>*\-\s]+/g, '').trim()).find(Boolean) ?? ''

// The request's tool and its detail (a bash command can span many lines: a heredoc) in rows of w cells, at most
// max rows: the first ones, then how many were left out, then the last 2 (where the command often ends), so the
// approve / deny row always stays on screen. Split at newlines first: a raw newline inside a row moves the
// terminal's cursor where the renderer doesn't expect it, and rows drew over each other (the user's screenshot,
// 2026-12-12).
// Too long for the box (2026-12-14, picked: the full text in the chat): its first rows, then where the rest is (ask()
// prints the whole request in the conversation above the box). Was: the middle cut, so a long email was approved unseen.
export function requestRows(name: string, detail: string, w: number, max: number) {
  const rows = `${orange(name.toUpperCase())}  ${detail}`.split('\n').flatMap(l => wrap(l, w))
  if (rows.length <= max) return rows
  return [...rows.slice(0, max - 1), styleText('dim', `[FULL TEXT ABOVE ↑ · ${rows.length} LINES]`)]
}
// Bypass on: the sign at the right of the 待機 / 審議中 line, under the input (design B-B, DESIGN.md "Bypass on the
// 待機 line"). The stripes' colour says how far it reaches: this session dim, this project orange, everywhere red.
export function bypassSign(scope: string) {
  const stripes = (scope === 'EVERYWHERE' ? red : scope === 'THIS PROJECT' ? orange : orangeDim)('╱╱╱╱')
  return `${stripes} ${alert(' 全承認 ')} ${styleText('bold', red('BYPASS'))} ${styleText('dim', `· ${scope}`)}`
}

// Background jobs (2026-12-15, picked S-B L-B D-B from docs/jobs-drafts.ts): the state as a fill, like every state.
const onDim = fill(245) // stopped: idle, no colour
const JOB_BADGES = { run: [onBlue, '実行中', 'RUNNING'], ok: [onGreen, '完了', 'ENDED'], fail: [onError, '失敗', 'FAILED'], stop: [onDim, '停止', 'STOPPED'], wait: [onDim, '待機', 'QUEUED'] } as const
export const jobBadge = (state: JobView['state'] | TaskView['state'], long = false) => {
  const [f, kanji, word] = JOB_BADGES[state]
  return long ? f(` ${kanji} ${word} `) : f(` ${kanji} `) + ' '.repeat(8 - cells(` ${kanji} `)) // the list's column lines up
}
export const runtime = (ms: number) => {
  const s = Math.floor(ms / 1000)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`
}
// Exiting with jobs running (E-A): Ryosanki's own actions as kanji + caps, like 承認 APPROVE.
const EXIT_CHOICES = [['停止', 'STOP THEM AND EXIT'], ['放置', 'LEAVE THEM RUNNING AND EXIT'], ['残留', 'STAY']] as const
// S-B: at the right of the status line, before the bypass sign, while a job runs.
// S-A (2026-12-15, with background helpers): one count for jobs and helpers that run or wait.
export const backgroundSign = (running: number) => `${orange('監視')} ${telemetry([['BACKGROUND', `${running} RUNNING`]])} ${styleText('dim', '↓')}`
// The background panel's items (P-B): helpers first, then jobs, in one ↑↓ order.
type BgItem = { kind: 'helper'; v: TaskView } | { kind: 'job'; v: JobView }
const bgItems = (): BgItem[] => [...listTasks().map(v => ({ kind: 'helper' as const, v })), ...listJobs().map(v => ({ kind: 'job' as const, v }))]
const busyItem = (b: BgItem) => b.v.state === 'run' || b.v.state === 'wait'
const counted = (jobs: number, helpers: number) => [jobs && `${jobs} job${jobs === 1 ? '' : 's'}`, helpers && `${helpers} helper${helpers === 1 ? '' : 's'}`].filter(Boolean).join(' and ')

// How many blank rows to add so rows end with at least n of them.
export function missingBlanks(rows: string[], n = 2) {
  let have = 0
  while (have < n && have < rows.length && !stripVTControlCharacters(rows[rows.length - 1 - have]).trim()) have++
  return n - have
}

// A finished step: green ✓ (red ✗ when it failed), its number, kanji, what it did, and on the right how long.
export function stepRow(n: number, kanji: string, text: string, ms: number, w: number, failed = false) {
  const time = took(ms)
  const head = `${failed ? red('✗') : green('✓')} ${orangeDim(step(n))} ${styleText('dim', kanji)} `
  const body = styleText('dim', clip(text, w - cells(head) - cells(time) - 2))
  return head + body + ' '.repeat(Math.max(1, w - cells(head) - cells(body) - cells(time))) + styleText('dim', time)
}

// The live step: spinner, number, what it's doing (kanji + 中 = "in progress") with its clock and the output
// so far, then up to 3 rows of its thinking. Nothing while the reply streams (the text shows itself).
// movable: a shell command Ctrl+B can move; its hint is on its own row (picked 2027-01-01), left out where there's no room.
export function workBlock(a: Activity | undefined, n: number, w: number, now = Date.now(), movable = canMove()) {
  const dim = (s: string) => styleText('dim', s)
  const spin = blue(SPIN[Math.floor(now / 100) % 4])
  if (!a) return [`${spin} ${orange('接続中')} ${styleText('bold', 'CONNECTING')}`]
  if (a.phase === 'writing') return []
  const meta = dim(`${clock(now - a.since)} · ${kn(a.out)} tokens`)
  const pc = a.phase !== 'thinking' && a.tool === 'computer' && a.detail ? /^(\S+) ?(.*)$/.exec(a.detail) : null // 操作中 PRESS Notes › Record
  const [kanji, label] = a.phase === 'thinking' ? ['思考', 'THINKING'] : pc ? [computerKanji(a.detail!), pc[1]] : [kanjiFor(a.tool ?? ''), (a.tool ?? 'tool').toUpperCase()]
  const head = `${spin} ${orange(step(n))} ${orange(kanji + '中')} ${styleText('bold', label)}`
  const said = pc ? pc[2] : a.detail
  const space = w - cells(head) - cells(meta) - 3 // for the detail
  const key = ' · ctrl+b to run in background'
  const hint = a.phase === 'running' && a.tool === 'bash' && movable && space - key.length >= 10 ? key : ''
  const detail = a.phase === 'running' && said ? ' ' + clip(said, space - hint.length) : ''
  const rows = [`${head}${detail}  ${meta}${dim(hint)}`]
  if (a.phase === 'thinking' && a.thought) {
    const text = a.thought.split('\n').map(l => l.replace(/\*\*/g, '').trim()).filter(Boolean)
    rows.push(...text.flatMap(l => wordWrap(l, w - 2)).slice(-3).map(r => dim(`  ${r}`)))
  }
  return rows
}

// What the step row shows: a new phase, tool or step only once it has lasted SETTLE_MS, so a step that goes
// thinking → writing → calling → running within milliseconds doesn't flash the row (asked for 2026-12-13).
// Updates within the shown phase (its thinking, its output count) show at once.
const SETTLE_MS = 150
export function settler() {
  type Shown = { a?: Activity; n: number; key?: string; at: number }
  let shown: Shown = { n: 1, at: 0 }
  let next: Shown | undefined
  const key = (a: Activity, n: number) => `${a.phase} ${a.tool} ${n}`
  return {
    set(a: Activity, n: number, now = Date.now()) {
      const k = key(a, n)
      if (k === shown.key) return void ((shown = { ...shown, a }), (next = undefined))
      next = { a, n, key: k, at: k === next?.key ? next.at : now }
    },
    get(now = Date.now()) {
      if (next && now - next.at >= SETTLE_MS) (shown = next), (next = undefined)
      return shown
    },
    reset: () => void ((shown = { n: 1, at: 0 }), (next = undefined)),
  }
}

// The top rule's label while scrolled up (design D, 2026-12-12): 最下部 (the very bottom), and while new rows
// arrive below the view a blue 受信 (receiving) badge counting them.
export function jumpLabel(unseen: number) {
  const back = `${styleText('bold', 'JUMP TO BOTTOM')} ${styleText('dim', '(CLICK) ↓')}`
  return unseen ? `${onBlue(' 受信 ')} ${blue(`${unseen} NEW LINE${unseen === 1 ? '' : 'S'}`)} ${back}` : `${orange('最下部')} ${back}`
}

const chip = (s: string) => (colors ? `\x1b[48;5;236m ${s} \x1b[49m` : `\`${s}\``)
// *italic* only around words: not 2 * 3, *.ts, src/*.js or a "* " list item. Code is set aside first, its stars stay.
const italic = (s: string) => s.replace(/(?<![\p{L}\p{N}*/\\])\*(?=[\p{L}\p{N}"'“‘(\0\x1b])([^*]*[^*\s])\*(?![\p{L}\p{N}*])/gu, (_, i: string) => styleText('italic', i))
const inline = (s: string) => {
  const code: string[] = []
  const bold = s
    .replace(/`([^`]+)`/g, (_, c: string) => `\0${code.push(chip(c)) - 1}\0`)
    .replace(/\*\*(\*?.+?\*?)\*\*(?!\*)/g, (_, b: string) => styleText('bold', italic(b))) // its own first: ***both***
  return italic(bold).replace(/\0(\d+)\0/g, (_, n: string) => code[Number(n)])
}

// The main model's markdown, styled (design M4, 2026-12-12): **bold** bold, *this* italic (2026-12-27), `code` on a dark grey chip, headings as a
// panel title (dim orange ▍ + bold caps), code blocks behind a dim orange gutter in light grey; the ``` fences
// themselves are hidden. Line by line, because replies stream: line() styles a finished line (null = hide it)
// and keeps track of code blocks; peek() styles the line still streaming without changing that.
// A table's rows are only marked here: its column widths need all of them and the window's width, so layout() draws it.
export function markdown() {
  let block = false
  const grey = (s: string) => (colors ? `\x1b[38;5;250m${s}\x1b[39m` : s)
  const style = (raw: string) => {
    if (block) return `  ${orangeDim('│')} ${grey(raw)}`
    if (/^\s*\|/.test(raw)) return TABLE + raw
    const h = raw.match(/^#{1,6}\s+(.*)/)
    return h ? `${orangeDim('▍')}${styleText('bold', h[1].toUpperCase())}` : inline(raw)
  }
  const fence = (raw: string) => /^\s*```/.test(raw)
  return {
    line: (raw: string) => (fence(raw) ? ((block = !block), null) : style(raw)),
    peek: (raw: string) => (fence(raw) ? '' : style(raw)),
  }
}

// Markdown tables (2027-01-01): a box with its columns lined up. A line starting with | is kept as written behind this
// mark, and drawn at every render, so a table still streaming grows and a resized window lays it out again.
const TABLE = '\x1b]ryosanki-table;'
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-*:?\s*)*$/ // |---|:-:|, also while it streams
const tableCells = (raw: string) => raw.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|').replace(/\t/g, ' '))

// A table in rows of at most w cells: header, divider, then its rows, as written. Too wide: the widest columns get
// narrower and their text wraps, with a line between the rows. undefined: not even 3 cells a column.
function tableRows(raws: string[], w: number): string[] | undefined {
  const [head, divider, ...rest] = raws.map(tableCells)
  const all = [head, ...rest.filter(r => r.length > 1 || r[0])] // a lone | is a row that just began streaming
  const n = Math.max(...all.map(r => r.length)) // a row with more cells than the header keeps them
  let left = w - 3 * n - 1 // without the borders and the space on both sides of each cell
  if (left < 3 * n) return
  const styled = all.map((r, i) => Array.from({ length: n }, (_, c) => (r[c] ?? '').split(/<br\s*\/?>/i).map(t => (i || !t ? inline(t) : styleText('bold', inline(t))))))
  const widths = Array.from({ length: n }, (_, c) => Math.max(1, ...styled.flatMap(r => r[c].map(cells))))
  // Narrowest first: each column takes what it needs, at most an equal share of what is left.
  for (const [i, c] of widths.map((_, c) => c).sort((a, b) => widths[a] - widths[b]).entries()) left -= widths[c] = Math.min(widths[c], Math.floor(left / (n - i)))
  const rule = (l: string, m: string, r: string) => orangeDim(l + widths.map(x => '─'.repeat(x + 2)).join(m) + r)
  const side = orangeDim('│')
  const pad = (s: string, c: number) => {
    const gap = Math.max(0, widths[c] - cells(s))
    const d = divider[c] ?? ''
    const before = !d.endsWith(':') ? 0 : d.startsWith(':') ? Math.floor(gap / 2) : gap
    return ' '.repeat(before) + s + (s.includes('\x1b') ? '\x1b[0m' : '') + ' '.repeat(gap - before) // reset: a style cut by the wrap ends with its row
  }
  const drawn = styled.map(r => {
    const cols = r.map((c, i) => c.flatMap(t => wrap(t, widths[i], true)))
    return Array.from({ length: Math.max(...cols.map(c => c.length)) }, (_, y) => `${side} ${cols.map((c, i) => pad(c[y] ?? '', i)).join(` ${side} `)} ${side}`)
  })
  const between = drawn.slice(1).some(r => r.length > 1) ? [rule('├', '┼', '┤')] : []
  return [rule('┌', '┬', '┐'), ...drawn[0], ...drawn.slice(1).flatMap((r, i) => [...(i ? between : [rule('├', '┼', '┤')]), ...r]), rule('└', '┴', '┘')]
}

// The conversation's lines in rows of w cells. at: the line a row comes from; cont: it continues the row above.
export function layout(lines: string[], w: number) {
  const rows: { row: string; cont: boolean; at: number }[] = []
  const isRow = (i: number) => lines[i]?.startsWith(TABLE)
  const raw = (i: number) => lines[i].slice(TABLE.length)
  for (let i = 0; i < lines.length; i++) {
    if (isRow(i) && isRow(i + 1) && DIVIDER.test(raw(i + 1))) {
      let end = i + 2
      while (isRow(end)) end++
      const table = tableRows(Array.from({ length: end - i }, (_, k) => raw(i + k)), w)
      if (table) {
        for (const row of table) rows.push({ row, cont: false, at: i })
        i = end - 1
        continue
      }
    }
    for (const seg of (isRow(i) ? inline(raw(i)) : lines[i]).split('\n')) // a revealed paste has lines of its own
      for (const [k, row] of wrap(seg, w, true).entries()) rows.push({ row, cont: k > 0, at: i })
  }
  return rows
}

// A whole reply, styled (resumed sessions, the picker's preview); layout() draws its tables.
export const renderMarkdown = (text: string) => {
  const md = markdown()
  return text.split('\n').flatMap(l => md.line(l) ?? []).join('\n')
}

// The input's top rule, left end, while ↑/↓ step through earlier messages (design H3, 2026-12-12): 履歴 (rireki,
// history), where you are, and the keys that move it.
export const historyLabel = (at: number, of: number) => `${orange('履歴')} ${styleText('bold', 'HISTORY')} ${styleText('dim', `${at}/${of} (↑↓)`)}`

// How a sent message shows in the conversation.
export const echo = (line: string) => `${orange('❯')} ${line}\n\n` // the same prompt as the input
// A job or helper ended and the main model takes over from here: the end of its 監視 line (M-B, picked 2027-01-01 from
// docs/job-message-drafts.ts). The message itself isn't shown: it isn't the user's and says the same.
export const TO_MAIN = ` ${orangeDim('→')} ${orange('MAIN')}`
// A saved message as the transcript shows it: Ryosanki's own (main.ts, tell) as such a line, the user's words as echo.
const OWN = /\(From Ryosanki, not the user\) (Background (?:job|helper) [^]*?)(?:\. Read its output with the job tool and carry on or report\.|\. (?:It printed nothing new\. ?|Its (?:answer|output|last output)[^\n]*:\n[^]*?\n\n)Carry on with it or report it to the user\.)\n?/g
export function echoSaved(text: string) {
  let own = ''
  const typed = text.replace(OWN, (_, what: string) => ((own += `${orangeDim('監視')} ${styleText('dim', what)}${TO_MAIN}\n\n`), '')).trim()
  return own + (typed || !own ? echo(typed) : '')
}

// `farewell` is printed in the restored terminal on exit (e.g. how to resume the session).
// `interrupt` runs when Esc is pressed while a reply is running; `history` holds earlier messages, oldest first.
export function startUI(commands: Command[], onSubmit: (line: string, images: Image[]) => Promise<void>, farewell: () => string, interrupt = () => {}, history: string[] = []) {
  const out = process.stdout
  const tty = process.stdin.isTTY && out.isTTY
  if (!tty) {
    // Piped input: plain line loop, no screen (used for scripted runs). The header is printed once.
    let printed = false
    const printOnce = (text: string) => void (printed || ((printed = true), out.write(text)))
    process.on('exit', () => out.write(farewell()))
    ;(async () => {
      for await (const line of createInterface({ input: process.stdin })) if (line.trim()) await onSubmit(line.trim(), [])
      process.exit(0) // input ended: exit now, not when the embedder child goes idle
    })()
    // Nobody to ask: tool requests are denied.
    const ask = async (name: string, detail: string, _?: string, __?: string): Promise<Decision> => (out.write(`[denied ${name}: ${detail}]\n`), { ok: false })
    const pickModel = async (_: Choice[], __: readonly string[]): Promise<Picked | undefined> => undefined // nobody to pick: /model <name> instead
    const choose = async (qs: Question[]): Promise<(Answer | undefined)[]> => qs.map(() => undefined) // nobody to answer: skipped
    const pickSkills = async (_: SkillRow[], __: string): Promise<boolean[] | undefined> => undefined // nobody to pick: the list is printed
    const pickMcp = async (_: McpRow[], __: McpAct, ___?: () => void, ____?: Look): Promise<boolean | undefined> => undefined // nobody to pick: the list is printed
    const pickMode = async (_: string, __: Row[], ___: number, ____?: Saved): Promise<number | undefined> => undefined // piped: /permissions <mode>
    const pickToggles = async (_: string, __: Row[], ___: boolean[]): Promise<Toggled | undefined> => undefined // piped: the settings are printed
    const askSecret = async (_: string, __: string, ___?: string): Promise<string | undefined> => undefined // piped: nobody to paste
    const askForm = async (_: string, __: Field[], ___: Check): Promise<string[] | undefined> => undefined // piped: nobody to fill it in
    const setDanger = (_: string) => {}
    return { write: (text: string) => void out.write(unmarked(text).replaceAll(TABLE, '')), recorder: (_: ((text: string, claude: boolean) => void) | undefined) => {}, prefill: (_: string) => {}, status: (_: string) => {}, corner: (_: string) => {}, header: printOnce, close: () => process.exit(0), ask, pickModel, pickSkills, pickMcp, pickComputer: async (_: () => ComputerView, __: (key: string, what: 'toggle' | 'enter' | number) => string | undefined) => false, pickMode, pickToggles, askSecret, askForm, working: (_: string) => {}, showRows: async (_: string, __: (w: number) => string[]) => false, danger: setDanger, choose, activity: (_?: Activity, __?: number) => {}, take: () => [] as { line: string; shown: string; full: string; images: Image[] }[], send: (_: string) => {} }
  }

  let header: string[] = [] // lines above the conversation, redrawn when they change (the session id appears)
  const lines: string[] = [] // finished output lines; ponytail: whole history in memory, rewrapped on every render
  const marks = new Map<number, string>() // a line with pasted texts in it (index in lines) → the line with their marks
  const revealing = new Set<number>() // the lines whose pasted texts are shown (clicked)
  let pending = '' // streamed output without its newline yet
  let pendingMd = false // the pending line is the main model's markdown (styled when shown and when finished)
  let md = markdown() // markdown state (code blocks) for the main model's reply; reset by Ryosanki's own lines
  let input = ''
  let cursor = 0
  let selected = 0
  let scroll = 0 // rows scrolled up from the bottom
  let unseen = 0 // rows added below the view while scrolled up
  let lastRows = 0 // the conversation's rows at the last render, and the width they were wrapped at
  let lastWidth = 0
  let busy = false
  let busySince = 0 // when the reply started: the timer in the hint line
  let ticker: NodeJS.Timeout | undefined
  const activity = settler() // what the main model is doing, while responding, and the live step's number
  let exitArmed = false // Ctrl-C on an empty input: a second press within 2 s exits
  let exitTimer: NodeJS.Timeout | undefined
  let status = '' // what runs in the background (the search model), after the hint; coloured by the caller
  let statusTimer: NodeJS.Timeout | undefined
  let corner = '' // right-aligned above the input, where Claude Code shows the effort (the context meter)
  const NOTICE_MS = 2000 // a short confirmation's time on screen, like CLIPBOARD:COPIED
  let notice = '' // shown in the corner's place for a few seconds, e.g. "copied 12 chars to clipboard"
  let noticeTimer: NodeJS.Timeout | undefined
  let sel: { a: Point; b: Point } | undefined // mouse selection, in rendered rows (stays on the text when it scrolls)
  let dragging = false
  let clicks = 0 // 1, 2 (word) or 3 (line): presses on the same cell less than 400 ms apart
  let lastClick = { t: 0, x: 0, y: 0 }
  let mouseAt = { x: 0, y: 0 } // last drag position, for scrolling while the mouse rests past an edge
  let edgeTimer: NodeJS.Timeout | undefined
  // From the last render, for the mouse: every row (conversation, then the live rows), which rows are wraps,
  // and which row each screen row shows (-1: blank space between the conversation and the input).
  // last: last conversation row on screen; space: screen rows the conversation has
  // A tool request waiting for the user (提訴): ← → choose, Enter confirms, Esc denies.
  // 提訴 (2026-12-14, design A picked: one line): 承認 approve, 常時 always approve (offered when Ryosanki can name what it
  // would allow: always = that, shown in the 決議 line), 否決 deny; typing selects deny and writes why.
  // from: who asks, in the title (picked T-A, 2026-12-14): MAIN, or OPS · <server> for a helper's server tool.
  let asking: { name: string; detail: string; always?: string; from: string; at: number; why: string; done: (d: Decision) => void } | undefined
  let danger = '' // bypass on: how far (THIS SESSION / THIS PROJECT / EVERYWHERE), signed on the status line
  // /permissions (2026-12-14, picked: the mode only): a radio list; current: the mode in force.
  let moding: { title: string; rows: Row[]; at: number; current: number; done: (i?: number) => void; back?: boolean; on?: boolean[]; secret?: Secret; form?: Form; table?: (w: number) => string[]; keys?: TableKeys } | undefined // on: a list of switches (/settings); secret: the key box; back: a box opened from the list, Esc goes back to it; table: rows to read (/stats), at: the first one shown
  const choices = (a: NonNullable<typeof asking>): ('approve' | 'always' | 'deny')[] => ['approve', ...(a.always ? (['always'] as const) : []), 'deny']
  // Questions from the main model (質問, design A picked 2026-12-13; notes, several questions, multi-select and the framed preview
  // added the same day, like Claude Code's): per question the highlighted row, your own words, the checked options and
  // a note; answers: null until answered, undefined when skipped.
  type Asked = { at: number; typed: string; checked: Set<number>; note: string }
  let questioning: { qs: Question[]; i: number; each: Asked[]; noting: boolean; answers: (Answer | undefined | null)[]; done: (a: (Answer | undefined)[]) => void } | undefined
  // The /model picker (design B, 2026-12-13): ↑↓ role, ←→ its model, Tab that model's effort, Enter, Esc.
  let picking: { rows: Choice[]; row: number; names: readonly string[]; done: (p?: Picked) => void } | undefined
  // /skills (design A, picked 2026-12-14, like Claude Code's): ↑↓, Space on/off, typing searches, Esc closes.
  let skilling: { rows: SkillRow[]; at: number; search: string; paths: string; done: (on: boolean[]) => void } | undefined
  // /mcp (2026-12-14, Claude Code's grouping in /skills' style): ↑↓, Space on/off, Enter tools or sign in, Esc.
  // viewing: the server whose tools are shown; working: what Ryosanki is doing for it (signing in, connecting).
  // The jobs panel (↓ on an empty input): the list, or one job (viewing: its id).
  // sel: the selected row by kind and id, so a helper added above it doesn't shift the selection onto another row.
  let jobbing: { sel?: { kind: BgItem['kind']; id: number }; viewing?: { kind: BgItem['kind']; id: number } } | undefined
  let jobsTimer: NodeJS.Timeout | undefined
  // Exiting with jobs running (E-A, picked 2026-12-15): the 退出 EXIT box, like a 提訴 request.
  let exiting: { at: number } | undefined
  let heldBack = 0 // keys held back while the model's command sends keys to the front app
  let computing: { at: number; access?: { key: string; name: string; at: number; current: number }; note?: string; view: () => ComputerView; act: (key: string, what: 'toggle' | 'enter' | number) => string | undefined; done: () => void } | undefined
  let mcping: { rows: McpRow[]; at: number; viewing?: number; working?: string; look?: Look; act: McpAct; cancel?: () => void; done: (ok: boolean) => void } | undefined
  const skillList = (k: NonNullable<typeof skilling>) => k.rows.flatMap((r, i) => (r.name.toLowerCase().includes(k.search.toLowerCase()) ? [i] : [])) // names, like Claude Code's
  let histAt = history.length // the history entry shown in the input; history.length = the message being written
  // The / command menu, except while ↑↓ browse the history: a recalled `/model` reopened it and the menu took ↑↓, so the
  // history got stuck there (2026-12-13). Enter still runs the recalled command.
  const commandMenu = () => (histAt < history.length ? [] : suggest(input, commands))
  let draft = '' // what was being written before stepping into the history
  const queue: string[] = [] // messages sent while responding, as typed (placeholders and all)
  let editing = false // the input holds waiting messages pulled back with ↑ (no longer queued until Enter)
  const pastes = new Map<number, string>() // placeholder number → the pasted text
  const images = new Map<number, Image>() // [Image #n] → the image (numbered with the pastes, like Claude Code)
  let imageInClipboard = false
  let pasteCount = 0
  // input: the input box's first row and its row count (0 while the permission prompt replaces it)
  let rendered = { rows: [] as string[], cont: [] as boolean[], src: [] as number[], at: [] as number[], last: -1, space: 0, input: { row: 0, n: 0 } }

  const width = () => (out.columns || 80) - 1 // one spare column: writing the last column breaks clear-to-end-of-line

  let closed = false
  function render() {
    if (closed) return
    if (!input) editing = false // emptied by hand: what's typed next is a new message, not an edit
    const w = width()
    const h = out.rows || 24

    const body: string[] = []
    const cont: boolean[] = []
    // The live step block goes after the conversation while responding (not while a request waits for you).
    const doing = activity.get()
    const work = busy && !asking && !questioning ? workBlock(doing.a, doing.n, w) : []
    // Dim, like Claude Code's; each message with its own ❯, so two messages never read as one.
    const waiting = queue.filter(q => !own.has(q)).flatMap(q => q.split('\n').map((l, i) => styleText('dim', `${i ? ' ' : '❯'} ${l}`)))
    const src: number[] = [] // each conversation row's index in lines (-1: not one of them)
    const shown = lines.map((l, i) => (revealing.has(i) ? revealed(marks.get(i)!) : l))
    for (const r of layout([...header, ...shown, ...(pending ? [pendingMd ? md.peek(pending) : pending] : []), ...(work.length ? ['', ...work] : []), ...(waiting.length ? ['', ...waiting] : [])], w))
      body.push(r.row), cont.push(r.cont), src.push(r.at - header.length < lines.length ? r.at - header.length : -1)
    // At least two blank rows under whatever is last (a reply's meter, a resumed transcript, the live step), so it
    // never touches the clipboard / sync line (asked for 2026-12-12).
    for (let i = missingBlanks(body); i > 0; i--) body.push(''), cont.push(false), src.push(-1)
    // Scrolled up: rows added below don't move what you're reading, and they're counted for the 受信 badge.
    const grew = w === lastWidth ? body.length - lastRows : 0
    if (scroll > 0 && grew) (scroll = Math.max(1, scroll + grew)), (unseen += Math.max(0, grew))
    lastRows = body.length
    lastWidth = w
    if (!scroll) unseen = 0

    // The command menu sits above the input box. Hints in a column like Claude Code's: names at column 4,
    // hints starting ~42% across (measured from a Claude Code screenshot: column 62 of 139).
    const menu = commandMenu()
    selected = Math.min(selected, Math.max(0, menu.length - 1))
    const column = Math.max(Math.floor(w * 0.42), ...menu.map(c => c.name.length + 4))
    const live = menu.map((c, i) => {
      const name = `  ${i === selected ? '› ' : '  '}${c.name.padEnd(column)}`.slice(0, w)
      const desc = c.desc.slice(0, Math.max(0, w - name.length))
      return i === selected ? orange(name + desc) : name + styleText('dim', desc)
    })
    const rule = orangeDim('─'.repeat(w))
    // Notices (already coloured) take the corner's place; the clipboard hint (design A, 2026-12-12: the header's
    // KEY:VALUE caps look) sits left of the sync rate.
    const right = [notice, corner].filter(Boolean).join('   ')
    // Always there (blank until something shows), so the input box never moves when a notice appears.
    live.push(' '.repeat(Math.max(0, w - cells(right))) + right)
    // W-B (picked 2026-12-17, docs/waiting-drafts.ts): what waits behind the open screen, a row each above it (3 at most).
    const behind = screenOpen() && !asking && !questioning ? boxes.map(b => b.what) : []
    for (const x of behind.slice(0, 3))
      live.push(clip(`${eva02('●')} ${red(x.kind)} ${styleText('bold', x.kind === '提訴' ? 'REQUEST WAITING' : 'QUESTION WAITING')} ${styleText('dim', `· ${x.from}`)}  ${styleText('dim', x.text)}  ${styleText('dim', `· close ${screenName()} to answer`)}`, w))
    if (behind.length > 3) live.push(styleText('dim', `  +${behind.length - 3} more`))
    const inputTop = live.length + 1
    const room = Math.max(3, h - 9)
    const tableRows = moding?.table?.(w)
    if (tableRows) moding!.at = Math.max(0, Math.min(moding!.at, tableRows.length - room))
    // State badge first, like Claude Code's mode: 待機 (standby) idle, a blue 審議中 (deliberating) while responding.
    const held = screenOpen() && !asking && !questioning && boxes.length ? boxes[0].what : undefined // W-B
    const typed = queue.filter(q => !own.has(q)).length // Ryosanki's own can't be edited
    const hint = held ? `${held.kind === '提訴' ? 'awaiting decision' : 'awaiting your answer'} · esc closes ${screenName()} and opens the ${held.kind === '提訴' ? 'request' : 'question'}` : asking || exiting ? 'awaiting decision' : questioning ? 'awaiting your answer' : busy && sendingKeys() ? 'holding back keys · ctrl+c to interrupt' : `responding…${typed ? ` · ${typed} queued for the next step, ↑ to edit` : ''} · ${screenOpen() ? 'esc closes this screen' : 'esc to interrupt'}`
    const state = moding?.form?.busy ? `${onBlue(' 審議中 ')} ${styleText('dim', `${moding.form.busy} · esc to cancel`)}` : busy ? `${onBlue(' 審議中 ')} ${styleText('bold', eva02(clock(Date.now() - busySince)))} ${styleText('dim', hint)}` : `${orangeDim(' 待機 ')} ${styleText('dim', exiting ? 'awaiting decision' : exitArmed ? 'Press Ctrl-C again to exit' : picking ? 'choose a model' : skilling ? skillFooter(skilling) : mcping && !moding ? (mcping.working ?? (mcping.look?.footer ?? mcpFooter)(mcping.rows)) : computing ? (computing.note ?? computing.view().footer) : tableRows && tableRows.length > room ? `ROWS ${moding!.at + 1}–${moding!.at + room} OF ${tableRows.length}` : 'standby · / for commands')}`
    if (asking) {
      // The permission prompt takes the input box's place, between double rules (docs/DESIGN.md).
      // Keys in the title like 履歴 HISTORY 15/15 (↑↓) in the input's top rule (asked for 2026-12-12).
      // One design for everything that asks (picked K-A T-A O-A R-A, 2026-12-14): ↑↓ through a list, who asks in the
      // title, Ryosanki's own actions as kanji + caps, keys written KEY · KEY · ENTER · ESC · TYPE TO ….
      const title = `${orangeDim('═══')} ${orange('提訴')} ${styleText('bold', 'REQUEST')} ${styleText('dim', '·')} ${styleText('bold', asking.from)} ${styleText('dim', '(↑↓ · ENTER · ESC · TYPE TO SAY WHY)')} `
      const option = (on: boolean, text: string) => (on ? orange(`❯ ${text}`) : styleText('dim', `  ${text}`))
      live.push(title + orangeDim('═'.repeat(Math.max(0, w - cells(title)))), ...requestRows(asking.name, asking.detail, w, Math.max(4, h - 10)))
      const label = { approve: '承認 APPROVE', always: '常時 ALWAYS APPROVE', deny: '否決 DENY' }
      const cs = choices(asking)
      live.push(...cs.map((c, i) => option(i === asking!.at, label[c])))
      if (asking.why) live.push(wrap(`  ${orange('WHY:')} ${asking.why}${styleText('dim', '▏')}`, w)[0])
      live.push(orangeDim('═'.repeat(w)))
    }
    if (picking) {
      // In the input box's place like the 提訴 request, keys in the title (docs/DESIGN.md, design A picked 2026-12-13).
      // One row per role, its model between ◀ ▶ on the selected row, the model's effort beside it (design B, picked
      // 2026-12-13 after "we use multiple models for different things").
      const title = `${orangeDim('═══')} ${orange('機体')} ${styleText('bold', 'MODEL')}  ${orange('出力')} ${styleText('bold', 'EFFORT')} ${styleText('dim', '(↑↓ ROLE · ←→ MODEL · TAB EFFORT · ENTER · ESC)')} `
      const roleW = Math.max(...picking.rows.map(r => cells(r.name)))
      const modelW = Math.max(...picking.rows.flatMap(r => r.options.map(o => cells(o.label))))
      const levelW = Math.max(...picking.names.map(n => n.length)) + 'EFFORT:'.length
      live.push(title + orangeDim('═'.repeat(Math.max(0, w - cells(title)))))
      for (const [i, r] of picking.rows.entries()) {
        const on = i === picking.row
        const o = r.options[r.at]
        const pad = ' '.repeat(modelW - cells(o.label)) // after the arrows, so ◀ ▶ hug the name
        const model = (on && r.options.length > 1 ? `${orangeDim('◀')} ${styleText('bold', orange(o.label))} ${orangeDim('▶')}` : `  ${r.options.length > 1 ? o.label : styleText('dim', o.label)}  `) + pad
        const effort = o.level === undefined ? ' '.repeat(levelW) : `${orange('EFFORT:')}${(on ? (s: string) => styleText('bold', orange(s)) : (s: string) => s)(picking.names[o.level].toUpperCase().padEnd(levelW - 7))}`
        const role = r.name.padEnd(roleW)
        live.push(wrap(`${on ? orange(`❯ ${role}`) : `  ${r.options.length > 1 ? role : styleText('dim', role)}`}  ${model}  ${effort}  ${o.detail}`, w)[0])
      }
      live.push(orangeDim('═'.repeat(w)))
    }
    if (skilling) {
      // In the input box's place like /model (docs/DESIGN.md, "Skills", design A): search line, one row per skill.
      const k = skilling
      const list = skillList(k)
      const title = `${orangeDim('═══')} ${orange('技能')} ${styleText('bold', 'SKILLS')} ${k.rows.length} ${styleText('dim', '(↑↓ · SPACE ON/OFF · ENTER · ESC · TYPE TO SEARCH)')} `
      live.push(title + orangeDim('═'.repeat(Math.max(0, w - cells(title)))), k.search ? `${orange('⌕')} ${k.search}` : styleText('dim', '⌕ search skills…'))
      const nameW = Math.max(...k.rows.map(r => cells(r.name)))
      const room = Math.max(3, h - 10) // rows that fit; the list scrolls with the selection
      const from = Math.min(Math.max(0, k.at - room + 1), Math.max(0, list.length - room))
      for (const [j, i] of list.slice(from, from + room).entries()) {
        const r = k.rows[i]
        const on = from + j === k.at
        const flag = r.locked ? 'LOCKED' : r.on ? '' : 'OFF'
        const text = `${r.name.padEnd(nameW)}  ${r.cols}  ${[flag, r.rules].filter(Boolean).join('  ')}`
        live.push(clip(`${on ? orange('❯') : ' '} ${r.on ? green('✓') : styleText('dim', '○')} ${on ? orange(text) : r.on ? text : styleText('dim', text)}`, w))
      }
      if (!list.length) live.push(styleText('dim', '  no skills match'))
      live.push(orangeDim('═'.repeat(w)))
    }
    if (mcping && !questioning && !moding) {
      // In the input box's place like /skills: sections by source (Claude Code's grouping), one row per server; Enter on
      // a connected one shows its tools (READ runs freely, ASK goes to the user's approval).
      const m = mcping
      const v = m.viewing !== undefined ? m.rows[m.viewing] : undefined
      const keys = v ? '(↑↓ · ESC BACK)' : '(↑↓ · SPACE ON/OFF · ENTER VIEW / SIGN IN / TOKEN / ADD · ESC)'
      const title = m.look ? `${orangeDim('═══')} ${orange(m.look.kanji)} ${styleText('bold', m.look.title(m.rows))} ${styleText('dim', m.look.keys)} ` : `${orangeDim('═══')} ${orange('接続')} ${styleText('bold', v ? `${v.key.toUpperCase()} ${v.tools.length} TOOLS` : `MCP SERVERS ${m.rows.filter(r => r.key !== ADD).length}`)} ${styleText('dim', keys)} `
      live.push(title + orangeDim('═'.repeat(Math.max(0, w - cells(title)))))
      const body: string[] = []
      let selectedLine = 0
      if (v) v.tools.forEach((t, i) => (i === m.at && (selectedLine = body.length), body.push(clip(i === m.at ? orange(`❯ ${t}`) : `  ${t.startsWith('READ') ? green('READ') : orange('ASK ')}${styleText('dim', t.slice(4))}`, w))))
      else
        m.rows.forEach((r, i) => {
          if (r.section && r.section !== m.rows[i - 1]?.section) {
            const [head, ...rest] = r.section.split('  ')
            body.push(`${i ? '\n' : ''}${styleText('bold', orange(head))}  ${styleText('dim', rest.join('  '))}`)
          }
          if (i === m.at) selectedLine = body.length
          if (r.key.startsWith('+')) return void body.push(clip(`${i === m.at ? orange('❯') : ' '} ${orange('+')} ${i === m.at ? orange(r.name) : r.name}  ${styleText('dim', r.cols)}`, w))
          const text = `${r.name}  ${r.cols}`
          body.push(clip(`${i === m.at ? orange('❯') : ' '} ${mcpMark(r)} ${i === m.at ? orange(text) : r.on ? text : styleText('dim', text)}`, w))
        })
      const lines = body.flatMap(l => l.split('\n'))
      const room = Math.max(3, h - 9) // the list scrolls with the selection
      const from = Math.min(Math.max(0, selectedLine - room + 2), Math.max(0, lines.length - room))
      live.push(...lines.slice(from, from + room), orangeDim('═'.repeat(w)))
    }
    if (computing && !asking && !questioning) {
      const c = computing
      const head = (t: string, keys: string) => (s => s + orangeDim('═'.repeat(Math.max(0, w - cells(s)))))(`${orangeDim('═══')} ${orange('操縦')} ${t} ${styleText('dim', keys)} `)
      if (c.access) {
        live.push(head(`${styleText('bold', c.access.name.toUpperCase())} ${styleText('dim', '·')} ${styleText('bold', 'THIS PROJECT')}`, '(↑↓ · ENTER · ESC BACK)'))
        ACCESS.forEach((x, i) => live.push(clip(`${i === c.access!.at ? orange(`❯ ${i === c.access!.current ? '◉' : '○'} ${x.label}`) : `  ${i === c.access!.current ? '◉' : '○'} ${x.label}`}  ${styleText('dim', x.detail)}`, w)))
      } else {
        live.push(head(styleText('bold', 'COMPUTER'), '(↑↓ · SPACE ON/OFF · ENTER OPEN / ACCESS · ESC)'))
        const rows = c.view().rows
        rows.forEach((r, i) => {
          if (r.section !== rows[i - 1]?.section) {
            const [name, ...rest] = r.section.split('  ')
            if (i) live.push('')
            live.push(`${styleText('bold', orange(name))}  ${styleText('dim', rest.join('  '))}`)
          }
          const t = clip(r.text, w - 4)
          live.push(`${i === c.at ? orange('❯') : ' '} ${r.mark} ${i === c.at ? orange(t) : r.off ? styleText('dim', t) : t}`)
        })
      }
      live.push(orangeDim('═'.repeat(w)))
    }
    if (moding) {
      const md = moding
      const title = `${orangeDim('═══')} ${md.title} ${styleText('dim', md.keys ? md.keys.hint : md.secret ? '(PASTE · ENTER · ESC)' : md.form ? '(ENTER NEXT · ↑ BACK · ESC)' : md.on ? '(↑↓ · SPACE ON/OFF · ENTER · ESC)' : md.back ? '(↑↓ · ENTER · ESC BACK)' : '(↑↓ · ENTER · ESC)')} `
      live.push(clip(title, w) + orangeDim('═'.repeat(Math.max(0, w - cells(title)))))
      if (md.secret) {
        // The key box (L-B): what's pasted shows as dots between its first and last characters, never in full.
        const t = md.secret.text
        const shown = t.length > 17 ? `${t.slice(0, 13)}${'•'.repeat(Math.min(24, t.length - 17))}${t.slice(-4)}` : '•'.repeat(t.length)
        live.push(...wordWrap(md.secret.lead, w), clip(`${orange('KEY:')} ${shown}${orange('▏')}${!t && md.secret.keep ? styleText('dim', ` Enter keeps ${md.secret.keep}`) : ''}`, w))
      }
      if (md.form) {
        const { fields, at } = md.form
        const lw = Math.max(...fields.map(f => cells(f.label))) + 1
        const long = Math.max(24, w - lw - 66) // a long command shows its end while it's typed, its start after
        const fit = (t: string, i: number) => (t.length <= long ? t : i === at ? `…${t.slice(1 - long)}` : clip(t, long))
        const texts = fields.map((f, i) => fit(!f.secret ? f.text : f.text.length > 12 ? `${f.text.slice(0, 4)}${'•'.repeat(8)}${f.text.slice(-4)}` : '•'.repeat(f.text.length), i))
        const tw = Math.max(16, ...texts.map(cells)) + 1
        fields.forEach((f, i) => {
          const t = texts[i] + (i === at ? orange('▏') : '')
          const label = `${f.label}:`.padEnd(lw)
          live.push(clip(`${i <= at ? orange(label) : styleText('dim', label)} ${t}${' '.repeat(tw - cells(t))} ${f.note && !f.bad ? `${green('✓')} ${styleText('dim', f.note)}` : styleText('dim', f.hint)}`, w))
          if (f.note && f.bad) live.push(...wordWrap(f.note, w - lw - 1).map(l => ' '.repeat(lw + 1) + red(l))) // in full: it says how to fix it
        })
      }
      if (tableRows) live.push(...tableRows.slice(md.at, md.at + room))
      const body: string[] = []
      let selectedLine = 0
      const vw = Math.max(3, ...md.rows.map(r => cells(r.value ?? '')))
      md.rows.forEach((r, i) => {
        const lw = Math.max(...md.rows.filter(x => x.section === r.section).map(x => cells(x.label)))
        if (r.section && r.section !== md.rows[i - 1]?.section) {
          const [head, ...rest] = r.section.split('  ')
          body.push('', clip(`${styleText('bold', orange(head))}  ${styleText('dim', rest.join('  '))}`, w))
        }
        if (i === md.at) selectedLine = body.length
        const own = md.on || r.mark // the mark keeps its own colour
        const mark = r.mark ?? (r.value !== undefined ? ' ' : md.on ? (md.on[i] ? green('✓') : styleText('dim', '○')) : i === md.current ? '◉' : '○')
        const state = r.value ?? (md.on?.[i] ? 'ON' : 'OFF')
        const text = `${r.label}${' '.repeat(lw - cells(r.label))}  ${md.on ? state + ' '.repeat(vw - cells(state)) + '  ' : ''}`
        body.push(clip(`${i === md.at ? orange(`❯ ${own ? '' : mark}`) : `  ${own ? '' : mark}`}${own ? mark : ''} ${i === md.at ? orange(text) : text}${styleText('dim', r.detail)}`, w)) // /permissions as before
      })
      const from = Math.min(Math.max(0, selectedLine - room + 2), Math.max(0, body.length - room)) // the list scrolls with the selection
      live.push(...body.slice(from, from + room), orangeDim('═'.repeat(w)))
    }
    if (jobbing && !asking && !questioning) {
      // In the input box's place like /mcp (P-B): HELPERS and JOBS sections; Enter: a job (D-B) or a helper's steps (D-A).
      const all = bgItems()
      const jb = jobbing
      const at = Math.max(0, all.findIndex(b => b.kind === jb.sel?.kind && b.v.id === jb.sel?.id))
      const sel = jb.viewing && all.find(b => b.kind === jb.viewing!.kind && b.v.id === jb.viewing!.id)
      const head = (t: string) => t + orangeDim('═'.repeat(Math.max(0, w - cells(t))))
      const keys = (b: BgItem) => styleText('dim', `(← BACK${busyItem(b) ? ' · X STOP' : ''} · ENTER/ESC CLOSE)`)
      if (sel?.kind === 'job') {
        const v = sel.v
        live.push(head(`${orangeDim('═══')} ${orange('監視')} ${styleText('bold', `JOB ${v.id}`)} ${styleText('dim', '·')} ${styleText('bold', 'MAIN')} ${keys(sel)} `))
        live.push(wrap(`${jobBadge(v.state, true)}  ${styleText('bold', v.title)}`, w)[0], wrap(telemetry([['RUNTIME', runtime(v.ms)], ['LINES', v.lines], ['EXIT', v.exit]]), w)[0], `${orange('$')} ${clip(v.command.split('\n')[0], w - 2)}`, '')
        const tail = v.tail(Math.max(3, h - 14))
        live.push(...(tail.length ? tail.map(l => `${orangeDim('│')} ${styleText('dim', clip(l, w - 2))}`) : [styleText('dim', '  no output yet')]), orangeDim('═'.repeat(w)))
      } else if (sel?.kind === 'helper') {
        const v = sel.v
        live.push(head(`${orangeDim('═══')} ${orange('監視')} ${styleText('bold', `HELPER ${v.id}`)} ${styleText('dim', '·')} ${styleText('bold', v.who)} ${keys(sel)} `))
        live.push(wrap(`${jobBadge(v.state, true)}  ${styleText('bold', v.title)}`, w)[0], wrap(telemetry([['MODEL', v.model], ['RUNTIME', runtime(v.ms)], ['STEPS', v.steps.length], ['TOKENS', kn(v.tokens)]]), w)[0])
        live.push(...wordWrap(v.brief, w - 2).slice(0, 2).map((l, i) => `${i ? ' ' : orange('▸')} ${styleText('dim', l)}`), '')
        const answer = v.answer ? v.answer.split('\n').filter(l => l.trim()).slice(0, 6) : []
        const room = Math.max(2, h - 14 - (answer.length ? answer.length + 1 : 0) - (v.now ? 1 : 0))
        const first = Math.max(0, v.steps.length - room)
        v.steps.slice(first).forEach((st, i) => live.push(stepRow(first + i + 1, st.kanji, st.text, st.ms, w)))
        if (v.now) live.push(wrap(`${orangeDim('◢')} ${orangeDim(`第${numeral(v.steps.length + 1)}段`)} ${styleText('dim', `${v.now.kanji}中 ${v.now.text}`)}  ${styleText('bold', eva02(clock(v.now.ms)))}`, w)[0])
        if (v.state === 'wait') live.push(styleText('dim', `  queued: it starts when one of the running helpers ends`))
        if (!v.steps.length && v.state === 'run' && !v.now) live.push(styleText('dim', '  starting…'))
        if (answer.length) live.push(styleText('bold', 'ANSWER'), ...answer.map(l => `${orangeDim('│')} ${styleText('dim', clip(l, w - 2))}`))
        live.push(orangeDim('═'.repeat(w)))
      } else {
        live.push(head(`${orangeDim('═══')} ${orange('監視')} ${styleText('bold', `BACKGROUND ${all.length}`)} ${styleText('dim', '(↑↓ · ENTER VIEW · X STOP · ESC)')} `))
        const tw = Math.min(40, Math.max(...all.map(b => cells(b.v.title))))
        const body: string[] = []
        let selectedLine = 0
        all.forEach((b, i) => {
          if (b.kind !== all[i - 1]?.kind) body.push(`${i ? '\n' : ''}${styleText('bold', orange(b.kind === 'helper' ? 'HELPERS' : 'JOBS'))}  ${styleText('dim', b.kind === 'helper' ? 'helper models working on a task' : 'shell commands')}`)
          if (i === at) selectedLine = body.length
          const on = i === at
          const name = clip(b.v.title, tw)
          const text = name + ' '.repeat(tw - cells(name))
          const tele = b.kind === 'helper' ? `${telemetry([['TIME', runtime(b.v.ms).padEnd(6)], ['STEPS', b.v.steps.length], ['TOKENS', kn(b.v.tokens)]])}  ${styleText('dim', b.v.who)}` : `${telemetry([['TIME', runtime(b.v.ms).padEnd(6)], ['EXIT', b.v.exit]])}  ${styleText('dim', 'BASH')}`
          body.push(wrap(`${on ? orange('❯') : ' '} ${jobBadge(b.v.state)} ${on ? orange(text) : text}  ${tele}`, w)[0])
        })
        const lines = body.flatMap(l => l.split('\n'))
        const room = Math.max(3, h - 9) // the list scrolls with the selection
        const from = Math.min(Math.max(0, selectedLine - room + 2), Math.max(0, lines.length - room))
        live.push(...lines.slice(from, from + room), orangeDim('═'.repeat(w)))
      }
    }
    if (exiting && !asking && !questioning) {
      // In the input box's place like a 提訴 request (E-A): the running jobs, then what to do with them.
      const run = bgItems().filter(busyItem)
      const t = `${orangeDim('═══')} ${orange('退出')} ${styleText('bold', 'EXIT')} ${styleText('dim', '·')} ${styleText('bold', 'RYOSANKI')} ${styleText('dim', '(↑↓ · ENTER · ESC)')} `
      const jobsN = run.filter(b => b.kind === 'job').length
      live.push(t + orangeDim('═'.repeat(Math.max(0, w - cells(t)))), `${counted(jobsN, run.length - jobsN)} still running. They stop when Ryosanki exits${jobsN < run.length ? ' (helpers always do)' : ''}:`)
      const tw = Math.min(32, Math.max(0, ...run.map(b => cells(b.v.title))))
      const room = Math.max(1, h - 12)
      for (const b of run.slice(0, room)) { const name = clip(b.v.title, tw); live.push(wrap(`  ${jobBadge(b.v.state)} ${name}${' '.repeat(tw - cells(name))}  ${telemetry([[b.kind === 'job' ? 'JOB' : 'HELPER', b.v.id], ['TIME', runtime(b.v.ms)]])}`, w)[0]) }
      if (run.length > room) live.push(styleText('dim', `  … and ${run.length - room} more (↓ in the input shows them all)`))
      EXIT_CHOICES.forEach(([k, e], i) => live.push(i === exiting!.at ? orange(`❯ ${k} ${e}`) : `  ${k} ${e}`))
      live.push(orangeDim('═'.repeat(w)))
    }
    if (questioning) {
      // In the input box's place like the 提訴 request (docs/DESIGN.md, "Question"): with several questions a row of their
      // headers (✓ answered, – skipped), the options (checkboxes when several may be picked), your own answer, the
      // highlighted option's preview framed on the right (under the list below 80 columns), and the note line.
      const qz = questioning
      const q = qz.qs[qz.i]
      const st = qz.each[qz.i]
      const many = qz.qs.length > 1
      const keys = `↑↓${many ? ' · ←→ QUESTIONS' : ''}${q.multiSelect ? ' · SPACE SELECT' : ''} · N NOTE · ENTER · ESC CANCEL · TYPE TO ANSWER`
      const title = `${orangeDim('═══')} ${orange('質問')} ${styleText('bold', 'QUESTION')}${many ? styleText('dim', ` ${qz.i + 1}/${qz.qs.length}`) : ''} ${styleText('dim', '·')} ${styleText('bold', (q.from ?? 'MAIN').toUpperCase())} ${styleText('dim', `(${keys})`)} `
      live.push(title + orangeDim('═'.repeat(Math.max(0, w - cells(title)))))
      const headerOf = (x: Question, j: number) => clip((x.header || `Q${j + 1}`).toUpperCase(), 12)
      if (many)
        live.push(wrap(qz.qs.map((x, j) => {
          const mark = qz.answers[j] === null ? '' : qz.answers[j] ? green('✓ ') : styleText('dim', '– ')
          return mark + (j === qz.i ? styleText('bold', orange(headerOf(x, j))) : styleText('dim', headerOf(x, j)))
        }).join(styleText('dim', '  ·  ')), w)[0])
      const tag = !many && q.header ? headerOf(q, 0) : ''
      for (const [n, l] of wrap(q.question, Math.max(10, w - cells(tag) - 2)).entries())
        live.push(n === 0 && tag ? l + ' '.repeat(Math.max(1, w - cells(l) - cells(tag))) + styleText('dim', tag) : l)
      const own = q.options.length // the "your own answer" row
      // plain text first (padded and cut in cells), styled after
      const left: { text: string; style: (s: string) => string }[] = []
      q.options.forEach((o, n) => {
        const box = q.multiSelect ? (st.checked.has(n) ? '[x] ' : '[ ] ') : ''
        left.push({ text: `${n === st.at ? '❯' : ' '} ${n + 1}. ${box}${o.label}`, style: n === st.at ? orange : s => s })
        if (o.description) left.push({ text: `     ${q.multiSelect ? '    ' : ''}${o.description}`, style: s => styleText('dim', s) })
      })
      // No choices (e.g. /mcp's paste question, 2026-12-15): no number and a plainer placeholder ("1." looked like a bug).
      const n = own ? `${own + 1}. ` : ''
      left.push(st.at === own && st.typed ? { text: `❯ ${n}${st.typed}`, style: orange } : { text: `${st.at === own ? '❯' : ' '} ${n}自答 ${own ? 'YOUR OWN ANSWER' : 'PASTE OR TYPE HERE'}…`, style: st.at === own ? orange : s => styleText('dim', s) })
      // 協議 LET'S TALK FIRST (2026-12-14, picked: a last row): ends all the questions, to discuss instead.
      const talk = own + 1
      left.push({ text: '  ─', style: s => orangeDim(s) }, { text: `${st.at === talk ? '❯' : ' '} 協議 LET'S TALK FIRST`, style: st.at === talk ? orange : s => styleText('dim', s) })
      const preview = st.at < own ? (q.options[st.at].preview ?? '').replace(/\t/g, '  ').split('\n').filter((l, n, a) => l || n < a.length - 1).slice(0, Math.max(3, h - 14)) : []
      // A dim orange frame around the preview, width cells wide.
      const frame = (lines: string[], width: number) =>
        lines.length && lines.some(Boolean)
          ? [orangeDim(`╭${'─'.repeat(width - 2)}╮`), ...lines.map(l => (t => `${orangeDim('│')} ${t}${' '.repeat(Math.max(0, width - 4 - cells(t)))} ${orangeDim('│')}`)(clip(l, width - 4))), orangeDim(`╰${'─'.repeat(width - 2)}╯`)]
          : []
      if (q.options.some(o => o.preview) && w >= 80) {
        const lw = Math.min(Math.max(...left.map(l => cells(l.text))) + 2, Math.floor(w * 0.45))
        const box = frame(preview, w - lw)
        for (let n = 0; n < Math.max(left.length, box.length); n++) {
          const text = left[n] ? clip(left[n].text, lw) : ''
          live.push(`${left[n] ? left[n].style(text) : ''}${' '.repeat(Math.max(0, lw - cells(text)))}${box[n] ?? ''}`)
        }
      } else live.push(...left.map(l => l.style(clip(l.text, w))), ...frame(preview, w))
      if (st.note || qz.noting) live.push(wrap(`${orange('NOTE:')} ${st.note}${qz.noting ? styleText('dim', '▏ (ENTER KEEP · ESC CLEAR)') : ''}`, w)[0])
      live.push(orangeDim('═'.repeat(w)))
    }
    // 警告 KEYS (2026-12-17, the user: a notice "in the place where we typically ask for permissions"): while the model's
    // command sends keys to the app in front (osascript System Events, cliclick), they can land in Ryosanki's terminal:
    // its `key code 53` stopped its own turn as an Esc. Every key but Ctrl+C is held back until the command ends.
    const guarding = busy && !asking && !questioning && sendingKeys()
    if (!guarding) heldBack = 0
    if (guarding) {
      const title = `${orangeDim('═══')} ${orange('警告')} ${styleText('bold', 'KEYS')} ${styleText('dim', '·')} ${styleText('bold', 'MAIN')} ${styleText('dim', '(CTRL+C STOPS THE REPLY)')} `
      live.push(title + orangeDim('═'.repeat(Math.max(0, w - cells(title)))), ...wordWrap("The model's command is sending keys to the app in front, which can be this terminal. Ryosanki holds back every key until the command ends, so none of them stops the reply or lands in your input.", w))
      if (heldBack) live.push(telemetry([['KEYS HELD BACK', heldBack]]))
      live.push(orangeDim('═'.repeat(w)))
    }
    const inputRows = guarding || asking || picking || skilling || mcping || moding || questioning || jobbing || exiting || computing ? [] : boxRows(input, w, orange('❯'))
    // The top rule: on the left where you are in the history, like Claude Code's "History 100/100"; on the
    // right, while scrolled up, the way back down (click the rule).
    // While editing pulled-back messages, a label in the history's place: they're sent only when queued again.
    const editLabel = `${orange('追加')} ${styleText('bold', 'QUEUED EDIT')} ${styleText('dim', '(ENTER TO QUEUE · CTRL+C TO DROP)')}`
    const left = editing && busy && input ? `${orangeDim('─── ')}${editLabel} ` : histAt < history.length ? `${orangeDim('─── ')}${historyLabel(histAt + 1, history.length)} ` : ''
    const jump = scroll > 0 ? ` ${jumpLabel(unseen)}${orangeDim(' ───')}` : ''
    const top = left + orangeDim('─'.repeat(Math.max(0, w - cells(left) - cells(jump)))) + jump
    if (!guarding && !asking && !picking && !skilling && !mcping && !moding && !questioning && !jobbing && !exiting && !computing) live.push(top, ...inputRows, rule)
    // One row, cut at the edge. The bypass sign is placed by column (CHA), not padded, and ends 2 columns short of the
    // rule: padded to the full width, Terminal.app showed an empty row under the status line (2026-12-15).
    const running = bgItems().filter(busyItem).length
    const sign = [running ? backgroundSign(running) : '', danger ? bypassSign(danger) : ''].filter(Boolean).join('   ')
    const statusRow = wrap(` ${state}${status ? `${styleText('dim', ' · ')}${status}` : ''}`, sign ? w - cells(sign) - 4 : w)[0]
    live.push(sign ? `${statusRow}\x1b[K\x1b[${w - 2 - cells(sign) + 1}G${sign}` : statusRow) // K: clear what the jump skips

    const space = Math.max(0, h - live.length)
    scroll = Math.min(scroll, Math.max(0, body.length - space))
    const end = body.length - scroll
    const first = Math.max(0, end - space)
    const view = body.slice(first, end)
    while (view.length < space) view.push('')
    const at = [...view, ...live].map((_, s) => (s >= space ? body.length + s - space : first + s < end ? first + s : -1))
    rendered = { rows: [...body, ...live], cont: [...cont, ...live.map(() => false)], src, at, last: end > first ? end - 1 : -1, space, input: { row: body.length + inputTop, n: inputRows.length } }

    // Cursor (1-based) at the end of the input before it, wrapped the same way as the input itself.
    const before = boxRows(input.slice(0, cursor), w)
    let row = space + inputTop + before.length
    const col = cells(before.at(-1)!) + 1
    const [a, b] = sel ? ordered(sel.a, sel.b) : []
    const mark = (r: string, s: number) => {
      const i = at[s]
      if (!a || !b || i < a.row || i > b.row) return r
      return highlight(r, i === a.row ? a.col : 0, i === b.row ? b.col + 1 : Infinity)
    }
    const screen = [...view, ...live].slice(0, h).map((r, s) => mark(r, s) + '\x1b[0m\x1b[K').join('\r\n')
    out.write(`\x1b[?2026h\x1b[?25l\x1b[H${screen}\x1b[${row};${col}H${guarding || asking || picking || skilling || mcping || moding || questioning || jobbing || exiting || computing ? '' : '\x1b[?25h'}\x1b[?2026l`) // ?2026: drawn as one frame
  }

  // claude: the text is the main model's reply (markdown, styled line by line); anything else is Ryosanki's own and ends a
  // code block.
  // Everything written to the conversation also goes to the recorder (main.ts saves it in ryosanki.db), so a resumed
  // session shows exactly what was there (2026-12-15).
  let record: ((text: string, claude: boolean) => void) | undefined
  function write(text: string, claude = false) {
    record?.(text, claude)
    const parts = (pending + text).split('\n')
    pending = parts.pop()!
    for (const [i, p] of parts.entries()) {
      const asMd = claude || (i === 0 && pendingMd)
      if (!asMd) md = markdown()
      if (!asMd && p.includes('\x1b]ryosanki-paste;')) marks.set(lines.length, p)
      const line = asMd ? md.line(p) : unmarked(p)
      if (line !== null) lines.push(line)
    }
    pendingMd = !!pending && (claude || (!parts.length && pendingMd))
    drawSoon()
  }
  // Writes in the same moment share one frame: a resumed session replays hundreds of saved pieces, and drawing each one
  // scrolled the whole conversation past from the top (2026-12-15: 387 frames, 1.8 MB, to open a 7-turn session).
  let drawing = false
  function drawSoon() {
    if (drawing) return
    drawing = true
    setImmediate(() => ((drawing = false), render()))
  }

  const set = (s: string) => {
    editing = false
    input = s
    cursor = s.length
    selected = 0
  }

  // Enter while responding queues the message, like Claude Code (asked for 2026-12-13). Claude gets it right after
  // the next tool finishes (take); the ones still waiting when the turn ends go together as the next turn. Each
  // stays editable until then. A command (/exit) runs at once. queued: from the queue (already in the history). typed: the user's part of it, the only one echoed.
  async function submit(line: string, queued = false, typed = line) {
    if (!line) return
    const full = expand(line, pastes)
    // A queued message or one from Ryosanki wasn't in the input: what the user is typing there stays (2027-01-01, it was lost).
    if (!queued) {
      set('')
      if (full !== history.at(-1)) history.push(full)
      histAt = history.length
    }
    // A command runs at once and isn't the main model working (no 審議中 timer, no CONNECTING block: /model's picker needs
    // the idle screen); echoed like a message when idle.
    if (line.startsWith('/')) return void (busy || write(echo(line)), onSubmit(line, []))
    if (busy) return void (queue.push(line), render())
    scroll = 0
    stopped = false
    busy = true
    busySince = Date.now()
    activity.reset()
    ticker = setInterval(render, 100) // the timer ticks; redraws stay at 10 a second
    if (typed) write(echo(marked(typed, pastes)))
    try {
      await onSubmit(full, consume(line))
    } finally {
      busy = false
      clearInterval(ticker)
      render()
    }
    if (queue.some(q => !own.has(q)) || (queue.length && !stopped)) flush()
  }
  function flush() {
    const all = queue.splice(0)
    void submit(all.join('\n'), true, all.filter(q => !own.has(q)).join('\n'))
  }
  // A message's images, and its placeholders released (only its own: one in the input or the queue still needs its text).
  function consume(line: string) {
    const sent = [...line.matchAll(/\[Image #(\d+)\]/g)].map(m => images.get(+m[1])).filter(i => i !== undefined)
    for (const m of line.matchAll(/\[(?:Pasted text|Image) #(\d+)/g)) pastes.delete(+m[1]), images.delete(+m[1])
    return sent
  }
  // The waiting messages, for the main model's next step: as typed (for the transcript; Ryosanki's own isn't shown), in full, with their images.
  const take = () => queue.splice(0).map(line => ({ line, shown: own.has(line) ? '' : marked(line, pastes), full: expand(line, pastes), images: consume(line) }))
  // A message from Ryosanki itself (a background job ended, 2026-12-15): sent like one of the user's, now when idle, or with
  // the next tool while the main model works (or after a screen like /model closes, at the next turn).
  // own: these; they never go into the input (↑, Esc), and after Esc they wait for the user's next message.
  const own = new Set<string>()
  let stopped = false // the user stopped the turn
  const send = (line: string) => void (own.add(line), busy || asking || picking || skilling || mcping || moding || questioning || jobbing || exiting || computing ? (queue.push(line), render()) : submit(line, true, ''))
  // ↑: the last waiting message back into the input (above what's being typed), to edit or clear.
  const unqueue = () => {
    const i = queue.findLastIndex(q => !own.has(q))
    return i >= 0 && (set([...queue.splice(i, 1), input].filter(Boolean).join('\n')), (editing = true))
  }
  // Esc / Ctrl+C while responding: stop, and every waiting message goes back into the input instead of being sent.
  function stop() {
    const typed = queue.filter(q => !own.has(q))
    if (typed.length) set([...typed, input].filter(Boolean).join('\n'))
    queue.splice(0, Infinity, ...queue.filter(q => own.has(q)))
    stopped = true
    interrupt()
    render()
  }

  // Alternate screen + mouse reporting with drags (SGR), like Claude Code. On exit the terminal comes back
  // exactly as it was before Ryosanki started, and the farewell is printed there.
  // Ryosanki draws and copies the selection itself (the terminal's own needs ⌘R in Terminal, ⌥ in iTerm2).
  out.write('\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?2004h')
  // closed: after this nothing draws (a late render, e.g. the chat saved on exit, drew Ryosanki over the terminal again)
  process.on('exit', () => (closed = true) && out.write(`\x1b[?2004l\x1b[?1002l\x1b[?1006l\x1b[?1049l\x1b[?25h${farewell().replaceAll('\n', '\r\n')}`))

  function notify(text: string, ms = NOTICE_MS) {
    notice = text
    clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => ((notice = ''), render()), ms)
    render()
  }

  // The row and cell under the mouse (1-based column x, row y). Blank space above the input counts as the
  // end of the conversation's last row.
  function point(x: number, y: number): Point | undefined {
    const i = rendered.at[y - 1]
    if (i === undefined) return
    if (i >= 0) return { row: i, col: x - 1 }
    return rendered.last >= 0 ? { row: rendered.last, col: Infinity } : undefined
  }

  // While a drag rests on the top row, or below the conversation when it's scrolled up, scroll a row
  // every 50 ms and move the selection's end with it (the terminal sends no events while the mouse rests).
  function edgeScroll() {
    const step = () => (mouseAt.y <= 1 ? 1 : scroll > 0 && mouseAt.y > rendered.space ? -1 : 0)
    if (!step()) return void ((edgeTimer = clearInterval(edgeTimer) as undefined))
    edgeTimer ??= setInterval(() => {
      const before = scroll
      scroll = Math.max(0, scroll + step())
      render() // clamps the scroll at the top
      if (scroll === before || !sel) return void ((edgeTimer = clearInterval(edgeTimer) as undefined))
      const top = mouseAt.y <= 1
      sel.b = { row: top ? rendered.at[0] : rendered.last, col: top ? mouseAt.x - 1 : Infinity }
      render()
    }, 50)
  }

  // A click on a pasted text's placeholder shows the text in its place; a click on the shown text hides it again.
  function reveal(p: Point) {
    const i = rendered.src[p.row]
    if (i === undefined || !marks.has(i)) return false
    if (revealing.has(i)) return revealing.delete(i)
    const row = stripVTControlCharacters(rendered.rows[p.row])
    const on = [...row.matchAll(PILL)].some(m => (at => p.col >= at && p.col < at + m[0].length)(cells(row.slice(0, m.index))))
    return on && !!revealing.add(i)
  }
  // Like Claude Code: drag to select, double-click a word, triple-click a line; release copies. A click
  // without a drag clears the selection.
  function mouse(button: number, x: number, y: number, release: boolean) {
    const p = point(x, y)
    if (release) {
      edgeTimer = clearInterval(edgeTimer) as undefined
      if (!dragging || !sel) return
      dragging = false
      const empty = clicks === 1 && sel.a.row === sel.b.row && sel.a.col === sel.b.col
      if (empty && reveal(sel.a)) return void ((sel = undefined), render())
      const text = empty ? '' : selectedText(rendered.rows, rendered.cont, sel.a, sel.b)
      if (!text) return void ((sel = undefined), render())
      copy(text)
      return notify(telemetry([['CLIPBOARD', 'COPIED'], ['CHARS', [...text].length]])) // design N3, like CLIPBOARD:IMAGE
    }
    if (button === 0 && scroll > 0 && rendered.input.n && rendered.at[y - 1] === rendered.input.row - 1) {
      scroll = 0 // a click on the input's top rule while scrolled up: back to the bottom
      return render()
    }
    if (button === 0) {
      const now = Date.now()
      clicks = now - lastClick.t < 400 && x === lastClick.x && y === lastClick.y ? (clicks % 3) + 1 : 1
      lastClick = { t: now, x, y }
      if (!p) return
      // A click in the input box puts the cursor there, like Claude Code (2026-12-17, asked); a drag still selects.
      const { row, n } = rendered.input
      if (clicks === 1 && p.row >= row && p.row < row + n) (cursor = inputSpan(input, width(), { row: p.row - row, col: p.col }, { row: p.row - row, col: p.col })[0]), (selected = 0)
      sel = clicks === 2 ? wordAt(rendered.rows, rendered.cont, p) : clicks === 3 ? lineAt(rendered.cont, p.row) : { a: p, b: p }
      dragging = !!sel
    } else if (button === 32 && dragging && sel) {
      mouseAt = { x, y }
      edgeScroll()
      if (!p || edgeTimer) return render()
      sel.b = p
    } else return
    render()
  }
  // /exit or Ctrl+C twice: with jobs running, ask first (E-A); otherwise exit at once.
  const close = () => {
    if (exiting) return
    if (!bgItems().some(busyItem)) return process.exit(0)
    exitArmed = false
    exiting = { at: 0 }
    scroll = 0
    render()
  }
  // The choice leaves its 決定 line (saved, so a resumed session shows how Ryosanki was left), then exits or stays.
  function exitDone(i: number) {
    const run = bgItems().filter(busyItem)
    const jobsN = run.filter(b => b.kind === 'job').length
    const them = counted(jobsN, run.length - jobsN)
    exiting = undefined
    if (i === 0) return void (write(`${orangeDim('決定')} ${onError(' 停止 ')} ${styleText('dim', `${them} stopped · Ryosanki exited`)}\n\n`), process.exit(0))
    if (i === 1) return void (leaveJobs(process.cwd()), write(`${orangeDim('決定')} ${onGreen(' 放置 ')} ${styleText('dim', `${[jobsN && `${counted(jobsN, 0)} left running · output in ~/.ryosanki/jobs/`, jobsN < run.length && `${counted(0, run.length - jobsN)} stopped`].filter(Boolean).join(' · ')} · Ryosanki exited`)}\n\n`), process.exit(0))
    write(`${orangeDim('決定')} ${styleText('dim', ' 残留 ')} ${styleText('dim', `stayed · ${them} still running`)}\n\n`)
    render()
    next()
  }

  function ctrlC() {
    if (asking) return answer({ ok: false })
    if (questioning) return cancelQuestions()
    if (exiting) return exitDone(2) // no to all: stay
    if (picking) return pickDone(false)
    if (skilling) return skillsDone()
    if (moding?.form?.busy) return moding.form.stop?.abort()
    if (mcping && !moding) return mcping.cancel?.(), mcpDone()
    if (computing) return computerDone()
    if (moding) return modeDone(undefined), moding && modeDone(undefined) // no to all: the list behind a box too
    if (jobbing) return jobsDone()
    if (input) return set(''), (histAt = history.length), render() // first clears the input, even while responding
    if (busy) return stop()
    if (exitArmed) return close()
    exitArmed = true
    clearTimeout(exitTimer)
    exitTimer = setTimeout(() => ((exitArmed = false), render()), 2000)
    render()
  }

  // Ctrl+V: an image goes in as [Image #n] (sent with the message), text like any paste.
  async function pasteClipboard() {
    const image = await clipboardImage()
    if (image) {
      images.set(++pasteCount, image)
      insert(`[Image #${pasteCount}]`)
      return render()
    }
    const text = await clipboardText()
    if (text) return paste(text)
    notify(`${orange('CLIPBOARD:')}${red('EMPTY')}`)
  }

  // ↑ older, ↓ newer; past the newest is the message that was being written.
  function browse(dir: -1 | 1) {
    const next = histAt + dir
    if (next < 0 || next > history.length) return
    if (histAt === history.length) draft = input
    histAt = next
    set(histAt === history.length ? draft : history[histAt])
  }

  function insert(text: string) {
    input = input.slice(0, cursor) + text + input.slice(cursor)
    cursor += text.length
    selected = 0
  }

  // Pasted text goes in as typed (newlines included), a long or multi-line paste as a placeholder.
  function paste(text: string) {
    if (moding?.secret) return (moding.secret.text += text.trim()), render()
    if (moding?.form) return void (moding.form.busy || (typeInForm(moding.form, text.replace(/\s+/g, ' ').trim()), render()))
    text = text.replace(/\r\n?/g, '\n')
    const label = pill(pasteCount + 1, text)
    if (label) pastes.set(++pasteCount, text)
    insert(label ?? text)
    sel = undefined
    render()
  }

  // The selected part of the input, if the whole selection is inside the input box.
  function inputSelection() {
    const { row, n } = rendered.input
    if (!sel || !n) return
    const inBox = (p: Point) => p.row >= row && p.row < row + n
    if (!inBox(sel.a) || !inBox(sel.b)) return
    const [from, to] = inputSpan(input, width(), { row: sel.a.row - row, col: sel.a.col }, { row: sel.b.row - row, col: sel.b.col })
    return to > from ? ([from, to] as [number, number]) : undefined
  }

  // Mouse reports are taken out of the input before key parsing.
  // ponytail: a mouse report split across two reads leaks as typed text; buffer it if that ever shows up
  const keys = new PassThrough()
  process.stdin.setRawMode(true)
  let pasting: string | undefined // a paste still arriving (big pastes come in several reads)
  process.stdin.on('data', (buf: Buffer) => {
    let s = buf.toString('utf8')
    while (s) {
      if (pasting !== undefined) {
        const end = s.indexOf(PASTE_END)
        if (end < 0) return void (pasting += s)
        paste(pasting + s.slice(0, end))
        pasting = undefined
        s = s.slice(end + PASTE_END.length)
      } else {
        const start = s.indexOf(PASTE_START)
        typed(start < 0 ? s : s.slice(0, start))
        if (start < 0) return
        pasting = ''
        s = s.slice(start + PASTE_START.length)
      }
    }
  })
  function typed(s: string) {
    let wheel = 0
    const rest = s.replace(MOUSE, (_, b: string, x: string, y: string, kind: string) => {
      const button = +b & ~(4 | 8 | 16) // without Shift/Alt/Ctrl
      if (button === 64) wheel += WHEEL
      else if (button === 65) wheel -= WHEEL
      else mouse(button, +x, +y, kind === 'm')
      return ''
    })
    if (wheel) {
      scroll = Math.max(0, scroll + wheel)
      render()
    }
    // Shift+Enter as kitty's CSI u or xterm's modifyOtherKeys: passed on as Esc + Enter (readline knows that one).
    if (rest) feed(keys, rest.replace(/\x1b\[13;2u|\x1b\[27;2;13~/g, '\x1b\r'))
  }
  emitKeypressEvents(keys)
  // ponytail: no bracketed paste, so a pasted newline submits; handle it when multi-line input matters
  keys.on('keypress', (str: string | undefined, key: Key = {}) => {
    const menu = commandMenu()
    // Key combinations only when the user asks for one (see DECISIONS.md). Ctrl-C works like Claude Code's
    // (asked for): it stops a reply, denies a request, clears the input, and on an empty input exits when
    // pressed twice. It's also the way out if the input misbehaves (raw mode swallows the terminal's interrupt).
    if (key.ctrl && key.name === 'c') return ctrlC()
    if (busy && sendingKeys()) return void (heldBack++, render()) // the 警告 KEYS box: the model's keys may land here
    if (key.ctrl && key.name === 'v' && !asking && !questioning) return void pasteClipboard() // asked for: paste, images too, like Claude Code
    if (key.ctrl && key.name === 'b') return moveToBackground() // asked for (2027-01-01), like Claude Code: the running command goes on as a job
    // Backspace or Delete on a selection inside the input box deletes the selected text, like Claude Code.
    const cut = !asking && !questioning && sel && (key.name === 'backspace' || key.name === 'delete') ? inputSelection() : undefined
    sel = undefined // typing clears the selection, as in Claude Code
    if (cut) {
      input = input.slice(0, cut[0]) + input.slice(cut[1])
      cursor = cut[0]
      return render()
    }
    if (computing) {
      const c = computing
      const rows = c.view().rows
      c.note = undefined
      if (c.access) {
        const ax = c.access
        if (key.name === 'up' || key.name === 'down') ax.at = (ax.at + (key.name === 'up' ? ACCESS.length - 1 : 1)) % ACCESS.length
        else if (key.name === 'return') (c.note = c.act(ax.key, ax.at)), (c.access = undefined), (c.at = Math.min(c.at, c.view().rows.length - 1))
        else if (key.name === 'escape') c.access = undefined
        return render()
      }
      const r = rows[c.at]
      if (key.name === 'up' || key.name === 'down') c.at = (c.at + (key.name === 'up' ? rows.length - 1 : 1)) % rows.length
      else if (key.name === 'escape') return computerDone()
      else if (str === ' ' && r) c.note = c.act(r.key, 'toggle')
      else if (key.name === 'return' && r) r.access !== undefined ? (c.access = { key: r.key, name: r.key, at: r.access, current: r.access }) : (c.note = c.act(r.key, 'enter'))
      return render()
    }
    if (moding) {
      const md = moding
      if (md.secret) {
        if (key.name === 'return') return modeDone(0)
        if (key.name === 'escape') return modeDone(undefined)
        if (key.name === 'backspace') md.secret.text = md.secret.text.slice(0, -1)
        else if (printable(str, key)) md.secret.text += str.trim()
        return render()
      }
      if (md.form) {
        const f = md.form
        if (key.name === 'escape') return f.busy ? f.stop?.abort() : modeDone(undefined)
        if (f.busy) return
        if (key.name === 'return') return void nextField(md, f)
        if (key.name === 'up') f.at = Math.max(0, f.at - 1)
        else if (key.name === 'backspace') typeInForm(f, '', true)
        else if (printable(str, key)) typeInForm(f, str)
        return render()
      }
      if (md.keys?.press(printable(str, key) ? str.toLowerCase() : '', key.name ?? '')) md.at = 0 // another view, from its top
      else if (md.table && (key.name === 'up' || key.name === 'down')) md.at += key.name === 'up' ? -1 : 1 // kept inside by render
      else if (key.name === 'up' || key.name === 'down') md.at = (md.at + (key.name === 'up' ? md.rows.length - 1 : 1)) % md.rows.length
      else if (md.on && md.rows[md.at].value === undefined && (str === ' ' || key.name === 'left' || key.name === 'right')) md.on[md.at] = !md.on[md.at]
      else if (key.name === 'return') return modeDone(md.at)
      else if (key.name === 'escape') return modeDone(undefined)
      return render()
    }
    if (questioning) {
      const qz = questioning
      const q = qz.qs[qz.i]
      const st = qz.each[qz.i]
      const n = q.options.length + 2 // the options, your own answer, 協議 let's talk first
      const own = st.at === q.options.length
      const talk = st.at === q.options.length + 1
      if (qz.noting) {
        // the note line: typing goes into it until Enter (keep) or Esc (clear)
        if (key.name === 'return') qz.noting = false
        else if (key.name === 'escape') (st.note = ''), (qz.noting = false)
        else if (key.name === 'backspace') st.note = st.note.slice(0, -1)
        else if (printable(str, key)) st.note += str
        return render()
      }
      if (key.name === 'up' || key.name === 'down') st.at = (st.at + (key.name === 'up' ? n - 1 : 1)) % n
      else if ((key.name === 'left' || key.name === 'right') && qz.qs.length > 1) qz.i = (qz.i + (key.name === 'left' ? qz.qs.length - 1 : 1)) % qz.qs.length
      else if (key.name === 'return' && talk) {
        // Ends every question; what was typed as an own answer goes along as the start of the talk.
        qz.answers = qz.answers.map((a, j) => (j === qz.i ? { picked: [], talk: true, ...(st.typed.trim() && { text: st.typed.trim() }) } : a))
        return finish()
      } else if (key.name === 'return') {
        const checked = q.multiSelect ? [...st.checked].sort((a, b) => a - b).map(c => q.options[c].label) : []
        const typed = own ? st.typed.trim() : ''
        if (own && !typed && !checked.length) return render() // nothing to send yet
        const picked = own || checked.length ? checked : [q.options[st.at].label]
        return answered({ picked, ...(typed && { text: typed }), ...(st.note.trim() && { note: st.note.trim() }) })
      } else if (key.name === 'escape') return cancelQuestions()
      else if (own && key.name === 'backspace') st.typed = st.typed.slice(0, -1)
      else if (!own && !talk && str === 'n') qz.noting = true
      else if (!own && !talk && q.multiSelect && str === ' ') void (st.checked.has(st.at) ? st.checked.delete(st.at) : st.checked.add(st.at))
      else if (printable(str, key)) (st.at = q.options.length), (st.typed += str) // typing answers in your own words
      return render()
    }
    if (mcping) {
      const m = mcping
      if (m.working) return void (key.name === 'escape' && m.cancel?.()) // signing in: Esc cancels it; connecting: wait
      const n = m.viewing !== undefined ? m.rows[m.viewing].tools.length : m.rows.length
      if ((key.name === 'up' || key.name === 'down') && n) m.at = (m.at + (key.name === 'up' ? n - 1 : 1)) % n
      else if (key.name === 'escape' && m.viewing !== undefined) (m.at = m.viewing), (m.viewing = undefined)
      else if (key.name === 'escape') return mcpDone()
      else if (m.viewing === undefined && (str === ' ' || key.name === 'return') && m.rows[m.at]) {
        const r = m.rows[m.at]
        const what = str === ' ' ? 'toggle' : 'enter'
        if (r.key.startsWith('+') && what === 'toggle') return render()
        if (!m.look && what === 'enter' && /CONNECTED /.test(r.cols) && !/PASTE TOKEN/.test(r.cols)) return (m.viewing = m.at), (m.at = 0), render()
        m.working = m.look ? 'one moment… · esc to cancel' : r.key === ADD ? 'adding a server: answer the questions…' : what === 'toggle' ? `${r.on ? 'turning off' : 'connecting'} ${r.key}…` : /PASTE TOKEN/.test(r.cols) ? `saving ${r.key}'s token from the clipboard…` : /NEEDS AUTH/.test(r.cols) ? `signing in to ${r.key}: finish in the browser (3 min) · esc to cancel` : `connecting ${r.key}…`
        void m.act(r.key, what).then(rows => {
          if (mcping !== m) return
          m.rows = rows
          m.at = m.look && r.key.startsWith('+') && !rows.some(x => x.key === r.key) ? 0 : Math.min(m.at, rows.length - 1) // what it added replaced the row: from the top
          m.working = undefined
          render()
        })
      }
      return render()
    }
    if (skilling) {
      const k = skilling
      const list = skillList(k)
      if ((key.name === 'up' || key.name === 'down') && list.length) k.at = (k.at + (key.name === 'up' ? list.length - 1 : 1)) % list.length
      else if (str === ' ') {
        const r = k.rows[list[k.at]]
        if (r && !r.locked) r.on = !r.on
      } else if (key.name === 'return' || (key.name === 'escape' && !k.search)) return skillsDone()
      else if (key.name === 'escape') (k.search = ''), (k.at = 0)
      else if (key.name === 'backspace') (k.search = k.search.slice(0, -1)), (k.at = 0)
      else if (printable(str, key)) (k.search += str), (k.at = 0)
      return render()
    }
    if (picking) {
      const p = picking
      const r = p.rows[p.row]
      const o = r.options[r.at]
      if (key.name === 'up' || key.name === 'down') {
        // the next row that has a choice (fixed rows are only shown)
        for (let n = 1; n <= p.rows.length; n++) {
          const next = (p.row + (key.name === 'up' ? -n : n) + p.rows.length * 2) % p.rows.length
          if (p.rows[next].options.length > 1) {
            p.row = next
            break
          }
        }
      } else if (key.name === 'left' || key.name === 'right') r.at = (r.at + (key.name === 'left' ? r.options.length - 1 : 1)) % r.options.length
      else if (key.name === 'tab' && o.level !== undefined) o.level = (o.level + 1) % p.names.length
      else if (key.name === 'return' || key.name === 'escape') return pickDone(true) // a change counts once made, like Claude Code: Esc closes, it doesn't undo
      return render()
    }
    if (asking) {
      const cs = choices(asking)
      const deny = cs.length - 1
      if (key.name === 'up' || key.name === 'down' || key.name === 'tab') asking.at = (asking.at + (key.name === 'up' ? cs.length - 1 : 1)) % cs.length
      else if (key.name === 'escape') answer({ ok: false })
      else if (key.name === 'return') answer(cs[asking.at] === 'deny' ? { ok: false, ...(asking.why.trim() && { why: asking.why.trim() }) } : { ok: true, ...(cs[asking.at] === 'always' && { always: true }) })
      else if (key.name === 'backspace') asking.why = asking.why.slice(0, -1)
      else if (printable(str, key)) (asking.at = deny), (asking.why += str) // typing says why (and what to do instead)
      return render()
    }
    if (exiting && !questioning) {
      if (key.name === 'up' || key.name === 'down') exiting.at = (exiting.at + (key.name === 'up' ? EXIT_CHOICES.length - 1 : 1)) % EXIT_CHOICES.length
      else if (key.name === 'return') return exitDone(exiting.at)
      else if (key.name === 'escape') return exitDone(2) // no to this one: stay
      return render()
    }
    if (jobbing && !questioning) {
      const jb = jobbing
      const all = bgItems()
      const at = Math.max(0, all.findIndex(b => b.kind === jb.sel?.kind && b.v.id === jb.sel?.id))
      const pick = (b?: BgItem) => b && { kind: b.kind, id: b.v.id }
      const v = jb.viewing && all.find(b => b.kind === jb.viewing!.kind && b.v.id === jb.viewing!.id)
      if (!v && (key.name === 'up' || key.name === 'down') && all.length) jb.sel = pick(all[(at + (key.name === 'up' ? all.length - 1 : 1)) % all.length])
      else if (!v && key.name === 'return' && all[at]) jb.viewing = pick(all[at])
      else if (v && key.name === 'left') jb.viewing = undefined
      else if (str === 'x' || str === 'X') {
        const b = v || all[at]
        if (b && busyItem(b)) b.kind === 'job' ? stopJob(b.v.id) : stopTask(b.v.id)
      } else if (key.name === 'escape' || key.name === 'return') return jobsDone()
      return render()
    }
    if (busy && key.name === 'escape') return stop()
    // A new line, like Claude Code: Shift+Enter (terminals that report it, or set up to send Esc + Enter),
    // Option+Enter (Option as Meta), or a backslash typed right before Enter.
    if (key.name === 'return' && (key.shift || key.meta || input.slice(0, cursor).endsWith('\\'))) {
      if (!key.shift && !key.meta) (input = input.slice(0, cursor - 1) + input.slice(cursor)), cursor--
      insert('\n')
      return render()
    }
    if (key.name === 'return') return void submit(menu.length ? menu[selected].name : input.trim())

    if (menu.length && key.name === 'up') selected = (selected + menu.length - 1) % menu.length
    else if (menu.length && key.name === 'down') selected = (selected + 1) % menu.length
    else if (key.name === 'up' || key.name === 'down') {
      const dir = key.name === 'up' ? -1 : 1
      const moved = lineMove(input, cursor, dir)
      if (moved !== undefined) cursor = moved
      else if (dir < 0 && queue.some(q => !own.has(q))) unqueue() // ↑ on the top line: edit the last waiting message
      else if (dir > 0 && !input && histAt === history.length && bgItems().some(busyItem)) openJobs() // ↓ to manage, like Claude Code: only while its sign shows (2027-01-01)
      else if (!(editing && busy && input)) browse(dir) // editing pulled-back messages: ↑ stays out of the history
    }
    else if (menu.length && key.name === 'tab') set(menu[selected].name)
    else if (key.name === 'escape') set(''), (histAt = history.length)
    else if (key.name === 'backspace') {
      if (!cursor) return // nothing before the cursor: nothing to do
      // Alt+Backspace (asked for): the word before the cursor. Backspace after a paste placeholder: all of it.
      const afterPill = PILL_END.test(input.slice(0, cursor))
      const start = key.meta || afterPill ? wordStart(input, cursor) : cursor - 1
      input = input.slice(0, start) + input.slice(cursor)
      cursor = start
    } else if (key.name === 'delete') input = input.slice(0, cursor) + input.slice(cursor + 1)
    // Alt+←/→ a word at a time, like Claude Code (terminals send it as meta + arrow, or as Esc b / Esc f).
    else if (key.meta && (key.name === 'left' || key.name === 'b')) cursor = wordStart(input, cursor)
    else if (key.meta && (key.name === 'right' || key.name === 'f')) cursor = wordEnd(input, cursor)
    else if (key.name === 'left') cursor = Math.max(0, cursor - 1)
    else if (key.name === 'right') cursor = Math.min(input.length, cursor + 1)
    else if (key.name === 'home') cursor = 0
    else if (key.name === 'end') cursor = input.length
    else if (printable(str, key)) insert(str)
    else return
    render()
  })
  out.on('resize', render)

  // Background status, redrawn at most every 100 ms (backfill can change it many times a second).
  function setStatus(text: string) {
    status = text
    statusTimer ??= setTimeout(() => {
      statusTimer = undefined
      render()
    }, 100)
  }

  // The answer stays in the transcript as the 決議 (decision): a green 承認 or red 否決 badge.
  function answer(d: Decision) {
    const a = asking!
    asking = undefined
    const what = styleText('dim', clip(`${a.name.toUpperCase()} ${a.detail.split('\n')[0]}`, 60))
    const line = d.always ? `${onGreen(' 常時 ')} always approved  ${styleText('dim', a.always ?? '')}` : d.ok ? `${onGreen(' 承認 ')} approved  ${what}` : `${onError(' 否決 ')} denied  ${d.why ? telemetry([['WHY', clip(d.why, 80)]]) : what}`
    write(`${orangeDim('決議')} ${line}\n`)
    a.done(d)
    next()
  }
  // The current question answered (undefined: skipped): on to the next one not answered yet, or finish.
  function answered(a: Answer | undefined) {
    const qz = questioning!
    qz.answers[qz.i] = a
    const next = qz.answers.findIndex(x => x === null)
    if (next < 0) return finish()
    qz.i = next
    render()
  }
  // Esc or Ctrl+C (2026-12-17, the user: "I wanted to cancel … Esc didn't cancel and ryosanki assume my blank answer"):
  // no answer goes back, every question ends, and the reply stops like Esc anywhere else in a turn; a background
  // helper's questions (from HELPER …) stop only that helper's question, the main model keeps working.
  function cancelQuestions() {
    const qz = questioning!
    qz.answers = qz.answers.map((_, j) => (j === qz.i ? { picked: [], cancel: true } : undefined))
    finish()
    if (busy && !/^HELPER /.test(qz.qs[0].from ?? '')) stop()
  }
  // Each answer stays in the transcript as 回答 HEADER:ANSWER (options' labels in caps, your own words as typed) with
  // NOTE: when there is one; unanswered questions count as skipped.
  function finish() {
    const qz = questioning!
    questioning = undefined
    const answers = qz.answers.map(a => (a === null ? undefined : a))
    const talked = answers.some(a => a?.talk) // 協議 ends the form: the questions left open weren't skipped, so no line
    if (answers.some(a => a?.cancel)) write(`${orangeDim('回答')} ${onError(' 中止 ')} ${styleText('dim', 'CANCELLED · nothing answered')}\n`)
    else for (const [j, a] of answers.entries()) {
      if (!a && talked) continue
      // R-A: every outcome a badge: green 回答 answered, blue 協議 talk first, dim 省略 skipped.
      const head = clip((qz.qs[j].header || (qz.qs.length > 1 ? `Q${j + 1}` : 'ANSWER')).toUpperCase(), 12)
      const value = !a ? 'SKIPPED' : a.talk ? `LET'S TALK FIRST${a.text ? ` · ${clip(a.text, 60)}` : ''}` : [a.picked.map(p => p.toUpperCase()).join(' + '), a.text && clip(a.text, 60)].filter(Boolean).join(' · ')
      const badge = !a ? styleText('dim', ' 省略 ') : a.talk ? onBlue(' 協議 ') : onGreen(' 回答 ')
      const pairs = telemetry([[head, value], ...(a?.note ? [['NOTE', clip(a.note, 60)] as [string, string]] : [])])
      write(`${orangeDim('回答')} ${badge} ${a ? pairs : styleText('dim', `${head}:SKIPPED`)}\n`)
    }
    qz.done(answers)
    if (!mcping) next() // a question of /mcp or /providers: that screen is still open, and what waits stays behind it
  }
  // Resolves with one answer per question (undefined: skipped).
  const choose = (qs: Question[]) =>
    new Promise<(Answer | undefined)[]>(done =>
      inTurn(() => {
        questioning = { qs, i: 0, each: qs.map(() => ({ at: 0, typed: '', checked: new Set<number>(), note: '' })), noting: false, answers: qs.map(() => null), done }
        scroll = 0
        render()
      }, { kind: '質問', from: (qs[0]?.from ?? 'MAIN').toUpperCase(), text: qs[0]?.question.split('\n')[0] ?? '' }, qs[0]?.from === 'RYOSANKI'),
    )
  // One box at a time (2026-12-15, review): a request or question that comes while another is open (a background helper
  // and the main model, two helpers) waits its turn; before, it replaced the open one, whose caller then waited forever.
  // And behind an open screen (2026-12-17, the user: "add it to a queue so if you open something, a request from ai won't
  // change your box"): a / screen, the jobs panel or the exit box stays until you close it. own: Ryosanki's own question from
  // inside a screen (/mcp's + ADD SERVER), which opens over it as before.
  // what: the waiting box for the W-B row above a screen (kind 提訴 or 質問, who asks, its first line).
  type Waiting = { kind: '提訴' | '質問'; from: string; text: string }
  const boxes: { open: () => void; what: Waiting }[] = []
  const screenOpen = () => !!(picking || skilling || mcping || moding || jobbing || exiting || computing)
  const inTurn = (open: () => void, what: Waiting, own = false) => (asking || questioning || (screenOpen() && !own) ? boxes.push({ open, what }) : open())
  // The open screen, as the W-B row names it.
  const screenName = () => (picking ? '/model' : skilling ? '/skills' : mcping ? (mcping.look?.name ?? '/mcp') : moding ? (moding.table ? '/stats' : moding.on ? '/settings' : '/permissions') : computing ? '/computer' : jobbing ? 'the jobs panel' : 'the exit box')
  // A box or screen closed: the next waiting box, or a message Ryosanki itself held back while it was open (a helper's
  // answer, a job's end), sent now if the main model isn't working (review, 2026-12-15: it waited for the next turn).
  function next() {
    const box = boxes.shift()
    if (box) return box.open()
    if (!busy && queue.length && !(asking || picking || skilling || mcping || moding || questioning || jobbing || exiting || computing)) flush()
  }
  function pickDone(ok: boolean) {
    const p = picking!
    picking = undefined
    render()
    p.done(ok ? { at: p.rows.map(r => r.at), levels: p.rows.map(r => r.options.map(o => o.level)) } : undefined)
    next()
  }
  function modeDone(i?: number) {
    const md = moding!
    moding = undefined
    md.done(i)
    if (moding) return // back to the list: still this screen
    render()
    if (!mcping) next() // a box of /providers: that screen is still open
  }
  // A radio list (/permissions): resolves with the picked row, or undefined when kept (Esc).
  // saved: rows under the modes, each removed like an app in /computer (Enter, then 削除 REMOVE), which counts at once.
  const pickMode = (title: string, rows: Row[], current: number, saved?: Saved) =>
    new Promise<number | undefined>(done => {
      const list = (at: number) => {
        const all = [...rows, ...(saved?.rows() ?? [])]
        moding = { title, rows: all, at: Math.min(at, all.length - 1), current, done: i => (i === undefined || i < rows.length ? done(i) : box(i, all[i].label)) }
        render()
      }
      const box = (at: number, label: string) => {
        moding = {
          title: `${orange('権限')} ${styleText('bold', label)} ${styleText('dim', '·')} ${styleText('bold', 'THIS PROJECT')}`, back: true, at: 0, current: 0,
          rows: [{ label: '常時 ALWAYS APPROVE', detail: 'runs without asking' }, { label: ACCESS[3].label.trim(), detail: ACCESS[3].detail }],
          done: i => (i === 1 && saved!.remove(label), list(at)),
        }
        render()
      }
      scroll = 0
      list(Math.max(0, current)) // -1: none is in use
    })
  // A list of switches (/settings): resolves with every row's on/off when closed (Enter or Esc: a switch counts once flipped).
  // A row with a value (AUTH) is no switch: Enter on it closes the list with open set to it, to open its own boxes.
  const pickToggles = (title: string, rows: Row[], on: boolean[]) =>
    new Promise<Toggled | undefined>(done => {
      const now = [...on]
      moding = { title, rows, at: 0, current: -1, on: now, done: i => done({ on: now, entered: i !== undefined, open: i !== undefined && rows[i].value !== undefined ? i : undefined }) }
      scroll = 0
      render()
    })
  // The key box (/settings → AUTH → API KEY): resolves with what was pasted or typed ('' = Enter on nothing), undefined on Esc.
  const askSecret = (title: string, lead: string, keep?: string) =>
    new Promise<string | undefined>(done => {
      const secret = { text: '', lead, keep }
      moding = { title, rows: [], at: 0, current: -1, secret, done: i => done(i === undefined ? undefined : secret.text) }
      scroll = 0
      render()
    })
  function typeInForm(f: Form, text: string, back = false) {
    const x = f.fields[f.at]
    x.text = back ? x.text.slice(0, -1) : x.text + text
    f.fields.slice(f.at).forEach(y => (y.note = undefined)) // what came after depended on it
  }
  async function nextField(md: NonNullable<typeof moding>, f: Form) {
    const x = f.fields[f.at]
    const stop = (f.stop = new AbortController())
    f.busy = 'checking…'
    x.note = undefined
    render()
    try {
      x.note = await f.check(f.at, f.fields, stop.signal, text => ((f.busy = text), render()))
      x.bad = false
      if (f.at === f.fields.length - 1) return void ((f.busy = undefined), moding === md && modeDone(0))
      f.at++
    } catch (e) {
      if (!stop.signal.aborted) (x.note = (e as Error).message), (x.bad = true)
    }
    f.busy = undefined
    render()
  }
  // Resolves with the fields' texts once every one checks out, undefined on Esc.
  const askForm = (title: string, fields: Field[], check: Check) =>
    new Promise<string[] | undefined>(done => {
      moding = { title, rows: [], at: 0, current: -1, form: { fields, at: 0, check }, done: i => done(i === undefined ? undefined : fields.map(f => f.text.trim())) }
      scroll = 0
      render()
    })
  // What the open /mcp or /providers screen is busy with, in the state line.
  const working = (text: string) => void (mcping?.working && ((mcping.working = `${text} · esc to cancel`), render()))
  // Rows to read (/stats), ↑↓ when they don't fit. table: the rows for a width; keys: its own keys. Resolves true when closed.
  const showRows = (title: string, table: (w: number) => string[], keys: TableKeys) =>
    new Promise<boolean>(done => {
      moding = { title, rows: [], at: 0, current: -1, table, keys, done: () => done(true) }
      scroll = 0
      render()
    })
  const setDanger = (text: string) => ((danger = text), render())
  // Closes /mcp and puts text in the input, ready to send or edit (協議 in Ryosanki's own questions: talk to the main model).
  const prefill = (text: string) => {
    if (mcping) {
      const m = mcping
      mcping = undefined
      m.done(true) // closed, not piped
    }
    set(text)
    render()
    next()
  }
  // ↓ on an empty input with jobs: the panel, redrawn each second for the running times.
  function openJobs() {
    const first = bgItems()[0]
    jobbing = first ? { sel: { kind: first.kind, id: first.v.id } } : {} // pinned, so a row added above doesn't take the selection
    scroll = 0
    jobsTimer = setInterval(render, 1000)
  }
  function jobsDone() {
    jobbing = undefined
    clearInterval(jobsTimer)
    render()
    next()
  }
  function mcpDone() {
    const m = mcping!
    mcping = undefined
    render()
    m.done(true)
    next()
  }
  function computerDone() {
    const c = computing!
    computing = undefined
    render()
    c.done()
    next()
  }
  // Resolves when closed (piped: at once, nobody to pick).
  const pickComputer = (view: () => ComputerView, act: (key: string, what: 'toggle' | 'enter' | number) => string | undefined) =>
    new Promise<boolean>(done => {
      computing = { at: 0, view, act, done: () => done(true) }
      scroll = 0
      render()
    })
  // Resolves when closed; act: what Space (toggle) and Enter (sign in, reconnect) do, returning the rows after.
  // cancel: stops a sign-in that waits for the browser (Esc, Ctrl+C).
  const pickMcp = (rows: McpRow[], act: McpAct, cancel?: () => void, look?: Look) =>
    new Promise<boolean | undefined>(done => {
      mcping = { rows, at: 0, act, cancel, look, done }
      scroll = 0
      render()
    })
  function skillsDone() {
    const k = skilling!
    skilling = undefined
    render()
    k.done(k.rows.map(r => r.on))
    next()
  }
  // Resolves with every row's on/off when closed (Space changes count, like Claude Code's). paths: where skills live.
  const pickSkills = (rows: SkillRow[], paths: string) =>
    new Promise<boolean[] | undefined>(done => {
      skilling = { rows: rows.map(r => ({ ...r })), at: 0, search: '', paths, done }
      scroll = 0
      render()
    })
  // Resolves with each row's model and every option's effort when closed (Enter or Esc), undefined on Ctrl+C. names: the effort levels.
  const pickModel = (rows: Choice[], names: readonly string[]) =>
    new Promise<Picked | undefined>(done => {
      picking = { rows: rows.map(r => ({ ...r, options: r.options.map(o => ({ ...o })) })), row: Math.max(0, rows.findIndex(r => r.options.length > 1)), names, done }
      scroll = 0
      render()
    })
  // always: what 常時 would allow, as the 決議 line shows it (none: no 常時 choice, e.g. a chained shell command).
  const ask = (name: string, detail: string, always?: string, from = 'MAIN') =>
    new Promise<Decision>(done =>
      inTurn(() => {
        // Too long for the box: the whole request in the conversation first, so nothing is approved unseen.
        const w = width()
        if (`${name.toUpperCase()}  ${detail}`.split('\n').flatMap(l => wrap(l, w)).length > Math.max(4, (out.rows || 24) - 10))
          write(`${orange('●')} ${orange('提訴')} ${styleText('bold', name.toUpperCase())} ${styleText('dim', `· ${from.toUpperCase()}`)}\n${detail.split('\n').map(l => `  ${l}`).join('\n')}\n\n`)
        asking = { name, detail, always, from: from.toUpperCase(), at: 0, why: '', done }
        scroll = 0
        render()
      }, { kind: '提訴', from: from.toUpperCase(), text: `${name.toUpperCase()} ${detail.split('\n')[0]}` }),
    )

  const checkClipboard = async () => {
    const has = await hasClipboardImage()
    if (has === imageInClipboard) return
    imageInClipboard = has
    // A new image in the clipboard: said for 3× as long as a short confirmation, then gone (it stayed for good before,
    // 2026-12-15, asked). Ctrl+V pastes it either way.
    if (has) notify(telemetry([['CLIPBOARD', 'IMAGE'], ['CTRL+V', 'PASTE']]), NOTICE_MS * 3)
    else render()
  }
  setInterval(checkClipboard, 2000).unref()
  void checkClipboard()

  render()
  const setCorner = (text: string) => ((corner = text), render())
  const setHeader = (text: string) => ((header = text.replace(/\n$/, '').split('\n')), render()) // like write(): a final \n ends the last line
  // Shown by the next redraw (the timer redraws 10 times a second while responding). n: the live step's number.
  const setActivity = (a?: Activity, n = 1) => (a ? activity.set(a, n) : activity.reset()) // none: 接続中 CONNECTING until the main model answers
  return { write, recorder: (f: typeof record) => void (record = f), prefill, status: setStatus, corner: setCorner, header: setHeader, close, ask, pickModel, pickSkills, pickMcp, pickComputer, pickMode, pickToggles, askSecret, askForm, working, showRows, danger: setDanger, choose, activity: setActivity, take, send }
}
