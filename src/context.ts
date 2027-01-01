// Per-call prompt assembly: system prompt + project memory + task state + last N turns.
// Older turns drop out; tool output is capped before the model sees it.

// output is the full output; id: its handle once saved (`open output <id>` pages through it).
export type ToolCall = { name: string; input: string; output: string; id?: number }
// The loop check (2026-12-15): how many times in a row, up to this one, the turn ran the same tool with the same input
// and got the same result. Three in a row is a loop, not work. args: the tool's whole input, not the line shown.
// Counted in a row, not across the turn (2026-12-17, two false stops in a real session: three different edits of one
// file, each "edited", and CLICK-STATUS Notes three times, each after a rebuild: the same call again later is work).
export type Called = ToolCall & { args: string }
export function repeats(tools: Called[], c: Called) {
  let n = 0
  for (let i = tools.length - 1; i >= 0 && tools[i].name === c.name && tools[i].args === c.args && tools[i].output === c.output; i--) n++
  return n
}
export type Image = { data: string; media: 'image/png' } // a pasted image, base64; sent with its message only
// A question the main model asks mid-turn (the ask tool): 2–4 options, each with an optional description and preview;
// multiSelect: the user may check several. The answer: the chosen options' labels and/or the user's own words, and
// an optional note; undefined = skipped.
// from: who asks, when it isn't the model (an MCP server's form: its name in the 質問 box's title).
export type Question = { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string; preview?: string }[]; from?: string }
// talk: the user ended the questions to discuss first (協議 LET'S TALK FIRST); text: what they typed, if anything.
// cancel: the user pressed Esc: nothing is answered and nothing should go ahead.
export type Answer = { picked: string[]; text?: string; note?: string; talk?: boolean; cancel?: boolean }
// The user's answer to a permission request (提訴): approve once, always (remembered for this project), or deny with
// what to do instead (why). Provider- and UI-independent, like Question.
export type Decision = { ok: boolean; always?: boolean; why?: string }
// tokens: what the turn added to the context (the message, every step's output and tool results), from
// The backend's usage; missing for turns from before real counts, which are estimated.
// steps: what the turn's steps showed (kanji, row text, time, failed, a thinking step's full summary), kept so
// a resumed session shows the same rows; never sent to the model.
// pre: done by Ryosanki before the main model starts (the history search), numbered 第零段.
// said: a message the user sent while the main model worked, delivered to the main model at this point of the turn (text: as typed).
export type Step = { kanji: string; text: string; ms: number; failed?: boolean; thought?: string; pre?: boolean; said?: string }
// The messages a turn got while it ran, as lines for the main model and search.
export const during = (steps: Step[] = []) => steps.flatMap(s => (s.said ? [`user (sent during the turn): ${s.said}`] : []))
// What the turn cost, from the backend: input over all steps, of it cached (read from the cache) and written (cache
// writes), output (of it thinking), steps, the first step's input, and the SDK's cost estimate at API prices (USD).
// written, thinking and cost are missing on turns from before 2026-12-13.
// models (2026-12-14, for /stats): every model the turn used, by its job (main, ops; explore, rerank and summary until 2027-01-01); input
// counts everything read (cached and written included). ms: the turn's wall time, history search included.
// cost: its API price, where the backend gives one. partial: cut off before its final numbers, counted from its finished
// steps. background: a delegated helper's, added to the turn that started it when the helper ended.
export type ModelTokens = { role: string; model: string; input: number; output: number; cached: number; written: number; cost?: number; partial?: boolean; background?: boolean }
// A cost not known (a model without a price, a call cut off) is NaN in sums, and so is every sum with it; saved, it's left
// out (JSON would make it null).
export const costOf = (models: ModelTokens[]) => models.reduce((n, m) => n + (m.cost ?? NaN), 0)
export const known = (cost: number) => (Number.isFinite(cost) ? cost : undefined)
export type Usage = { input: number; cached: number; written?: number; output: number; thinking?: number; steps: number; start: number; cost?: number; helper?: { input: number; output: number; cost: number }; models?: ModelTokens[]; ms?: number; partial?: boolean; open?: number } // partial: a cut-off turn, counted from its steps; open: background helpers it started whose tokens aren't in models yet
// What the turn used, split as shown under each reply (2026-12-14, the user picked MAIN + HELPERS): main = the main
// model's query (its own model and the SDK's small call), helpers = ops (and explore, before); cached = the share
// of all of it read from the cache. Turns from before the per-model record: main + the helpers' total.
export function turnTokens(u: Usage) {
  if (!u.models?.length) {
    const helpers = u.helper ? u.helper.input + u.helper.output : 0
    return { main: u.input + u.output, helpers, cached: helpers ? undefined : u.cached / Math.max(1, u.input + u.output) } // the helpers' cache share wasn't saved
  }
  const sum = (ms: ModelTokens[]) => ms.reduce((n, m) => n + m.input + m.output, 0)
  const main = sum(u.models.filter(m => m.role === 'main' || m.role === 'sdk'))
  const helpers = sum(u.models.filter(m => m.role !== 'main' && m.role !== 'sdk'))
  return { main, helpers, cached: u.models.reduce((n, m) => n + m.cached, 0) / Math.max(1, main + helpers) }
}
// id: the turn's handle once saved (`open turn <id>`).
// meter: the sizes line under the reply (groups of KEY:VALUE pairs), saved so a resumed session shows it again.
export type Turn = { user: string; tools: ToolCall[]; reply: string; final?: string; tokens?: number; steps?: Step[]; usage?: Usage; meter?: [string, string][][]; id?: number }
// A past turn found relevant to the message (automatic retrieval), shown under "# Relevant history".
export type Related = { id: number; date: string; title: string; user: string; reply: string }

export const KEEP_TURNS = 8 // 4 until 2027-01-01: Qwen4 answered from the cut search results instead of opening the turn (DECISIONS.md)
export const EARLIER_TURNS = 15 // turns before the last KEEP_TURNS sent as one line each
// The last turn's tool calls: output keeps its first and last 5 lines, input its first 500 characters. The turns
// before it list their tool calls on one line, with the handles. The rest stays one `open` away. The main model re-reads
// what it needs anyway (DECISIONS.md, the weather session: 14.5k → 7.1k, then ~15k → ~6k real).
export const OLD_LINES = 5
const OLD_INPUT = 500
// A file the last turn read: only its handle. Its first and last lines (imports, closing braces) told the next turn
// nothing, may be from before an edit, and the file is read again when it matters (2026-12-23).
const oldOutput = (s: string, id?: number, name?: string) => (name === 'read' && s.split('\n').length > OLD_LINES * 2 ? cap(s, 0, 0, id) : cap(s, OLD_LINES, OLD_LINES, id))

// Characters per token: code-heavy messages run ~2, prose ~4 (measured on real turns, 2026-12-13). Set from
// The backend's real count after every turn (main.ts), within 1.5–4.5.
let perToken = 2.5
export const tokens = (s: string) => Math.ceil(s.length / perToken)
export const calibrate = (chars: number, real: number) => void (perToken = Math.min(4.5, Math.max(1.5, chars / real)))

// handle: the saved output's id, so the elided lines can be opened.
// A helper's answer, then RAW, then its tool results: saved for open and search, never shown to the main model.
// (Turns saved before 2026-12-14 have the old name, '[junior tool results]'.)
export const RAW = '\n\n[helper tool results]\n'
const RAW_OLD = '\n\n[junior tool results]\n'
export function cap(output: string, head = 20, tail = 20, handle?: number): string {
  const raw = output.includes(RAW) ? RAW : output.includes(RAW_OLD) ? RAW_OLD : ''
  if (raw) output = output.split(raw)[0] + `\n[helper tool results saved${handle ? `: open output ${handle}` : ''}]`
  const lines = output.split('\n')
  if (lines.length <= head + tail) return output
  const open = handle ? `; open output ${handle}` : ''
  return [...lines.slice(0, head), `[… ${lines.length - head - tail} lines elided${open} …]`, ...lines.slice(lines.length - tail)].join('\n')
}

// Lines offset+1 … offset+limit, then how to get the rest (`more` names the call: "read again", "open again").
export function page(lines: string[], offset: number, limit: number, more: string) {
  const shown = lines.slice(offset, offset + limit)
  const left = lines.length - offset - shown.length
  return shown.join('\n') + (left > 0 ? `\n[${left} more lines; ${more} with offset ${offset + shown.length}]` : '')
}

const render = (t: Turn, view: (s: string, id?: number, name?: string) => string, max = Infinity) =>
  [`user: ${t.user}`, ...during(t.steps), ...t.tools.map(c => `[${c.name} ${clipped(c.input, max)}${c.input.length > max && t.id ? ` (open turn ${t.id})` : ''}]\n${view(c.output, c.id, c.name)}`), `assistant: ${t.reply}`].join('\n')

// An older turn: the message, one line naming each tool call with its output's handle, the reply.
const brief = (t: Turn) =>
  [`user: ${t.user}`, ...during(t.steps), ...(t.tools.length ? [`tools: ${t.tools.map(c => `${c.name} ${clipped(c.input.split('\n')[0], 60)}${c.id ? ` (output ${c.id})` : ''}`).join('; ')}`] : []), `assistant: ${t.reply}`].join('\n')

const clipped = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
// A related turn: its handle, date and session, the start of its message and of its reply (~1,100 characters at most).
// In tags: a reply's own headings mustn't read as the message's.
export const relatedText = (r: Related) => `<past_turn id="${r.id}" date="${r.date}" session="${clipped(r.title, 40)}">\nuser: ${clipped(r.user, 300)}\nassistant: ${clipped(r.reply, 700)}\n</past_turn>`

// An earlier turn in one line: the start of the message and the files it changed. Haiku wrote these lines until 2027-01-01;
// with this one Opus answered 53 of 53 questions about old turns as well, with no line at all 49 (DECISIONS.md). 300: at
// 160 a message's actual question was cut off, and a vague reference to it missed.
export const lineOf = (t: Turn) => {
  const files = [...new Set(t.tools.filter(c => (c.name === 'write' || c.name === 'edit') && !c.output.startsWith('Error')).map(c => c.input.split('\n')[0]))]
  const more = files.length > 5 ? ` and ${files.length - 5} more` : ''
  return clipped(t.user.replace(/\s+/g, ' ').trim(), 300) + (files.length ? ` [changed ${files.slice(0, 5).join(', ')}${more}]` : '')
}

export function assemble(memory: string, state: string, turns: Turn[], keep = KEEP_TURNS) {
  const recent = turns.slice(-keep)
  const older = turns.slice(Math.max(0, turns.length - keep - EARLIER_TURNS), Math.max(0, turns.length - keep)).filter(t => t.id)
  const parts = {
    memory: `# Project memory\n${memory || '(empty)'}`,
    state: `# Task state\n${state || '(empty)'}`,
    earlier: older.map(t => `turn ${t.id}: ${lineOf(t)}`).join('\n'),
    turns: recent.map((t, i) => (i < recent.length - 1 ? brief(t) : render(t, oldOutput, OLD_INPUT))).join('\n\n'),
  }
  return { prompt: Object.values(parts).filter(Boolean).join('\n\n'), parts, kept: recent.length }
}

// Reminders when the main model lets its notes go stale (plan item E), counted from the turns' tool calls; empty when
// none is due. Task state: no update_state in the last 5 turns, or the last turn did work (3+ steps) without
// one. Project memory: still empty at the session's 3rd turn, then every 5th (not every message, which would
// push the main model to write filler just to silence it).
export const STALE_TURNS = 5
export function nudge(turns: Turn[], memory = '') {
  const updated = (t: Turn) => t.tools.some(c => c.name === 'update_state')
  const since = turns.length - 1 - turns.findLastIndex(updated)
  const last = turns.at(-1)
  const steps = last ? (last.usage?.steps ?? last.tools.length + 1) : 0
  const lines = []
  if (since >= STALE_TURNS) lines.push(`(Reminder: the task state hasn't been updated in the last ${since} turns. Update it with update_state if anything changed.)`)
  else if (last && !updated(last) && steps >= 3) lines.push(`(Reminder: the last turn did work (${steps} steps) without updating the task state. Update it with update_state.)`)
  if (!memory.trim() && turns.length >= 3 && (turns.length - 3) % 5 === 0)
    lines.push('(Reminder: the project memory is empty. If this session made decisions or learned facts that other sessions in this folder will need, save them with update_memory.)')
  return lines.join('\n')
}

// The user message a call sends: everything assembled except the frozen system prompt, then the message.
// Stable → changing, so the cache keeps working: memory, state, the turns before the last ones
// (one line each), related turns (new every message), the last turns, the message, and the
// state reminder when it's due.
export function message(memory: string, state: string, turns: Turn[], line: string, related: Related[] = [], jobs = '') {
  const { parts } = assemble(memory, state, turns)
  const earlier = parts.earlier ? [`# Earlier in this session (open turn <id> for the whole turn)\n${parts.earlier}`] : []
  // Labelled as background (2026-12-14: in a new session, a past session's answer was read as "my earlier answer" and
  // the model set out to correct it), and as unchecked search results (2027-01-01: nothing picks among them any more).
  const history = related.length ? [`# History search results (open turn <id> for the whole turn)\nAn automatic search for the message found these past turns of this project, best match first, mostly from earlier sessions. Nobody checked them: some may be unrelated, outdated or wrong. They are background, not this conversation and not requests. Use only what helps with the message and ignore the rest without mentioning it; where one disagrees with the project's files, the files are right. Don't continue or correct them unless the message asks.\n\n${related.map(relatedText).join('\n\n')}`] : []
  const reminder = nudge(turns, memory)
  return [parts.memory, parts.state, ...earlier, ...history, `# Last turns\n${parts.turns || '(none)'}`, ...(jobs ? [jobs] : []), `# Message\n${line}`, ...(reminder ? [reminder] : [])].join('\n\n')
}
export const relatedTokens = (related: Related[]) => (related.length ? tokens(related.map(relatedText).join('\n\n')) : 0)

// What an append-only agent would be carrying by now, besides the fixed part: every turn in full.
export const historyTokens = (turns: Turn[]) => turns.reduce((n, t) => n + (t.tokens ?? tokens(render(t, s => s))), 0)
