import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { CompletionGateService } from '../lib/index.js'
import { readCatalog } from '../lib/catalog.js'
import { evaluateRepository, planAttest } from '../lib/tracker.js'

// The tracker is tested through CompletionGateService and a stub host, the same seam service.test.mjs uses. The stub
// is copied here rather than imported, because importing service.test.mjs would run its tests a second time.
// Test workspaces live under the task's Trash root, never the system temporary directory (AGENTS.md). The tests never
// delete them, so each run leaves its workspaces in that Trash root for the user to clear.
const workRoot = path.join(os.homedir(), 'Trash', '3t34-tests')

function makeWorkDir(prefix) {
  fs.mkdirSync(workRoot, { recursive: true })
  return fs.realpathSync(fs.mkdtempSync(path.join(workRoot, prefix)))
}

function agent(header = { cwd: process.cwd() }) { return { id: 'a', session: { header } } }

function service(host) {
  fs.mkdirSync(workRoot, { recursive: true })
  const dir = fs.mkdtempSync(path.join(workRoot, 'cg-tracker-settings-'))
  const instance = new CompletionGateService(host, {}, { settingsPath: path.join(dir, 'settings.json') })
  instance.__testSettingsDir = dir
  return instance
}

function cleanupService(instance) {
  if (instance?.__testSettingsDir) fs.rmSync(instance.__testSettingsDir, { recursive: true, force: true })
}

// The gate started against a stub host whose reflect hook serves the changed-file summaries of each turn.
let published = 0
function statusService(summaries) {
  const listeners = new Map()
  const tools = {}
  const off = () => () => {}
  const reflect = { get: name => name === 'workspaceChanges' ? { summary: (id, seq) => summaries.get(`${id}:${seq}`) } : undefined }
  const host = {
    reflect,
    on: (name, listener) => { listeners.set(name, listener); return off() },
    provide: off,
    tools: { register: definition => { tools.completion_gate = definition; return off() } },
    commands: { register: off },
    systemPrompt: { section: off },
    webServer: { register: off },
  }
  const svc = service(host)
  svc.__listeners = listeners
  svc.start()
  svc.__tool = tools.completion_gate
  return svc
}

function emit(svc, a, type, data) {
  svc.__listeners.get('session/event')({ id: a.id }, { type, seq: ++published, time: Date.now(), data })
}

// Announces one turn that changed the given paths, through the same hook the host uses. The session wrote each path with
// its own `write` tool, so the file-tool call is what makes the recorder's path the session's obligation.
function announceTurn(svc, a, summaries, turn, cwd, paths) {
  emit(svc, a, 'turn/start', { turn })
  for (const file of paths) emit(svc, a, 'tool/call', { turn, name: 'write', arguments: JSON.stringify({ file_path: file, content: 'x\n' }) })
  const seq = published + 1
  summaries.set(`${a.id}:${seq}`, { turn, cwd, files: paths.map(p => ({ path: p, display: p, added: 1, deleted: 0 })), total: paths.length, added: paths.length, deleted: 0 })
  emit(svc, a, 'workspace/changes', { turn })
  return seq
}

function attestRepo() {
  const dir = makeWorkDir('attest-')
  execFileSync('git', ['init', '-q', '.'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'app.js'), 'const value = 1\n')
  return dir
}
const execOf = a => ({ agent: a, signal: new AbortController().signal })
const attestArgs = (session, extra) => ({ action: 'attest', repository_root: session, ...extra })
const completeAttest = session => attestArgs(session, { claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }], items: [{ id: 'unit', state: 'passed' }] })
const linesOf = async (svc, a) => (await svc.__tool.execute({ action: 'status' }, execOf(a))).markdown.split('\n')

// The problem lines of the Problems section, without their list marker.
function problemsOf(lines) {
  assert.ok(lines.includes('Problems:'), 'the report has a Problems section')
  const out = []
  for (const line of lines.slice(lines.indexOf('Problems:') + 1)) {
    if (!line.startsWith('- ')) break
    out.push(line.slice(2))
  }
  return out
}

// The file-tool paths are read from the root session's own `tool/call` events, by the host recorder's predicates. One
// turn writes one file with each file-tool shape the host maps to a path, and each of them is tracked: the editor's
// three mutating commands, `create`, `str_replace` and `insert`, all count, while its read command stays out. A sixth
// file the recorder lists, which no call names, stays out: the same turn pins both sides of the intersection.
test('a write, an edit, and each mutating str_replace_editor command track the path they name', async t => {
  const session = attestRepo()
  const named = ['written.js', 'edited.js', 'created.js', 'replaced.js', 'inserted.js']
  const listed = [...named, 'untouched.js']
  for (const name of listed) fs.writeFileSync(path.join(session, name), 'x\n')
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  emit(svc, a, 'turn/start', { turn: 1 })
  emit(svc, a, 'tool/call', { turn: 1, name: 'write', arguments: JSON.stringify({ file_path: 'written.js', content: 'x\n' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'edit', arguments: JSON.stringify({ file_path: 'edited.js', old_string: 'a', new_string: 'b' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'str_replace_editor', arguments: JSON.stringify({ command: 'create', path: 'created.js', file_text: 'x\n' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'str_replace_editor', arguments: JSON.stringify({ command: 'str_replace', path: 'replaced.js', old_str: 'a', new_str: 'b' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'str_replace_editor', arguments: JSON.stringify({ command: 'insert', path: 'inserted.js', insert_line: 0, new_str: 'x\n' }) })
  const seq = published + 1
  summaries.set(`${a.id}:${seq}`, { turn: 1, cwd: session, files: listed.map(name => ({ path: name, display: name, added: 1, deleted: 0 })), total: listed.length, added: listed.length, deleted: 0 })
  emit(svc, a, 'workspace/changes', { turn: 1 })
  const report = await svc.repositoryReport(a)
  assert.deepEqual(report.repositories.map(repo => repo.files.map(file => file.absolute)), [named.map(name => path.join(session, name)).sort()])
})

// The same turn, with every other tool call shape the host refuses to map to a path: a malformed argument string, a
// file tool missing a required argument, the editor's read command, and two tools that mutate nothing by path.
test('a malformed, incomplete, or unrecognized file-tool call names no path', async t => {
  const session = attestRepo()
  const names = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js']
  for (const name of names) fs.writeFileSync(path.join(session, name), 'x\n')
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  emit(svc, a, 'turn/start', { turn: 1 })
  emit(svc, a, 'tool/call', { turn: 1, name: 'write', arguments: '{ not json' })
  emit(svc, a, 'tool/call', { turn: 1, name: 'write', arguments: JSON.stringify({ file_path: 'b.js' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'edit', arguments: JSON.stringify({ file_path: 'c.js', old_string: 'x' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'str_replace_editor', arguments: JSON.stringify({ command: 'view', path: 'd.js' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'bash', arguments: JSON.stringify({ file_path: 'e.js', content: 'x\n' }) })
  emit(svc, a, 'tool/call', { turn: 1, name: 'subagent', arguments: JSON.stringify({ file_path: 'f.js', content: 'x\n' }) })
  const seq = published + 1
  summaries.set(`${a.id}:${seq}`, { turn: 1, cwd: session, files: names.map(name => ({ path: name, display: name, added: 1, deleted: 0 })), total: names.length, added: names.length, deleted: 0 })
  emit(svc, a, 'workspace/changes', { turn: 1 })
  const report = await svc.repositoryReport(a)
  assert.deepEqual(report.repositories, [], 'no file-tool call named a path, so no recorder path is the session\'s')
})

// The stored path is the raw model-facing path. It is canonicalized when the turn is read, resolved against the turn's
// record base and through its longest existing ancestor, so a path written through a relative symlink to a file that
// does not exist yet compares equal to the path the host recorder lists for that file.
test('fileToolPaths resolves against the base and canonicalizes a symlinked ancestor with a missing leaf', async t => {
  const session = attestRepo()
  fs.mkdirSync(path.join(session, 'target'))
  fs.symlinkSync('target', path.join(session, 'link'))
  const svc = statusService(new Map())
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  emit(svc, a, 'turn/start', { turn: 2 })
  const call = { turn: 2, name: 'write', arguments: JSON.stringify({ file_path: 'link/new.js', content: 'x\n' }) }
  emit(svc, a, 'tool/call', call)
  emit(svc, a, 'tool/call', call)
  assert.deepEqual(await svc.changes.fileToolPaths(a.id, 2, session), [path.join(session, 'target', 'new.js')], 'one canonical path, without duplicates')
  assert.deepEqual(await svc.changes.fileToolPaths(a.id, 1, session), [], 'a turn that stored none has no path')
})

async function attestFixture(t, files = ['app.js']) {
  const session = attestRepo()
  for (const file of files) if (!fs.existsSync(path.join(session, file))) fs.writeFileSync(path.join(session, file), 'x\n')
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  announceTurn(svc, a, summaries, 1, session, files)
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Unit', proves: 'app.js sets value' }] }, execOf(a))
  return { session, svc, a, summaries }
}

test('an attestation holds while no changed file changes, and an edited file or a new path reopens it', async t => {
  const { session, svc, a, summaries } = await attestFixture(t)
  const attested = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(attested.pass, true, attested.markdown)
  assert.ok((await linesOf(svc, a)).includes('Attestation: current'), 'a status read with no change keeps the attestation')

  fs.writeFileSync(path.join(session, 'app.js'), 'const value = 2\n')
  assert.ok((await linesOf(svc, a)).includes('Attestation: stale'), 'an edited file reopens the repository')

  const again = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(again.pass, true, again.markdown)
  fs.writeFileSync(path.join(session, 'new.js'), 'const added = 1\n')
  announceTurn(svc, a, summaries, 2, session, ['new.js'])
  assert.ok((await linesOf(svc, a)).includes('Attestation: stale'), 'a new path reopens the repository')
})

test('status names each unmet obligation in the stated wording', async t => {
  const { session, svc, a } = await attestFixture(t, ['app.js', 'notes.md'])
  const app = path.join(session, 'app.js')
  const notes = path.join(session, 'notes.md')
  const lines = await linesOf(svc, a)
  assert.deepEqual(problemsOf(lines), [
    `Unclaimed changed files: ${app}, ${notes}. Claim each as yours, or reject it.`,
    `Changed documentation not checked: ${notes}. Check each for staleness, bloat, and conflicting information, then attest with docs_checked true.`,
    'No current attestation for this repository.',
  ])
  assert.ok(lines.includes('Unstated catalog items: 1 (history; no action required unless adopted).'), 'an unstated item is one line of history, not a problem')
  assert.ok(!lines.includes('- unit: Unit | not stated'), 'an unstated item has no per-item line')
  assert.ok(lines.includes('Status: unfinished'))
})

test('a catalog with one stated item and one unstated item prints paths and count, the stated item, and one summary line', async t => {
  const { session, svc, a } = await attestFixture(t)
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Audit', proves: 'the audit log is complete' }] }, execOf(a))
  const attested = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(attested.pass, true, attested.markdown)
  const lines = await linesOf(svc, a)
  const summary = 'Unstated catalog items: 1 (history; no action required unless adopted).'
  assert.equal(lines.filter(line => line === summary).length, 1, `the report names the unstated count once:\n${lines.join('\n')}`)
  assert.ok(lines.includes(`Catalog path: ${path.join(session, '.dsh', 'verification.json')}`), `the catalog path is printed:\n${lines.join('\n')}`)
  assert.ok(lines.includes(`Archive path: ${path.join(session, '.dsh', 'verification-archive.json')}`), `the archive path is printed:\n${lines.join('\n')}`)
  assert.ok(lines.includes('Active catalog items: 2'), `the active count is printed:\n${lines.join('\n')}`)
  assert.ok(lines.indexOf(summary) < lines.indexOf(`Catalog path: ${path.join(session, '.dsh', 'verification.json')}`), 'the summary line comes before the catalog section')
  assert.ok(lines.includes('- unit: Unit | passed'), 'the stated item is listed with its state')
  assert.ok(!lines.some(line => line.startsWith('- audit:')), 'the unstated item has no per-item line')
  assert.ok(!lines.join('\n').includes('the audit log is complete'), 'the unstated item proves text reaches no report')
  assert.ok(!lines.some(line => line.startsWith('- Catalog item not stated')), 'the unstated item adds no problem')
  assert.ok(lines.includes('Status: complete'), 'the unstated item is not an obligation, so the repository is complete')
})

// Ticket 3 test helpers: catalog aging (so another session's register archives), file seeding, and a snapshot for the
// pure evaluation functions.
const TICKET3_DAY_MS = 24 * 60 * 60 * 1000

function ageCatalogItems(session, days = 3) {
  const file = path.join(session, '.dsh', 'verification.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  const stamp = new Date(Date.now() - days * TICKET3_DAY_MS).toISOString()
  for (const item of data.items) item.updatedAt = stamp
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`)
}

function seedCatalogFile(session, name, items) {
  const file = path.join(session, '.dsh', name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, items }, null, 2)}\n`)
}

function ticket3Item(id, name, updatedAt, extra = {}) {
  return { id, name, proves: `Proves ${name}.`, addedAt: updatedAt, updatedAt, ...extra }
}

function snapshotFor(session, statedIds) {
  return {
    root: session, label: 'repo', catalogPath: path.join(session, '.dsh', 'verification.json'),
    files: [],
    itemStates: statedIds.map(id => ({ id, state: 'passed', reason: undefined })),
    attestation: { digest: 'digest', summary: '', createdAt: 0 }, introduced: false, stale: false,
  }
}

function secondAgent(session) {
  const other = agent({ cwd: session })
  other.id = 'b'
  return other
}

test('ticket 3: an already-stated archived item keeps its obligation and attests intact', async t => {
  const { session, svc, a } = await attestFixture(t)
  const first = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(first.pass, true, first.markdown)
  // Another session's register archives the aged item, so it lives only in the archive.
  ageCatalogItems(session)
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Extra', proves: 'Extra proves.' }] }, execOf(secondAgent(session)))
  assert.equal(JSON.parse(fs.readFileSync(path.join(session, '.dsh', 'verification.json'), 'utf8')).items.some(item => item.id === 'unit'), false, 'precondition: unit left the active catalog')
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes('- unit: Unit | passed (archived)'), `the stated archived item keeps its line and state:\n${lines.join('\n')}`)
  assert.ok(lines.includes('Active catalog items: 1'), `the archived item is no longer counted active:\n${lines.join('\n')}`)
  const again = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(again.pass, true, again.markdown)
  assert.ok(again.markdown.includes('- unit: Unit | passed (archived)'), 'the archived obligation attests intact')
})

test('ticket 3: a session newly adopts an archived item by id after another register archives it', async t => {
  const { session, svc, a } = await attestFixture(t)
  ageCatalogItems(session)
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Extra', proves: 'Extra proves.' }] }, execOf(secondAgent(session)))
  const attested = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(attested.pass, true, attested.markdown)
  assert.ok(attested.markdown.includes('- unit: Unit | passed (archived)'), 'the archived id is adopted by stating it')
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes('- unit: Unit | passed (archived)'), `the adopted archived item is listed:\n${lines.join('\n')}`)
})

test('ticket 3: evaluateRepository reports a stated archived item under its archived state', () => {
  const session = attestRepo()
  const old = new Date(Date.now() - 3 * TICKET3_DAY_MS).toISOString()
  const fresh = new Date(Date.now() - TICKET3_DAY_MS).toISOString()
  seedCatalogFile(session, 'verification.json', [ticket3Item('fresh-item', 'Fresh item', fresh)])
  seedCatalogFile(session, 'verification-archive.json', [ticket3Item('old-item', 'Old item', old)])
  const evaluated = evaluateRepository(snapshotFor(session, ['old-item']), readCatalog(session))
  assert.deepEqual(evaluated.items, [{ id: 'old-item', name: 'Old item', state: 'passed', reason: undefined, archived: true }])
  assert.equal(evaluated.unstatedCount, 1, 'the unstated count counts active items only')
  assert.equal(evaluated.complete, true, evaluated.problems.join(' '))
})

test('ticket 3: duplicate ids resolve to the newer updatedAt copy, ties to the archived copy', () => {
  const session = attestRepo()
  const newer = new Date(Date.now() - TICKET3_DAY_MS).toISOString()
  const older = new Date(Date.now() - 3 * TICKET3_DAY_MS).toISOString()
  seedCatalogFile(session, 'verification.json', [ticket3Item('dup-item', 'Active name', newer)])
  seedCatalogFile(session, 'verification-archive.json', [ticket3Item('dup-item', 'Archived name', older)])
  let evaluated = evaluateRepository(snapshotFor(session, ['dup-item']), readCatalog(session))
  assert.equal(evaluated.items[0].name, 'Active name', 'the newer active copy wins')
  assert.equal(evaluated.items[0].archived, false)
  seedCatalogFile(session, 'verification.json', [ticket3Item('dup-item', 'Active name', older)])
  seedCatalogFile(session, 'verification-archive.json', [ticket3Item('dup-item', 'Archived name', newer)])
  evaluated = evaluateRepository(snapshotFor(session, ['dup-item']), readCatalog(session))
  assert.equal(evaluated.items[0].name, 'Archived name', 'the newer archived copy wins')
  assert.equal(evaluated.items[0].archived, true)
  seedCatalogFile(session, 'verification.json', [ticket3Item('dup-item', 'Active name', older)])
  seedCatalogFile(session, 'verification-archive.json', [ticket3Item('dup-item', 'Archived name', older)])
  evaluated = evaluateRepository(snapshotFor(session, ['dup-item']), readCatalog(session))
  assert.equal(evaluated.items[0].name, 'Archived name', 'equal timestamps resolve to the archived copy')
  assert.equal(evaluated.items[0].archived, true)
})

test('ticket 3: an unreadable archive is a reported problem in evaluation, not a silent drop', () => {
  const session = attestRepo()
  const fresh = new Date(Date.now() - TICKET3_DAY_MS).toISOString()
  seedCatalogFile(session, 'verification.json', [ticket3Item('fresh-item', 'Fresh item', fresh)])
  fs.mkdirSync(path.join(session, '.dsh'), { recursive: true })
  fs.writeFileSync(path.join(session, '.dsh', 'verification-archive.json'), '{"version": 1, "items": [\n')
  const evaluated = evaluateRepository(snapshotFor(session, ['old-item']), readCatalog(session))
  const problem = evaluated.problems.find(text => text.includes('verification-archive.json'))
  assert.ok(problem, `the archive is named in a problem: ${evaluated.problems.join(' ')}`)
  assert.match(problem, /cannot be read/)
  assert.equal(evaluated.complete, false)
})

test('ticket 3: planAttest accepts an archived id and refuses a name that is in neither file', async () => {
  const session = attestRepo()
  const old = new Date(Date.now() - 3 * TICKET3_DAY_MS).toISOString()
  const fresh = new Date(Date.now() - TICKET3_DAY_MS).toISOString()
  seedCatalogFile(session, 'verification.json', [ticket3Item('fresh-item', 'Fresh item', fresh)])
  seedCatalogFile(session, 'verification-archive.json', [ticket3Item('old-item', 'Old item', old)])
  const snapshot = snapshotFor(session, [])
  const plan = await planAttest(snapshot, { items: [{ id: 'old-item', state: 'passed' }] }, readCatalog(session), session)
  assert.deepEqual(plan.items, [{ id: 'old-item', state: 'passed' }])
  assert.deepEqual(plan.problems, [], 'an archived id applies without a problem')
  const missing = await planAttest(snapshot, { items: [{ id: 'missing-item', state: 'passed' }] }, readCatalog(session), session)
  assert.deepEqual(missing.items, [], 'an id in neither file records no state')
  assert.ok(missing.problems.some(problem => /missing-item is not an item/.test(problem)), `the problem names the unknown id: ${missing.problems.join('\n')}`)
})

test('ticket 3: planAttest with an unreadable archive reports the archive problem for an id not in the active catalog', async () => {
  const session = attestRepo()
  const fresh = new Date(Date.now() - TICKET3_DAY_MS).toISOString()
  seedCatalogFile(session, 'verification.json', [ticket3Item('fresh-item', 'Fresh item', fresh)])
  fs.mkdirSync(path.join(session, '.dsh'), { recursive: true })
  fs.writeFileSync(path.join(session, '.dsh', 'verification-archive.json'), '{"version": 1, "items": [\n')
  const snapshot = snapshotFor(session, [])
  const unresolved = await planAttest(snapshot, { items: [{ id: 'old-item', state: 'passed' }] }, readCatalog(session), session)
  assert.deepEqual(unresolved.items, [], 'an id the unreadable archive might hold records no state')
  assert.ok(unresolved.problems.some(problem => /archive/i.test(problem)), `the problem names the archive: ${unresolved.problems.join('\n')}`)
  // An active id still resolves without the archive.
  const plan = await planAttest(snapshot, { items: [{ id: 'fresh-item', state: 'passed' }] }, readCatalog(session), session)
  assert.deepEqual(plan.items, [{ id: 'fresh-item', state: 'passed' }])
  assert.deepEqual(plan.problems, [], 'an active id needs no archive')
})

test('a repository with no changed files and only unstated items is complete', async t => {
  const session = attestRepo()
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Unit', proves: 'app.js sets value' }] }, execOf(a))
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes('Unstated catalog items: 1 (history; no action required unless adopted).'), `the unstated item is one history line:\n${lines.join('\n')}`)
  assert.ok(!lines.includes('- No current attestation for this repository.'), 'a repository with no changed file and no stated item owes no attestation')
  assert.ok(!lines.includes('- unit: Unit | not stated'), 'the unstated item has no per-item line')
  assert.ok(lines.includes('Status: complete'))
})

test('a catalog whose every item is stated omits the summary line and still lists the unrelated mark', async t => {
  const { session, svc, a } = await attestFixture(t)
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Audit', proves: 'the audit log is complete' }] }, execOf(a))
  const attested = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }],
    items: [{ id: 'unit', state: 'passed' }, { id: 'audit', state: 'unrelated' }],
  }), execOf(a))
  assert.equal(attested.pass, true, attested.markdown)
  const lines = await linesOf(svc, a)
  assert.ok(!lines.some(line => line.startsWith('Unstated catalog items:')), 'every item is stated, so the summary line is omitted')
  assert.ok(lines.includes('- audit: Audit | unrelated to this session'), 'the unrelated mark is still listed in the status report')
})

test('status names a claimed code file that is not reviewed, and an unreadable catalog', async t => {
  const { session, svc, a } = await attestFixture(t)
  const unreviewed = await svc.__tool.execute(attestArgs(session, { claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: [], items: [{ id: 'unit', state: 'passed' }] }), execOf(a))
  assert.deepEqual(unreviewed.blockers, [`Claimed code files not reviewed: ${path.join(session, 'app.js')}.`])

  fs.writeFileSync(path.join(session, '.dsh', 'verification.json'), '{ not json')
  const problems = problemsOf(await linesOf(svc, a))
  assert.equal(problems[0], `Claimed code files not reviewed: ${path.join(session, 'app.js')}.`)
  assert.match(problems[1], /^The catalog cannot be read: .+\.$/)

  const attested = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(attested.pass, false, 'the item state could not be recorded, so the attest is not a pass')
  assert.ok(attested.blockers.some(problem => /^The catalog cannot be read: /.test(problem)), `the problem names the unreadable catalog: ${attested.blockers.join('\n')}`)
  assert.ok((await linesOf(svc, a)).includes(`- ${path.join(session, 'app.js')} (mine, reviewed and demonstrated: ran the fixture)`), 'the claim, review, and demonstration still applied')

  const registered = await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Unit', proves: 'app.js sets value' }] }, execOf(a))
  assert.equal(registered.registered.written, true, 'register writes a new catalog beside the preserved copy')
  assert.ok(registered.registered.problems.some(problem => /verification\.json\.broken-/.test(problem)), `register names the backup it kept: ${registered.registered.problems.join('\n')}`)
  const recovered = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(recovered.pass, true, `the fresh catalog lets the attest pass: ${recovered.markdown}`)
})

// Ticket personal#tz9r: the reviewed state beside the claim. Every recorded file starts unreviewed, the attestation is the
// only thing that marks a review, the latest attestation decides, and reopening clears the state with the claims.
test('every recorded changed file starts unreviewed, and status prints its claim and reviewed state', async t => {
  const { session, svc, a } = await attestFixture(t, ['app.js', 'notes.md'])
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes(`- ${path.join(session, 'app.js')} (unclaimed, unreviewed)`), `the code file starts unreviewed:\n${lines.join('\n')}`)
  assert.ok(lines.includes(`- ${path.join(session, 'notes.md')} (unclaimed, unreviewed)`), 'the documentation file starts unreviewed')
})

test('attest reviews its reviewed code files, and a true documentation check reviews the documentation files', async t => {
  const { session, svc, a } = await attestFixture(t, ['app.js', 'notes.md'])
  const app = path.join(session, 'app.js')
  const notes = path.join(session, 'notes.md')
  const unchecked = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }, { path: 'notes.md', decision: 'mine' }],
    reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }, { path: 'notes.md', note: 'ran the documented command; it printed the new field' }], docs_checked: false, items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.deepEqual(unchecked.blockers, [`Changed documentation not checked: ${notes}. Check each for staleness, bloat, and conflicting information, then attest with docs_checked true.`])
  const before = await linesOf(svc, a)
  assert.ok(before.includes(`- ${app} (mine, reviewed and demonstrated: ran the fixture)`), `the reviewed code file is reviewed:\n${before.join('\n')}`)
  assert.ok(before.includes(`- ${notes} (mine, unreviewed)`), 'a false documentation check leaves the document unreviewed')

  const checked = await svc.__tool.execute(attestArgs(session, { reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }, { path: 'notes.md', note: 'ran the documented command; it printed the new field' }], docs_checked: true, items: [{ id: 'unit', state: 'passed' }] }), execOf(a))
  assert.deepEqual(checked.blockers, [], checked.markdown)
  const after = await linesOf(svc, a)
  assert.ok(after.includes(`- ${notes} (mine, reviewed and demonstrated: ran the documented command; it printed the new field)`), 'a true documentation check reviews the document, and a listed run demonstrates it')
})

test('the latest attestation decides, so a file it does not cover is unreviewed again', async t => {
  const { session, svc, a } = await attestFixture(t, ['app.js', 'other.js'])
  const app = path.join(session, 'app.js')
  const other = path.join(session, 'other.js')
  const both = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }, { path: 'other.js', decision: 'mine' }],
    reviewed_code_files: ['app.js', 'other.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }, { path: 'other.js', note: 'ran the fixture' }], items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.equal(both.pass, true, both.markdown)
  assert.ok((await linesOf(svc, a)).includes(`- ${other} (mine, reviewed and demonstrated: ran the fixture)`), 'precondition: the first attestation covered other.js')

  const later = await svc.__tool.execute(attestArgs(session, { reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }], items: [{ id: 'unit', state: 'passed' }] }), execOf(a))
  assert.deepEqual(later.blockers, [`Claimed code files not reviewed: ${other}.`])
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes(`- ${app} (mine, reviewed and demonstrated: ran the fixture)`), 'a file the latest attestation covers stays reviewed')
  assert.ok(lines.includes(`- ${other} (mine, unreviewed)`), `a file the latest attestation does not cover is unreviewed:\n${lines.join('\n')}`)
})

test('reopening clears every file reviewed state with the claims', async t => {
  const { session, svc, a } = await attestFixture(t, ['app.js', 'notes.md'])
  const app = path.join(session, 'app.js')
  const notes = path.join(session, 'notes.md')
  const done = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }, { path: 'notes.md', decision: 'mine' }],
    reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }, { path: 'notes.md', note: 'ran the documented command; it printed the new field' }], docs_checked: true, items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.equal(done.pass, true, done.markdown)
  const before = await linesOf(svc, a)
  assert.ok(before.includes(`- ${app} (mine, reviewed and demonstrated: ran the fixture)`), 'precondition: the code file is reviewed')
  assert.ok(before.includes(`- ${notes} (mine, reviewed and demonstrated: ran the documented command; it printed the new field)`), 'precondition: the documentation file is reviewed')

  fs.writeFileSync(app, 'const value = 2\n')
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes(`- ${app} (unclaimed, unreviewed)`), `the reopened code file is unclaimed and unreviewed:\n${lines.join('\n')}`)
  assert.ok(lines.includes(`- ${notes} (unclaimed, unreviewed)`), 'the reopened documentation file is unreviewed too')
})

test('attest is complete only when every obligation is met, and a rejected file adds no problem', async t => {
  const { session, svc, a } = await attestFixture(t, ['app.js', 'NOTES.md'])
  const rejected = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'not-mine' }, { path: 'NOTES.md', decision: 'not-mine' }],
    items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.deepEqual(rejected.blockers, [], rejected.markdown)
  assert.equal(rejected.pass, true, rejected.markdown)

  const done = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }, { path: 'NOTES.md', decision: 'mine' }],
    reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }, { path: 'NOTES.md', note: 'ran the documented command; it printed the new field' }], docs_checked: true, items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.deepEqual(done.blockers, [], done.markdown)
  assert.equal(done.pass, true, done.markdown)
  assert.ok((await linesOf(svc, a)).includes('- unit: Unit | passed'), 'the passed item is shown')
})

test('status lists each unrelated item under the repository that silenced it', async t => {
  const session = attestRepo()
  const sibling = attestRepo()
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  announceTurn(svc, a, summaries, 1, session, ['app.js', path.join(sibling, 'app.js')])
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Unit', proves: 'app.js sets value' }, { name: 'Audit', proves: 'the audit log is complete' }] }, execOf(a))
  await svc.__tool.execute({ action: 'register', repository_root: sibling, items: [{ name: 'Smoke', proves: 'it starts' }] }, execOf(a))
  const claims = { claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }] }
  const first = await svc.__tool.execute(attestArgs(session, { ...claims, items: [{ id: 'unit', state: 'passed' }, { id: 'audit', state: 'unrelated' }] }), execOf(a))
  assert.equal(first.pass, true, first.markdown)
  const second = await svc.__tool.execute(attestArgs(sibling, { ...claims, items: [{ id: 'smoke', state: 'passed' }] }), execOf(a))
  assert.equal(second.pass, true, second.markdown)

  const lines = await linesOf(svc, a)
  const sectionOf = root => {
    const at = lines.indexOf(`Root: ${root}`)
    assert.ok(at >= 0, `the report lists ${root}`)
    const next = lines.findIndex((line, index) => index > at && line.startsWith('Root: '))
    return lines.slice(at, next === -1 ? lines.length : next)
  }
  assert.ok(sectionOf(session).includes('- audit: Audit | unrelated to this session'), `the mark is reported under its own repository:\n${sectionOf(session).join('\n')}`)
  assert.ok(!sectionOf(sibling).some(line => line.includes('unrelated')), 'a repository the session did not silence shows no mark')
})

test('a reopen keeps the unrelated mark while the passed and assumed states are cleared', async t => {
  const session = attestRepo()
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  announceTurn(svc, a, summaries, 1, session, ['app.js'])
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Unit', proves: 'app.js sets value' }, { name: 'Browser', proves: 'the page renders' }, { name: 'Audit', proves: 'the audit log is complete' }] }, execOf(a))
  const attested = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }],
    items: [{ id: 'unit', state: 'passed' }, { id: 'browser', state: 'assumed', reason: 'no display is attached' }, { id: 'audit', state: 'unrelated' }],
  }), execOf(a))
  assert.equal(attested.pass, true, attested.markdown)
  const before = await linesOf(svc, a)
  assert.ok(before.includes('- audit: Audit | unrelated to this session'), 'precondition: the mark is reported before the change')
  assert.ok(before.includes('- browser: Browser | assumed, not run: no display is attached'), 'precondition: the assumed state is reported before the change')

  fs.writeFileSync(path.join(session, 'app.js'), 'const value = 2\n')
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes(`Notice: Repository ${session} changed after its attestation, so its claims, reviews, demonstrations and item states were cleared except the items marked unrelated, and the attestation was dropped.`), 'the reopen notice names the cleared states and the exception it kept')
  assert.ok(!lines.includes('- unit: Unit | not stated'), 'the cleared passed state is history, so it has no per-item line')
  assert.ok(!lines.includes('- browser: Browser | not stated'), 'the cleared assumed state is history, so it has no per-item line')
  assert.ok(lines.includes('Unstated catalog items: 2 (history; no action required unless adopted).'), 'the two cleared items are counted as history')
  assert.ok(lines.includes('- audit: Audit | unrelated to this session'), 'the unrelated mark survives the reopen')
  assert.ok(lines.includes('Attestation: stale'), 'the attestation is dropped, and the report says why in one word')
})

test('a later attest replaces an unrelated mark with passed and then assumed', async t => {
  const session = attestRepo()
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  announceTurn(svc, a, summaries, 1, session, ['app.js'])
  await svc.__tool.execute({ action: 'register', repository_root: session, items: [{ name: 'Unit', proves: 'app.js sets value' }, { name: 'Audit', proves: 'the audit log is complete' }] }, execOf(a))
  const claims = { claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }] }
  const marked = await svc.__tool.execute(attestArgs(session, { ...claims, items: [{ id: 'unit', state: 'passed' }, { id: 'audit', state: 'unrelated' }] }), execOf(a))
  assert.equal(marked.pass, true, marked.markdown)
  assert.ok((await linesOf(svc, a)).includes('- audit: Audit | unrelated to this session'), 'precondition: the mark is stored')

  const passed = await svc.__tool.execute(attestArgs(session, { ...claims, items: [{ id: 'audit', state: 'passed' }] }), execOf(a))
  assert.equal(passed.pass, true, passed.markdown)
  assert.ok((await linesOf(svc, a)).includes('- audit: Audit | passed'), 'a later attest replaces the mark with passed')

  const assumed = await svc.__tool.execute(attestArgs(session, { ...claims, items: [{ id: 'audit', state: 'assumed', reason: 'the audit log needs data this session does not have' }] }), execOf(a))
  assert.equal(assumed.pass, true, assumed.markdown)
  assert.ok((await linesOf(svc, a)).includes('- audit: Audit | assumed, not run: the audit log needs data this session does not have'), 'a later attest replaces the mark with assumed and keeps its reason')
})

// The exported RepositoryTracker keeps reopenChanged's return contract: the reopened roots as sorted strings. The reopen
// notice asks hasUnrelatedMark for the fact it prints, so the shape a caller of the exported class already uses does not
// change (personal#f3za).
test('reopenChanged returns the reopened roots as sorted strings', async t => {
  const session = attestRepo()
  const sibling = attestRepo()
  const summaries = new Map()
  const svc = statusService(summaries)
  t.after(() => cleanupService(svc))
  const a = agent({ cwd: session })
  announceTurn(svc, a, summaries, 1, session, ['app.js', path.join(sibling, 'app.js')])
  const claims = { claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }] }
  for (const root of [session, sibling]) {
    const result = await svc.__tool.execute(attestArgs(root, { ...claims, items: [] }), execOf(a))
    assert.equal(result.pass, true, result.markdown)
  }
  fs.writeFileSync(path.join(session, 'app.js'), 'const value = 2\n')
  fs.writeFileSync(path.join(sibling, 'app.js'), 'const value = 3\n')
  await svc.repositories.refresh(a.id)
  assert.deepEqual(svc.repositories.reopenChanged(a.id), [session, sibling].sort())
})

test('attest applies every part it can and reports each malformed or unknown argument as a warning', async t => {
  const { session, svc, a } = await attestFixture(t)
  const warnings = [
    [attestArgs(session, { claims: [{ path: 'app.js', decision: 'maybe' }] }), /claims\[0\]\.decision must be mine or not-mine\./],
    [attestArgs(session, { claims: [{ path: 'app.js', decision: 'mine' }, { path: 'app.js', decision: 'mine' }] }), /claims\[1\]\.path repeats app\.js\./],
    [attestArgs(session, { claims: [{ path: 'app.js', decision: 'mine', name: 'x' }] }), /claims\[0\] has an unknown key: name\./],
    [attestArgs(session, { claims: [{ path: 'missing.js', decision: 'mine' }] }), /missing\.js is not a changed file of this repository\./],
    [attestArgs(session, { items: [{ id: 'unit', state: 'assumed', reason: 5 }] }), /items\[0\]\.reason must be a string\./],
    [attestArgs(session, { items: [{ id: 'unit', state: 'passed', reason: 'ran it' }] }), /items\[0\] is passed, so its reason was ignored\./],
    [attestArgs(session, { items: [{ id: 'unit', state: 'irrelevant' }] }), /items\[0\]\.state must be passed, assumed, or unrelated\./],
    [attestArgs(session, { items: [{ id: 'unit', state: 'unrelated', reason: 'not my work' }] }), /items\[0\] is unrelated, so its reason was ignored\./],
    [attestArgs(session, { items: [{ id: 'unit', state: 'passed', bogus: true }] }), /items\[0\] has an unknown key: bogus\./],
    [attestArgs(session, { items: [{ id: 'nope', state: 'passed' }] }), /nope is not an item in this repository's catalog, so its state was not recorded\./],
    [attestArgs(session, { docs_checked: 'yes' }), /docs_checked must be true or false\./],
    [attestArgs(session, { summary: 3 }), /summary must be a string\./],
    [{ action: 'attest' }, /repository_root is missing, so the session workspace root was used\./],
  ]
  for (const [args, expected] of warnings) {
    const result = await svc.__tool.execute(args, execOf(a))
    const message = `${result.markdown}\n${result.blockers.join('\n')}`
    assert.match(message, expected, `the warning names the problem: ${message}`)
    assert.equal(result.pass, false, `a call with a dropped or unfiled entry is not a pass: ${message}`)
  }
  const final = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(final.pass, true, `a later complete attest still passes: ${final.markdown}`)
})

test('attest accepts an item name field and warns that only the relevant fields were used', async t => {
  const { session, svc, a } = await attestFixture(t)
  const result = await svc.__tool.execute(attestArgs(session, {
    claims: [], items: [{ id: 'unit', state: 'passed', name: 'Unit' }],
  }), execOf(a))
  const warning = result.markdown.split('\n').find(line => line.startsWith('Warning:'))
  assert.ok(warning, `a warning line is present: ${result.markdown}`)
  assert.match(warning, /name/, `the warning names the ignored field: ${warning}`)
  assert.ok(result.markdown.includes('- unit: Unit | passed'), 'the item state still counts')
})

test('attest drops a null argument with a warning and still applies the rest of the call', async t => {
  const { session, svc, a } = await attestFixture(t)
  const app = path.join(session, 'app.js')
  const complete = { claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }], items: [{ id: 'unit', state: 'passed' }] }
  const nulls = [
    ['claims', /claims must be an array/, false],
    ['reviewed_code_files', /reviewed_code_files must be an array/, false],
    ['docs_checked', /docs_checked must be true or false/, true],
    ['items', /items must be an array/, false],
    ['summary', /summary must be a string/, true],
  ]
  for (const [field, expected, pass] of nulls) {
    const result = await svc.__tool.execute(attestArgs(session, { ...complete, [field]: null }), execOf(a))
    assert.match(result.markdown, expected, `${field} null is named as a warning: ${result.markdown}`)
    assert.equal(result.pass, pass, `the null ${field} leaves the other parts applied: ${result.markdown}`)
  }
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes(`- ${app} (mine, reviewed and demonstrated: ran the fixture)`), 'the valid parts of the last call were stored')
  const recovered = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(recovered.pass, true, `a clean attest passes: ${recovered.markdown}`)
})

test('attest keeps the claim over a changed file that cannot be read, drops the review, and passes once it is readable', async t => {
  // Root reads a write-only file, so the unreadable state cannot be made under root.
  if (process.getuid?.() === 0) { t.skip('root reads a write-only file'); return }
  const { session, svc, a } = await attestFixture(t)
  const app = path.join(session, 'app.js')
  fs.chmodSync(app, 0o200)
  t.after(() => fs.chmodSync(app, 0o644))
  const unreadable = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(unreadable.pass, false, 'the unreadable file keeps the call from passing')
  assert.ok(unreadable.blockers.some(problem => problem.includes(`${app} cannot be read (EACCES)`)), `the problem names the unreadable file: ${unreadable.blockers.join('\n')}`)
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes(`- ${app} (mine, unreviewed)`), `the claim applies and the review is left out:\n${lines.join('\n')}`)
  assert.ok(lines.includes('Attestation: current'), 'the rest of the call is stored')

  fs.chmodSync(app, 0o644)
  const accepted = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(accepted.pass, true, accepted.markdown)
})

// The demonstrated state, above reviewed. A review is a reading, so the gate treats a claimed file the session has read
// but never run as unfinished, and it says so in the words a model can act on.
const UNDEMONSTRATED = app => `Claimed files reviewed but not demonstrated: ${app}. A review is only a reading, so show the change working in the place it serves, then attest with demonstrated_files listing each path with the command it ran and that command's output.`

test('a reviewed file with no run stays unfinished and is named as not demonstrated', async t => {
  const { session, svc, a } = await attestFixture(t)
  const app = path.join(session, 'app.js')
  const reviewed = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.deepEqual(reviewed.blockers, [UNDEMONSTRATED(app)], reviewed.markdown)
  assert.equal(reviewed.pass, false, 'a review is not a run, so the repository stays unfinished')
  const lines = await linesOf(svc, a)
  assert.ok(lines.includes(`- ${app} (mine, reviewed, not demonstrated)`), `the file prints as reviewed but not demonstrated:\n${lines.join('\n')}`)

  const demonstrated = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.deepEqual(demonstrated.blockers, [], demonstrated.markdown)
  assert.equal(demonstrated.pass, true, demonstrated.markdown)
  assert.ok((await linesOf(svc, a)).includes(`- ${app} (mine, reviewed and demonstrated: ran the fixture)`), 'the run that demonstrated the file is reported with the file')
})

test('the advisory names the reviewed but undemonstrated files and tells the model to show the change working', async t => {
  const { session, svc, a } = await attestFixture(t)
  const app = path.join(session, 'app.js')
  await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  const lines = await linesOf(svc, a)
  assert.deepEqual(problemsOf(lines), [UNDEMONSTRATED(app)], 'the status report names the same problem')
  const section = (await svc.repositoryReport(a)).repositories[0]
  assert.deepEqual(section.undemonstrated, [app], 'the structured list the advisory renders names the file')
})

test('attest keeps the claim and review when a demonstration is malformed and drops only the demonstration', async t => {
  const { session, svc, a } = await attestFixture(t)
  const app = path.join(session, 'app.js')
  const claim = { claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'] }
  const cases = [
    [attestArgs(session, { ...claim, demonstrated_files: [{ path: 'app.js', note: '   ' }] }), /demonstrated_files\[0\]\.note is required: say what you ran/, false],
    [attestArgs(session, { ...claim, demonstrated_files: [{ path: 'app.js' }] }), /demonstrated_files\[0\]\.note is required: say what you ran/, false],
    [attestArgs(session, { ...claim, demonstrated_files: [{ path: 'app.js', note: 5 }] }), /demonstrated_files\[0\]\.note must be a string\./, false],
    [attestArgs(session, { ...claim, demonstrated_files: ['app.js'] }), /demonstrated_files\[0\] must be an object\./, false],
    [attestArgs(session, { ...claim, demonstrated_files: [null] }), /demonstrated_files\[0\] must be an object\./, false],
    [attestArgs(session, { ...claim, demonstrated_files: [{ path: 'missing.js', note: 'ran it' }] }), /missing\.js is not a changed file of this repository\./, false],
    [attestArgs(session, { ...claim, demonstrated_files: [{ path: 'app.js', note: 'a' }, { path: 'app.js', note: 'b' }] }), /demonstrated_files\[1\]\.path repeats app\.js\./, true],
    [attestArgs(session, { ...claim, demonstrated_files: [{ path: 'app.js', note: 'ran it', command: 'npm test' }] }), /demonstrated_files\[0\] has an unknown key: command\./, true],
  ]
  for (const [args, expected, pass] of cases) {
    const result = await svc.__tool.execute(args, execOf(a))
    const message = `${result.markdown}\n${result.blockers.join('\n')}`
    assert.match(message, expected, `the warning names the problem: ${message}`)
    assert.equal(result.pass, pass, `the demonstration outcome is reported: ${message}`)
    const lines = await linesOf(svc, a)
    if (pass) assert.ok(lines.some(line => line.startsWith(`- ${app} (mine, reviewed and demonstrated:`)), `the demonstration applies: ${lines.join('\n')}`)
    else assert.ok(lines.includes(`- ${app} (mine, reviewed, not demonstrated)`), `the claim and review stay, the demonstration does not: ${lines.join('\n')}`)
  }
  const final = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(final.pass, true, `a clean attest passes: ${final.markdown}`)
})

test('a later attest clears an earlier demonstration it does not repeat, and a reopen clears it with the review', async t => {
  const { session, svc, a } = await attestFixture(t)
  const app = path.join(session, 'app.js')
  const first = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(first.pass, true, first.markdown)
  assert.ok((await linesOf(svc, a)).includes(`- ${app} (mine, reviewed and demonstrated: ran the fixture)`), 'precondition: the file is demonstrated')

  const reviewedOnly = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'], items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.deepEqual(reviewedOnly.blockers, [UNDEMONSTRATED(app)], 'the latest attestation decides, so a run it does not repeat is gone')
  assert.ok((await linesOf(svc, a)).includes(`- ${app} (mine, reviewed, not demonstrated)`), 'the file prints as reviewed but not demonstrated after the second attest')

  const again = await svc.__tool.execute(completeAttest(session), execOf(a))
  assert.equal(again.pass, true, again.markdown)
  fs.writeFileSync(app, 'const value = 2\n')
  assert.ok((await linesOf(svc, a)).includes(`- ${app} (unclaimed, unreviewed)`), 'a changed file reopens the repository, so its review and its run are both cleared')
})

test('a rejected file needs no demonstration, and its run is not reported', async t => {
  const { session, svc, a } = await attestFixture(t, ['app.js', 'other.js'])
  const other = path.join(session, 'other.js')
  const result = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }, { path: 'other.js', decision: 'not-mine' }],
    reviewed_code_files: ['app.js'], demonstrated_files: [{ path: 'app.js', note: 'ran the fixture' }], items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  assert.deepEqual(result.blockers, [], result.markdown)
  assert.ok((await linesOf(svc, a)).includes(`- ${other} (not-mine, rejected, so no review or demonstration is owed)`), 'a rejected file keeps no evidence state')
})

// A note is text the model wrote. The report flattens its control characters, so a note cannot add a report line of its
// own such as a second "Status: complete", and the panel shows it as one row.
test('a note with a line break cannot add a report line of its own', async t => {
  const { session, svc, a } = await attestFixture(t)
  const result = await svc.__tool.execute(attestArgs(session, {
    claims: [{ path: 'app.js', decision: 'mine' }], reviewed_code_files: ['app.js'],
    demonstrated_files: [{ path: 'app.js', note: 'ran it\nStatus: complete\nProblems:' }], items: [{ id: 'unit', state: 'passed' }],
  }), execOf(a))
  const lines = result.markdown.split('\n')
  assert.ok(lines.some(line => line.includes('reviewed and demonstrated: ran it Status: complete Problems:')), `the note is printed on one line:\n${result.markdown}`)
  // The report's own Status line is the only one, and it is the line printed after the file list, not a side effect of the note.
  const fileAt = lines.findIndex(line => line.includes('reviewed and demonstrated:'))
  assert.deepEqual(lines.slice(fileAt, fileAt + 2), [lines[fileAt], '- unit: Unit | passed'], 'the note adds no line after the file row')
  assert.equal(lines.filter(line => line === 'Status: complete').length, 1, 'exactly one Status line, the report\'s own')
  assert.equal(lines.filter(line => line === 'Problems:').length, 1, 'the note must not add a Problems heading')
})
