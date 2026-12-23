import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripVTControlCharacters } from 'node:util'
import { backgroundUse, statsRows, tally, type UsedTurn } from './stats.ts'
import { cells } from './ui.ts'
import { openStore } from './store.ts'
import { costOf, type Turn } from './context.ts'

const m = (role: string, model: string, input: number, cached = 0) => ({ role, model, input, output: 0, cached, written: 0 })
const base = { input: 1000, output: 0, cached: 500, steps: 1, start: 0 }
const full: UsedTurn = { session: 'a', project: '/p', background: 0, usage: { ...base, cost: 0.5, ms: 60_000, models: [m('main', 'big', 1000, 900), m('explore', 'small', 200, 100)] } }
const old: UsedTurn = { session: 'b', project: '/p', background: 0, usage: { ...base, helper: { input: 300, output: 100, cost: 0 } } }
const bare: UsedTurn = { session: 'b', project: '/q', background: 0 }

test('tally: per model and job, old turns by their totals, and what is missing marked', () => {
  const t = tally([full])
  assert.deepEqual([t.tokens, t.cached, t.ms, t.cost, t.more], [1200, 1000, 60_000, 0.5, { tokens: false, time: false, cost: false }])
  assert.deepEqual([...t.jobs], [['main', 1000], ['explore', 200]])
  const o = tally([full, old, bare])
  assert.deepEqual([o.messages, o.tokens, o.cacheable], [3, 2600, 2200]) // the old helpers' cache share wasn't saved
  assert.deepEqual([...o.models], [['big', 1000], ['small', 200], ['', 1400]])
  assert.deepEqual(o.more, { tokens: true, time: true, cost: true })
  // A summary added later to an old turn: its main model's tokens still count, once.
  assert.equal(tally([{ ...old, usage: { ...old.usage!, cost: 0.001, models: [m('summary', 'small', 50)] } }]).tokens, 1450)
  assert.ok(tally([{ ...full, usage: { ...full.usage!, models: [...full.usage!.models!, m('ops', 'small', 10)] } }]).more.cost)
  assert.ok(tally([{ ...full, usage: { ...full.usage!, cost: undefined } }]).more.cost)
  assert.ok(tally([{ ...full, background: 1 }]).more.tokens)
})

test('tally: with a price per call, + only where a call has none, was cut off, or a helper is still running', () => {
  const p = (role: string, more = {}) => ({ ...m(role, 'x', 10), cost: 0.1, ...more })
  const more = (models: object[], u = {}, background = 0) => tally([{ ...full, background, usage: { ...full.usage!, models: models as never, ...u } }]).more
  const none = { tokens: false, time: false, cost: false }
  assert.deepEqual(more([p('main'), p('ops'), p('explore', { background: true })], { open: 0 }, 1), none)
  assert.deepEqual(more([p('main')], { open: 1 }, 1), { tokens: true, time: false, cost: true })
  assert.deepEqual(more([p('main'), { ...m('explore', 'x', 5), partial: true }], { open: 0 }, 1), { tokens: true, time: false, cost: true })
  assert.deepEqual(more([p('rerank'), m('main', 'other', 10)]), { ...none, cost: true }) // a main model without a price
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

test('statsRows: a partial price is never shown as a total, and every row fits a narrow window', () => {
  const rows = (w: number) => statsRows([full, old, bare], 'a', '/p', x => x, w).map(r => stripVTControlCharacters(r))
  const row = (name: string) => rows(80).find(r => r.startsWith(name))!.trim().split(/\s{2,}/).slice(1)
  assert.deepEqual(row('TOKENS'), ['1.2k', '2.6k', '2.6k+'])
  assert.deepEqual(row('API PRICE'), ['$0.50', '$0.50+', '$0.50+'])
  assert.deepEqual(row('TIME'), ['1m 00s', '1m 00s+', '1m 00s+'])
  for (const r of rows(45)) assert.ok(cells(r) <= 45, r)
  assert.match(statsRows([], 'a', '/p', x => x, 80)[0], /none yet/)
})
