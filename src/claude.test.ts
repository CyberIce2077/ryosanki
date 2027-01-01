import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyEdits, askUser, failedAnswer, grep, inside, looker, opensProjectFile, parsePicks, readImage, readView, replace, savedView, stepTokens, usedSince } from './claude.ts'
import { execFileSync } from 'node:child_process'
import { looksRead } from './mcp.ts'

test('replace needs a unique match unless replace_all', () => {
  assert.equal(replace('a b a', 'b', 'c'), 'a c a')
  assert.equal(replace('a b a', 'a', 'x', true), 'x b x')
  assert.throws(() => replace('a b a', 'a', 'x'), /occurs 2 times/)
  assert.throws(() => replace('abc', 'z', 'x'), /not found/)
  assert.equal(replace('a', 'a', '$&$&'), '$&$&') // no $ patterns
})

test('readView numbers lines, pages with offset and lists directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-'))
  writeFileSync(join(dir, 'f.txt'), 'one\ntwo\nthree')
  mkdirSync(join(dir, 'sub'))
  assert.equal(readView(join(dir, 'f.txt'), 1, 1), '2\ttwo\n[1 more lines; read again with offset 2]')
  assert.equal(readView(dir), 'f.txt\nsub/')
})

test('savedView reaches every part of a long text inside JSON', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'ryosanki-')), 'r.txt'), rows = Array.from({ length: 900 }, (_, i) => `2027-01-01, gate ${i}, ${i * 7}`)
  const all = (text: string, max: number) => { // follow the offsets to the end
    writeFileSync(f, text)
    let out = '', offset: number | undefined = 0
    while (offset !== undefined) { const v = savedView(f, offset, max); assert.ok(v.length <= max); out += v.replace(/^\d+\t/gm, '') + '\n'; const next: string | undefined = v.match(/read again with offset (\d+)\]$/)?.[1]; offset = next ? +next : undefined }
    return out
  }
  const json = all(JSON.stringify({ text: rows.join('\n'), path: 'C:\\new' }), 8000)
  for (const r of rows) assert.ok(json.includes(r + (r === rows.at(-1) ? '"' : '\n')), r)
  assert.ok(json.includes('C:\\\\new')) // an escaped backslash before an n isn't a line break
  assert.equal(all('x'.repeat(30_000), 8000).match(/x/g)!.length, 30_000)
  assert.match(savedView(f, 5000), /it has 30 lines/)
})

test('several edits apply in order, all or none', () => {
  assert.equal(applyEdits('a b c', [{ old_string: 'a', new_string: 'x' }, { old_string: 'x b', new_string: 'y' }]), 'y c')
  assert.throws(() => applyEdits('a b c', [{ old_string: 'a', new_string: 'x' }, { old_string: 'zzz', new_string: 'y' }]), /edit 2 of 2: old_string not found; nothing was changed/)
  assert.throws(() => applyEdits('a', [{ old_string: 'zzz', new_string: 'y' }]), /^Error: old_string not found$/)
})

test('grep finds numbered lines in a folder, skipping node_modules and dot folders, and stays inside the project', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(`${tmpdir()}/ryosanki-`)
  mkdirSync(`${dir}/src`), mkdirSync(`${dir}/node_modules`), mkdirSync(`${dir}/.git`)
  writeFileSync(`${dir}/src/app.js`, 'const a = 1\nfunction loadPhoto() {}\n')
  writeFileSync(`${dir}/node_modules/x.js`, 'function loadPhoto() {}\n')
  writeFileSync(`${dir}/.git/y`, 'loadPhoto\n')
  assert.equal(grep(dir, 'loadphoto'), 'src/app.js:2: function loadPhoto() {}')
  assert.equal(grep(dir, 'nothing here'), 'no matches')
  writeFileSync(`${dir}/big.txt`, Array.from({ length: 150 }, () => 'hit').join('\n'))
  assert.match(grep(dir, 'hit', 'big.txt'), /big\.txt:100: hit\n\[50 more matches/)
  assert.throws(() => grep(dir, 'x', '..'), /outside the project/)
  // a broken link and links back to the same folder: skipped, the rest is still searched
  const links = mkdtempSync(join(tmpdir(), 'ryosanki-links-'))
  symlinkSync('/nope', join(links, 'a-broken'))
  for (const l of ['b', 'c', 'd']) symlinkSync('.', join(links, l))
  writeFileSync(join(links, 'z.txt'), 'hello')
  assert.equal(grep(links, 'hello'), 'z.txt:1: hello')
  assert.throws(() => grep(links, 'hello', 'a-broken'), /ENOENT/)
})

test('read, write and edit stay inside the project folder', () => {
  assert.equal(inside('/p/proj', 'src/a.ts'), '/p/proj/src/a.ts')
  assert.throws(() => inside('/p/proj', '../other/a.ts'), /outside the project folder/)
  assert.throws(() => inside('/p/proj', '/etc/hosts'), /outside the project folder/)
})

test('open runs without asking for pages, images and documents of the project, nothing else', () => {
  const top = mkdtempSync(join(tmpdir(), 'ryosanki-')), dir = join(top, 'proj')
  mkdirSync(join(dir, 'sub'), { recursive: true }); mkdirSync(join(dir, 'X.app')); mkdirSync(join(dir, 'dir.html'))
  for (const f of ['page.html', 'my shot.PNG', 'sub/a-b.pdf', 'run.command', 'x.terminal', 's.py', 'noext', '-a.html', '../out.html']) writeFileSync(join(dir, f), 'x')
  symlinkSync(join(top, 'out.html'), join(dir, 'link.html')); symlinkSync(join(dir, 'run.command'), join(dir, 'sneaky.html'))
  for (const c of ['open page.html', 'open ./page.html', `open ${dir}/page.html`, 'open "my shot.PNG"', "open 'my shot.PNG' sub/a-b.pdf"]) assert.ok(opensProjectFile(dir, c), c)
  for (const c of ['open run.command', 'open x.terminal', 'open X.app', 'open s.py', 'open noext', 'open dir.html', 'open .', 'open', 'open missing.html', 'open ../out.html', 'open link.html', 'open sneaky.html',
    'open page.html run.command', 'open -a Terminal page.html', 'open "-a.html"', 'open https://example.com/page.html', 'open "file:page.html"', 'open page.html; rm x', 'open page.html && ls', 'open page.html\nrm x', 'open page.html | sh', 'open "$(rm x).html"', 'open "`id`.html"', 'open *.html', 'open ~/page.html', 'open page.html > x', 'open page.html &', 'reopen page.html']) assert.ok(!opensProjectFile(dir, c), c)
})

test('parsePicks reads the rerank model\'s array: valid, unique, at most 3', () => {
  assert.deepEqual(parsePicks('[2, 1]', 5), [1, 0])
  assert.deepEqual(parsePicks('Here: [3, 3, 9, 0, 1, 2, 4]', 5), [2, 0, 1])
  assert.deepEqual(parsePicks('[]', 5), [])
  assert.deepEqual(parsePicks('none', 5), [])
})

test('looksRead: reads run free, writes and unknown tools ask', () => {
  for (const t of ['outlook_email_search', 'teams_list_chats', 'chat_message_search', 'read_resource', 'get_issue', 'list_issues', 'read_page', 'get_page_text', 'tabs_context_mcp', 'find', 'call_log', 'agent_report', 'get_change_history', 'list_archived_issues', 'get_log_entries', 'outlook_calendar_search', 'call_transcript', 'usage_summary'])
    assert.equal(looksRead(t), true, t)
  for (const t of ['outlook_send_mail', 'save_issue', 'create_draft', 'list_drafts_and_delete', 'download_gmail_attachment', 'navigate', 'computer', 'javascript_tool', 'billing_dry_run', 'teams_send_chat_message', 'mark_thread_spam',
    'report_spam', 'log_time', 'jira_log_time', 'change_status', 'transition_status', 'jira_transition_status', 'archive_status', 'book_availability', 'archive_search_results', 'find_and_archive'])
    assert.equal(looksRead(t), false, t)
})

test("usedSince: a kept helper's call is the difference of the SDK's running totals", () => {
  const u = (i: number, o: number, r: number, w: number) => ({ inputTokens: i, outputTokens: o, cacheReadInputTokens: r, cacheCreationInputTokens: w })
  const before = { 'claude-haiku-5-5': u(1300, 900, 29_700, 3900) }
  const after = { 'claude-haiku-5-5': u(1306, 1270, 48_824, 5038) }
  assert.deepEqual(usedSince(before, after), [{ role: 'ops', model: 'claude-haiku-5-5', input: 20_268, output: 370, cached: 19_124, written: 1138 }])
  assert.deepEqual(usedSince(after, after), []) // nothing new: nothing recorded
  assert.equal(usedSince({}, before)[0].input, 34_900) // the first call: everything so far
  const cost = (n: number, costBasis = 'list') => ({ h: { ...u(n, 1, 0, 0), costUSD: n / 8, costBasis } })
  assert.equal(usedSince(cost(2), cost(6))[0].cost, 0.5) // the price too
  assert.ok(!('cost' in usedSince(cost(2), cost(6, 'unknown'))[0])) // a guess isn't a price
})

test('stepTokens: a cut-off helper counts each finished call once, marked partial and without a price', () => {
  const s = stepTokens('ops', 'small')
  assert.deepEqual(s.models(), [])
  assert.equal(s.models(true)[0].partial, true) // stopped in its first call: something is missing
  const msg = (id: string, output: number) => ({ type: 'assistant', message: { id, usage: { input_tokens: 10, cache_read_input_tokens: 80, cache_creation_input_tokens: 10, output_tokens: output } } }) as unknown as Parameters<typeof s.add>[0]
  for (const m of [msg('a', 1), msg('a', 5), msg('b', 7)]) s.add(m)
  assert.deepEqual(s.models(), [{ role: 'ops', model: 'small', input: 200, output: 12, cached: 160, written: 20, partial: true }])
})

test('Esc in the 質問 box: the model is told to stop, not to decide the questions itself', async () => {
  const qs = [{ question: 'A?', options: [{ label: 'x' }, { label: 'y' }] }, { question: 'B?', options: [{ label: 'x' }, { label: 'y' }] }]
  const out = await askUser(async () => [{ picked: [], cancel: true }, undefined], qs, 'MAIN')
  assert.match(out, /cancelled/)
  assert.doesNotMatch(out, /decide yourself/)
})

test('read: an image comes back as the image, shrunk to 1568 px on macOS; other files stay text', { skip: process.platform !== 'darwin' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-img-'))
  const png = join(dir, 'big.png')
  execFileSync('sips', ['-s', 'format', 'png', '-z', '2000', '3000', '/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericDocumentIcon.icns', '--out', png], { stdio: 'ignore' })
  const seen = readImage(png)!
  assert.equal(seen.image.mimeType, 'image/png')
  assert.match(seen.text, /^image 3000×2000, sent as 1568×1045, \d+ KB/)
  assert.ok(Buffer.from(seen.image.data, 'base64').subarray(1, 4).toString() === 'PNG')
  writeFileSync(join(dir, 'a.txt'), 'x')
  assert.equal(readImage(join(dir, 'a.txt')), undefined)
})

test('a wrong option or argument prints an error and opens nothing, like Claude Code', () => {
  const env = { ...process.env, HOME: mkdtempSync(join(tmpdir(), 'ryosanki-args-')) } // never the user's own folder: main.ts opens its database (2026-12-19: this test moved ~/.rime for real)
  const ryosanki = (...a: string[]) => { try { execFileSync('node', ['src/main.ts', ...a], { stdio: ['ignore', 'pipe', 'pipe'], env }); return 'opened' } catch (e) { return String((e as { stderr: Buffer }).stderr) } }
  assert.equal(ryosanki('--resumme'), "error: unknown option '--resumme'\n(Did you mean --resume?)\n")
  assert.equal(ryosanki('--foo'), "error: unknown option '--foo'\n")
  assert.match(ryosanki('--resume', 'abc', 'extra'), /^error: unexpected argument 'extra'/)
})

test('a helper out of steps hands back its last notes and points to its full output', () => {
  const a = failedAnswer('error_max_turns', 'Checked 12 models on VRoid Hub; Unnamed Character 4 allows use.')
  assert.match(a, /^helper failed: it used all its steps/) // still read as failed (tasks.ts, main.ts)
  assert.match(a, /Its last notes: Checked 12 models.*full output/)
  assert.equal(failedAnswer('error_during_execution', 'x'), 'helper failed: error_during_execution')
})

test('login: a saved key is used, kept when switching to the subscription, readable only by the user; ANTHROPIC_API_KEY wins', () => {
  const HOME = mkdtempSync(join(tmpdir(), 'ryosanki-login-')) // never the user's own credentials
  const run = (code: string, env: Record<string, string> = {}) =>
    execFileSync('node', ['--input-type=module', '-e', `import * as c from '${join(import.meta.dirname, 'claude.ts')}'\n${code}`], { env: { ...process.env, ANTHROPIC_API_KEY: '', HOME, ...env }, encoding: 'utf8' }).trim()
  assert.equal(run('console.log(c.authName())'), 'CLAUDE SUBSCRIPTION')
  assert.equal(run("c.saveLogin({ method: 'key', key: 'sk-ant-api03-abcdefgh3f9a' }); console.log(c.authName(), c.maskKey(c.login().key))"), 'API KEY sk-ant-…3f9a')
  assert.equal(statSync(join(HOME, '.ryosanki', 'credentials.json')).mode & 0o777, 0o600)
  assert.equal(run('console.log(c.authName())', { ANTHROPIC_API_KEY: 'sk-ant-env' }), 'API KEY (ENV)')
  assert.equal(run("c.saveLogin({ method: 'subscription', key: c.login().key }); console.log(c.authName(), c.login().key)"), 'CLAUDE SUBSCRIPTION sk-ant-api03-abcdefgh3f9a')
  run("c.saveLogin({ method: 'subscription' })")
  assert.equal(existsSync(join(HOME, '.ryosanki', 'credentials.json')), false)
})

test('explore: a missing path is answered with what is there, a repeated call with a note', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ryosanki-'))
  mkdirSync(join(dir, 'lib'))
  writeFileSync(join(dir, 'lib', 'a.js'), 'hello')
  const look = looker(dir), find = (pattern: string, path?: string) => look({ pattern, path } as { path?: string }, () => grep(dir, pattern, path))
  const missing = find('hello', 'src/app.ts')
  assert.match(missing, /there is no src\/app\.ts in this project[^]*lib\//)
  assert.ok(!missing.includes(dir)) // no absolute path
  assert.match(find('hello', 'src/app.ts'), /already made this exact call/)
  assert.equal(find('hello'), 'lib/a.js:1: hello')
  assert.match(find('hello'), /already made this exact call/)
  writeFileSync(join(dir, 'lib', 'a.js'), 'hello you')
  assert.equal(find('hello'), 'lib/a.js:1: hello you') // changed meanwhile: the new result
  assert.match(find('x', '..'), /outside the project/)
})
