// /stats: what every saved turn used, added up for this session, this project and everything. Provider-neutral: a model
// is whatever id was saved with the turn, and a price is shown only where one was recorded.
import { styleText } from 'node:util'
import type { ModelTokens, Usage } from './context.ts'
import { cells, clip, kn, orange, runtime, wordWrap } from './ui.ts'

// background: the background helpers the turn started (their tokens are saved with it since usage.open is).
export type UsedTurn = { session: string; project: string; usage?: Usage; background: number }
export type Tally = { messages: number; tokens: number; cached: number; cacheable: number; ms: number; cost: number; models: Map<string, number>; jobs: Map<string, number>; more: { tokens: boolean; time: boolean; cost: boolean } }
const UNKNOWN = '' // the model or job of tokens saved before they were recorded per model

// A turn's background helpers can end before the turn is saved, during a later one, or be cut off by Ryosanki's exit:
// what they used waits here until the turn is saved, then goes to its record through add.
export function backgroundUse(add: (models: ModelTokens[], open: number) => void) {
  const b = {
    open: 0, models: [] as ModelTokens[], saved: false,
    note(models?: ModelTokens[]) { // none: a helper began
      if (b.saved) return add(models ?? [], models ? -1 : 1)
      b.open += models ? -1 : 1
      b.models.push(...(models ?? []))
    },
  }
  return b
}

// more: part of that number wasn't saved (or isn't in yet), so it's a lower bound. A price is whole when every call of a
// finished turn has one; turns from before the price per call have only a total, which left out the ops helpers.
export function tally(turns: UsedTurn[]): Tally {
  const t: Tally = { messages: turns.length, tokens: 0, cached: 0, cacheable: 0, ms: 0, cost: 0, models: new Map(), jobs: new Map(), more: { tokens: false, time: false, cost: false } }
  const add = (m: Pick<ModelTokens, 'role' | 'model' | 'input' | 'output'>, cached?: number) => {
    const n = m.input + m.output
    if (!n) return
    t.tokens += n
    t.models.set(m.model, (t.models.get(m.model) ?? 0) + n)
    t.jobs.set(m.role, (t.jobs.get(m.role) ?? 0) + n)
    if (cached !== undefined) (t.cached += cached), (t.cacheable += n)
  }
  for (const { usage: u, background } of turns) {
    if (!u?.ms) t.more.time = true
    const models = u?.models ?? []
    const main = models.some(m => m.role === 'main' || m.role === 'sdk')
    const lost = u?.open === undefined ? background > 0 : u.open > 0
    if (!u || lost || u.partial || models.some(m => m.partial)) t.more.tokens = true
    const perCall = models.some(m => m.cost !== undefined && m.role !== 'summary') // a summary can be added to an old turn
    if (u?.cost === undefined || (!u.cost && !perCall) || lost || u.partial || !main || models.some(m => (perCall ? m.cost === undefined : m.role === 'ops'))) t.more.cost = true
    if (!u) continue
    for (const m of models) add(m, m.cached)
    // From before the per-model record: only the totals (a summary added later can be the one model listed).
    if (!main && u.input + u.output) {
      add({ role: 'main', model: UNKNOWN, input: u.input, output: u.output }, u.cached)
      if (u.helper) add({ role: UNKNOWN, model: UNKNOWN, ...u.helper })
    }
    t.ms += u.ms ?? 0
    t.cost += u.cost ?? models.reduce((n, m) => n + (m.cost ?? 0), 0) // no total: the calls whose price is known
  }
  return t
}

// The table's rows, w cells wide at most. label: a model id's name on screen.
export function statsRows(turns: UsedTurn[], session: string, project: string, label: (model: string) => string, w: number) {
  const dim = (s: string) => styleText('dim', s)
  if (!turns.length) return [dim(clip('none yet: every message to the main model is counted here', w))]
  const all = [turns.filter(t => t.session === session), turns.filter(t => t.project === project), turns].map(tally)
  const COL = w < 60 ? 9 : 12
  const by = (key: 'models' | 'jobs', name: (k: string) => string) =>
    [...all[2][key]].sort((a, b) => b[1] - a[1]).map(([k]) => [`  ${name(k)}`, all.map(t => (t[key].has(k) ? kn(t[key].get(k)!) : '–'))] as const)
  const models = by('models', m => (m === UNKNOWN ? 'MODEL NOT SAVED' : label(m)))
  const jobs = by('jobs', r => (r === UNKNOWN ? 'JOB NOT SAVED' : r.toUpperCase()))
  const lw = Math.max(0, Math.min(w - 3 * COL, Math.max(18, ...[...models, ...jobs].map(r => cells(r[0])))))
  const row = (name: string, values: readonly string[], style = (s: string) => s) => {
    const l = clip(name, lw)
    return style(l + ' '.repeat(lw - cells(l)) + values.map(v => v.padStart(COL)).join(''))
  }
  const bold = (s: string) => styleText('bold', s)
  const head = (s: string) => ['', bold(orange(s))]
  const plus = (t: Tally, what: keyof Tally['more'], n: number, text: (n: number) => string) => (n ? text(n) + (t.more[what] ? '+' : '') : '–')
  return [
    row('', ['SESSION', 'PROJECT', w < 60 ? 'ALL' : 'EVERYTHING'], dim),
    row('TOKENS', all.map(t => plus(t, 'tokens', t.tokens, kn)), bold),
    row('CACHED', all.map(t => (t.cacheable ? `${Math.round((t.cached / t.cacheable) * 100)}%` : '–'))),
    row('MESSAGES', all.map(t => `${t.messages}`)),
    row('TIME', all.map(t => plus(t, 'time', t.ms, runtime))),
    ...(models.length ? [...head('MODELS'), ...models.map(r => row(...r)), ...head('JOBS'), ...jobs.map(r => row(...r))] : []),
    '',
    row('API PRICE', all.map(t => plus(t, 'cost', t.cost, n => (n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`))), dim),
    ...(all.some(t => (t.tokens && t.more.tokens) || (t.ms && t.more.time) || (t.cost && t.more.cost)) ? wordWrap("+ at least: part of it wasn't saved (older messages, models without a price, helpers still running, or ones cut off)", w).map(dim) : []),
  ]
}
