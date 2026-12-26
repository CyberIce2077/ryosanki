import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripVTControlCharacters } from 'node:util'
import { backgroundUse, inView, statsRows, tally, type UsedTurn } from './stats.ts'
import { cells } from './ui.ts'
import { openStore } from './store.ts'
import { costOf, type Turn } from './context.ts'

const m = (role: string, model: string, input: number, cached = 0) => ({ role, model, input, output: 0, cached, written: 0 })
const base = { input: 1000, output: 0, cached: 500, steps: 1, start: 0 }
const full: UsedTurn = { session: 'a', project: '/p', background: 0, at: '2026-12-26T12:00:00.000Z', usage: { ...base, cost: 0.5, ms: 60_000, models: [m('main', 'big', 1000, 900), m('explore', 'small', 200, 100)] } }
const old: UsedTurn = { session: 'b', project: '/p', background: 0, at: '2026-12-26T12:00:00.000Z', usage: { ...base, helper: { input: 300, output: 100, cost: 0 } } }
const bare: UsedTurn = { session: 'b', project: '/q', background: 0, at: '2026-12-26T12:00:00.000Z' }

const sums = (t: ReturnType<typeof tally>) => [...t.uses].flatMap(([model, roles]) => [...roles].map(([role, s]) => [model, role, s.input + s.output]))

test('tally: per model and role, old turns by their totals, and what is missing marked', () => {
  const t = tally([full])
  assert.deepEqual([t.all, t.ms, t.more], [{ input: 1200, output: 0, cached: 1000, from: 1200 }, 60_000, { tokens: false, time: false }])
  assert.deepEqual(sums(t), [['big', 'main', 1000], ['small', 'explore', 200]])
  const o = tally([full, old, bare])
  assert.deepEqual([o.messages, o.sessions, o.all], [3, 2, { input: 2500, output: 100, cached: 1500, from: 2200 }]) // the old helpers' cache share wasn't saved
  assert.deepEqual(sums(o), [['big', 'main', 1000], ['small', 'explore', 200], ['', 'main', 1000], ['', '', 400]])
  assert.deepEqual(o.more, { tokens: true, time: true })
  // A summary added later to an old turn: its main model's tokens still count, once.
  assert.equal(tally([{ ...old, usage: { ...old.usage!, models: [m('summary', 'small', 50)] } }]).all.input, 1350)
  assert.ok(tally([{ ...full, background: 1 }]).more.tokens)
})

test('tally: + only where a call was cut off or a helper is still running', () => {
  const p = (role: string, more = {}) => ({ ...m(role, 'x', 10), cost: 0.1, ...more })
  const more = (models: object[], u = {}, background = 0) => tally([{ ...full, background, usage: { ...full.usage!, models: models as never, ...u } }]).more
  const none = { tokens: false, time: false }
  assert.deepEqual(more([p('main'), p('ops'), p('explore', { background: true })], { open: 0 }, 1), none)
  assert.deepEqual(more([p('main')], { open: 1 }, 1), { tokens: true, time: false })
  assert.deepEqual(more([p('main'), { ...m('explore', 'x', 5), partial: true }], { open: 0 }, 1), { tokens: true, time: false })
})

test("backgroundUse: a helper's tokens reach its turn once, whether it ends before or after the turn is saved", () => {
  const store = openStore(':memory:')
  let id = 0
  const b = backgroundUse((models, open) => store.addModels(id, models, costOf(models), open))
  const c = (n: number) => ({ ...m('explore', 'small', n), cost: n / 8, background: true })
  b.note(), b.note([c(1)]) // began and ended during the turn
  b.note() // still running when it's saved
  const turn: Turn = { user: 'x', reply: 'y', tools: [], usage: { ...base, cost: 1 + costOf(b.models), models: [{ ...m('main', 'big', 1000), cost: 1 }, ...b.models], open: b.open } }
  store.saveTurn('a', '/p', turn)
  ;(id = turn.id!), (b.saved = true)
  b.note() // a queued one starts later
  const usage = () => store.usedTurns()[0].usage!
  assert.equal(usage().open, 2)
  b.note([c(2)]), b.note([]) // one ends, one was stopped before its first step
  assert.deepEqual([usage().open, usage().cost, usage().models!.map(x => x.input)], [0, 1.375, [1000, 1, 2]])
})

const NOW = new Date(2026, 11, 26, 15)
const at = (days: number) => new Date(2026, 11, 26 - days, 0, 30).toISOString() // half past midnight, local time
const view = (tab: number, time = 0, scope = 0) => ({ tab, time, scope })
const screen = (turns: UsedTurn[], v = view(0), w = 100) => statsRows(turns, v, 'a', '/p', x => x, w, NOW).map(r => stripVTControlCharacters(r))

test('inView: whole local days, and the session, the project or everything', () => {
  const turns = [0, 1, 6, 7, 29, 30].map(d => ({ ...full, at: at(d) })).concat({ ...old, at: at(0) }, { ...bare, at: at(0) })
  const n = (time: number, scope: number) => inView(turns, view(0, time, scope), 'a', '/p', NOW).length
  assert.deepEqual([0, 1, 2, 3].map(t => n(t, 2)), [6, 5, 3, 1])
  assert.deepEqual([0, 1, 2].map(s => n(3, s)), [3, 2, 1])
})

test('statsRows: every model with its roles and the reverse, the calendar on the right days, no price', () => {
  const both: UsedTurn = { ...full, at: at(1), usage: { ...full.usage!, models: [m('main', 'big', 700, 350), m('ops', 'small', 200), m('ops', 'big', 100)] } }
  const parts = (r: string) => r.replace(/[▰▱]/g, ' ').trim().split(/\s+/)
  const tab = (i: number) => screen([both], view(i)).map(parts)
  const has = (rows: string[][], ...want: string[]) => assert.ok(rows.some(r => r.join(' ') === want.join(' ')), `${want}\n${rows.map(r => r.join(' ')).join('\n')}`)
  has(tab(1), 'big', '800', '80%', '800', '0', '44%'), has(tab(1), '├', 'MAIN', '700', '70%', '700', '0', '50%'), has(tab(1), '└', 'OPS', '100', '10%', '100', '0', '0%')
  has(tab(2), 'OPS', '300', '30%', '300', '0', '0%'), has(tab(2), '├', 'small', '200', '20%', '200', '0', '0%')
  const o = screen([both, { ...both, at: at(9) }])
  assert.match(o.join('\n'), /MESSAGES:2 .*TOP MODEL:big 80%  TOP ROLE:MAIN 70%  BUSIEST DAY:1[67] DEC|BUSIEST DAY:25 DEC/s)
  // 26 December 2026 is a Saturday: the 25th is Friday of this week, the 17th Thursday of last week, Sunday isn't here yet.
  const day = (name: number) => o[o.findIndex(r => r.startsWith('MON')) + name].slice(6)
  assert.equal(day(4).trimEnd().at(-1), '█')
  assert.match(day(3), /█ · $/)
  assert.match(day(6), /· {3}$/)
  for (const i of [0, 1, 2]) assert.ok(!screen([both], view(i)).some(r => r.includes('$') || r.includes('PRICE')))
})

test('statsRows: fits any window, marks a partial number, and says when a view is empty', () => {
  const long: UsedTurn = { ...full, usage: { ...full.usage!, models: [m('main', 'a-very-long-model-name-from-some-provider-q4-k-m', 1000)] } }
  for (const w of [24, 40, 61, 62, 80, 200]) for (const i of [0, 1, 2]) for (const r of screen([full, old, bare, long], view(i), w)) assert.ok(cells(r) <= w, `${w}: ${r}`)
  assert.match(screen([full, old, bare]).join('\n'), /TOKENS:2\.6k\+ .*TIME:1m 00s\+/)
  assert.doesNotMatch(screen([full]).join('\n'), /\+/)
  assert.match(screen([]).at(-1)!, /nothing here yet/)
  assert.match(screen([{ ...full, at: at(3) }], view(1, 3)).at(-1)!, /nothing here yet/)
  assert.ok(screen([bare]).length > 5) // no tokens saved at all: no crash
  screen([bare], view(1))
})
