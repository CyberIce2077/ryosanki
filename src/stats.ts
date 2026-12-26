// /stats: what every saved turn used, by model and role, for a time and for everything, this project or this session. Provider-neutral: a model
// is whatever id was saved with the turn. No prices on screen (the user, 2026-12-26); they're still saved with the turns.
import { styleText } from 'node:util'
import type { ModelTokens, Usage } from './context.ts'
import { cells, clip, kn, orange, orangeDim, runtime, telemetry, wordWrap } from './ui.ts'

// background: the background helpers the turn started (their tokens are saved with it since usage.open is).
export type UsedTurn = { session: string; project: string; usage?: Usage; background: number; at: string }
// from: the input whose cached part is known (older helpers' wasn't saved), what the CACHED share is counted on.
export type Sum = { input: number; output: number; cached: number; from: number }
// uses: model → role → tokens; days: a local date → tokens.
export type Tally = { messages: number; sessions: number; all: Sum; ms: number; uses: Map<string, Map<string, Sum>>; days: Map<string, number>; more: { tokens: boolean; time: boolean } }
const UNKNOWN = '' // the model or role of tokens saved before they were recorded per model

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

const NONE = (): Sum => ({ input: 0, output: 0, cached: 0, from: 0 })
const size = (s: Sum) => s.input + s.output

// more: part of that number wasn't saved (or isn't in yet), so it's a lower bound.
export function tally(turns: UsedTurn[]): Tally {
  const t: Tally = { messages: turns.length, sessions: new Set(turns.map(x => x.session)).size, all: NONE(), ms: 0, uses: new Map(), days: new Map(), more: { tokens: false, time: false } }
  for (const { usage: u, background, at } of turns) {
    if (!u?.ms) t.more.time = true
    const models = u?.models ?? []
    const main = models.some(m => m.role === 'main' || m.role === 'sdk')
    const lost = u?.open === undefined ? background > 0 : u.open > 0
    if (!u || lost || u.partial || models.some(m => m.partial)) t.more.tokens = true
    const add = (role: string, model: string, m: { input: number; output: number; cached?: number }) => {
      if (!(m.input + m.output)) return
      const roles = t.uses.get(model) ?? new Map<string, Sum>()
      t.uses.set(model, roles)
      const own = roles.get(role) ?? NONE()
      roles.set(role, own)
      for (const s of [own, t.all]) (s.input += m.input), (s.output += m.output), m.cached === undefined || ((s.cached += m.cached), (s.from += m.input))
      t.days.set(dayOf(new Date(at)), (t.days.get(dayOf(new Date(at))) ?? 0) + m.input + m.output)
    }
    if (!u) continue
    for (const m of models) add(m.role, m.model, m)
    // From before the per-model record: only the totals (a summary added later can be the one model listed).
    if (!main) {
      add('main', UNKNOWN, { input: u.input, output: u.output, cached: u.cached })
      if (u.helper) add(UNKNOWN, UNKNOWN, { input: u.helper.input, output: u.helper.output })
    }
    t.ms += u.ms ?? 0
  }
  return t
}

// The screen (S-A D-A M-A, picked 2026-12-26 from docs/stats-drafts.ts): three tabs, each for a time and a scope.
export const TABS = ['OVERVIEW', 'MODELS', 'ROLES']
export const TIMES = ['ALL TIME', '30 DAYS', '7 DAYS', 'TODAY']
export const SCOPES = ['EVERYTHING', 'THIS PROJECT', 'THIS SESSION']
export type View = { tab: number; time: number; scope: number }
const dayOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const back = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 12)

export function inView(turns: UsedTurn[], v: View, session: string, project: string, now = new Date()) {
  const first = v.time ? dayOf(back(now, [0, 29, 6, 0][v.time])) : ''
  return turns.filter(t => (v.scope === 0 || (v.scope === 1 ? t.project === project : t.session === session)) && dayOf(new Date(t.at)) >= first)
}

const dim = (s: string) => styleText('dim', s)
const bold = (s: string) => styleText('bold', s)
const roleName = (r: string) => (r === UNKNOWN ? 'NOT SAVED' : r === 'sdk' ? 'OTHER' : r.toUpperCase())
const total = (list: Iterable<Sum>) => [...list].reduce((n, s) => ({ input: n.input + s.input, output: n.output + s.output, cached: n.cached + s.cached, from: n.from + s.from }), NONE())
const share = (s: Sum, all: Sum) => { const p = (size(s) / size(all)) * 100; return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%` }
const cache = (s: Sum) => (s.from ? `${Math.round((s.cached / s.from) * 100)}%` : '–')
type Group = { name: string; sum: Sum; parts: { name: string; sum: Sum }[] }

// Every model with the roles it did (or every role with its models), most tokens first.
function groups(t: Tally, by: 'models' | 'roles', label: (model: string) => string): Group[] {
  const g = new Map<string, Map<string, Sum[]>>()
  for (const [model, roles] of t.uses) for (const [role, s] of roles) {
    const m = model === UNKNOWN ? 'NOT SAVED' : label(model)
    const [a, b] = by === 'models' ? [m, roleName(role)] : [roleName(role), m]
    const parts = g.get(a) ?? new Map<string, Sum[]>()
    g.set(a, parts)
    parts.set(b, [...(parts.get(b) ?? []), s])
  }
  const most = <T extends { sum: Sum }>(list: T[]) => list.sort((a, b) => size(b.sum) - size(a.sum))
  return most([...g].map(([name, parts]) => ({ name, sum: total([...parts.values()].flat()), parts: most([...parts].map(([name, s]) => ({ name, sum: total(s) }))) })))
}

// The tree of a MODELS or ROLES tab. A narrow window loses the bars first, then READ and WROTE.
function tree(t: Tally, by: 'models' | 'roles', label: (model: string) => string, w: number) {
  const list = groups(t, by, label)
  const wide = w >= 62
  const nums = (s: Sum) => [[kn(size(s)), 9], [share(s, t.all), 7], ...(wide ? [[kn(s.input), 9], [kn(s.output), 8]] : []), [cache(s), 8]] as [string, number][]
  const right = (v: [string, number][]) => v.map(([x, n]) => x.padStart(n)).join('')
  const numbers = wide ? 41 : 24
  const nw = Math.max(8, Math.min(Math.max(20, ...list.flatMap(g => [cells(g.name), ...g.parts.map(p => cells(p.name) + 3)])) + 1, 30, w - numbers))
  const bw = w - nw - numbers >= 8 ? Math.min(24, w - nw - numbers) : 0
  const name = (s: string, n = nw) => { const c = clip(s, n - 1); return c + ' '.repeat(n - cells(c)) }
  const bar = (part: number) => { const n = Math.max(1, Math.round(part * bw)); return bw ? orange('▰'.repeat(n)) + orangeDim('▱'.repeat(bw - n)) : '' }
  const heads = right([['TOKENS', 9], ['SHARE', 7], ...(wide ? [['READ', 9], ['WROTE', 8]] : []), ['CACHED', 8]] as [string, number][])
  return [
    bold(orange(name(by.toUpperCase()))) + ' '.repeat(bw) + dim(heads),
    ...list.flatMap((g, i) => [
      ...(i ? [''] : []),
      bold(name(g.name)) + bar(size(g.sum) / size(t.all)) + bold(right(nums(g.sum))),
      ...g.parts.map((p, j) => `${dim(j === g.parts.length - 1 ? ' └ ' : ' ├ ')}${name(p.name, nw - 3)}${' '.repeat(bw)}${dim(right(nums(p.sum)))}`),
    ]),
    '', ...wordWrap('READ: sent to the model, the cached part too. CACHED: the share of READ that came from the cache.', w).map(dim),
  ]
}

// A square a day, a column a week, this week last; brighter = more tokens, against the busiest day shown.
function calendar(days: Map<string, number>, w: number, now: Date) {
  const weeks = Math.max(1, Math.min(40, Math.floor((w - 6) / 2)))
  const today = (now.getDay() + 6) % 7
  const most = Math.max(...days.values(), 1)
  const cell = (ago: number) => {
    if (ago < 0) return '  '
    const part = (days.get(dayOf(back(now, ago))) ?? 0) / most
    return part === 0 ? dim('· ') : part < 0.15 ? orangeDim('░ ') : part < 0.4 ? orangeDim('▒ ') : part < 0.7 ? orange('▓ ') : orange('█ ')
  }
  let months = ''
  for (let c = 0; c < weeks; c++) {
    const monday = back(now, (weeks - 1 - c) * 7 + today)
    if (monday.getDate() <= 7 && (!c || months.length < c * 2) && c * 2 + 3 <= weeks * 2) months = months.padEnd(c * 2) + monday.toLocaleDateString('en', { month: 'short' }).toUpperCase()
  }
  return [
    dim(`      ${months}`),
    ...['MON', '', 'WED', '', 'FRI', '', 'SUN'].map((d, i) => dim(d.padEnd(6)) + Array.from({ length: weeks }, (_, c) => cell((weeks - 1 - c) * 7 + today - i)).join('')),
    `      ${dim('LESS ·')} ${orangeDim('░ ▒')} ${orange('▓ █')} ${dim('MORE')}`,
  ]
}

function overview(t: Tally, label: (model: string) => string, w: number, now: Date) {
  const [model, role] = [groups(t, 'models', label)[0], groups(t, 'roles', label)[0]]
  const busiest = [...t.days].sort((a, b) => b[1] - a[1])[0]
  // As many KEY:VALUE pairs on a row as fit.
  const flow = (pairs: [string, string | number][]) => pairs.reduce<string[]>((rows, p) => {
    const one = telemetry([p]), last = rows.at(-1)
    return last !== undefined && cells(last) + 2 + cells(one) <= w ? [...rows.slice(0, -1), `${last}  ${one}`] : [...rows, clip(one, w)]
  }, [])
  return [
    ...flow([['TOKENS', `${kn(size(t.all))}${t.more.tokens ? '+' : ''}`], ['CACHED', cache(t.all)], ['MESSAGES', t.messages], ['SESSIONS', t.sessions], ['TIME', t.ms ? `${runtime(t.ms)}${t.more.time ? '+' : ''}` : '–']]),
    ...(model ? flow([['TOP MODEL', `${model.name} ${share(model.sum, t.all)}`], ['TOP ROLE', `${role.name} ${share(role.sum, t.all)}`], ['BUSIEST DAY', new Date(`${busiest[0]}T12:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }).toUpperCase()], ['ACTIVE DAYS', t.days.size]]) : []),
    '', ...calendar(t.days, w, now),
    ...(t.more.tokens || (t.ms && t.more.time) ? ['', ...wordWrap("+ at least: part of it wasn't saved (older messages, helpers still running, or ones cut off)", w).map(dim)] : []),
  ]
}

// The rows of one view, w cells wide at most. label: a model id's name on screen.
export function statsRows(turns: UsedTurn[], v: View, session: string, project: string, label: (model: string) => string, w: number, now = new Date()) {
  const tabs = TABS.map((t, i) => (i === v.tab ? styleText('inverse', orange(` ${t} `)) : dim(` ${t} `))).join('')
  const where = telemetry([['TIME', TIMES[v.time]], ['OF', SCOPES[v.scope]]])
  const t = tally(inView(turns, v, session, project, now))
  return [
    ...(cells(tabs) + 3 + cells(where) <= w ? [`${tabs}   ${where}`] : [clip(tabs, w), clip(where, w)]), '',
    ...(!t.messages ? [dim(clip('nothing here yet: every message to the main model is counted', w))] : v.tab === 0 ? overview(t, label, w, now) : tree(t, v.tab === 1 ? 'models' : 'roles', label, w)),
  ].map(r => clip(r, w))
}
