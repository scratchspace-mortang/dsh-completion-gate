import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CompletionGateService } from '../lib/index.js'
import { userMessage } from './user-message.mjs'

// Model claim route (ticket jwap): a claim names a file with no record entry and the gate files it
// under its owning root, admitting a previously unseen root explicitly. Credited writes still file
// unclaimed and a parent attestation over another writer's bytes records mine adoption. Register scope
// stays separate and unchanged.
const workRoot = path.join(os.homedir(), 'Trash', '3t34-tests')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function tempRepo() {
  fs.mkdirSync(workRoot, { recursive: true })
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'cg-claim-')))
  git(dir, ['init', '-q', '.'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'test'])
  fs.writeFileSync(path.join(dir, 'app.js'), 'const value = 1\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

function writeUnitCatalog(repo) {
  fs.mkdirSync(path.join(repo, '.dsh'), { recursive: true })
  const stamp = '2026-11-07T00:00:00.000Z'
  fs.writeFileSync(path.join(repo, '.dsh', 'verification.json'), `${JSON.stringify({ version: 1, items: [{ id: 'unit', name: 'Unit', proves: 'file works', addedAt: stamp, updatedAt: stamp }] }, null, 2)}\n`)
}

function recorder(entries = new Map()) {
  return {
    entries,
    summary(sessionId, seq) { return entries.get(`${sessionId}:${seq}`) },
    async diff() { return undefined },
  }
}

let published = 0
function service({ workspaceChanges = recorder(), settingsDir = null } = {}) {
  fs.mkdirSync(workRoot, { recursive: true })
  const dir = settingsDir ?? fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'cg-claim-settings-')))
  const listeners = new Map()
  const off = () => () => {}
  const ctx = {
    reflect: { get: name => (name === 'workspaceChanges' ? workspaceChanges : undefined) },
    on: (name, listener) => { listeners.set(name, listener); return off() },
    provide: off, tools: { register: off }, commands: { register: off }, systemPrompt: { section: off }, webServer: { register: off },
  }
  const instance = new CompletionGateService(ctx, {}, { settingsPath: path.join(dir, 'settings.json') })
  instance.__testSettingsDir = dir
  instance.start()
  instance.publish = (session, type, data) => {
    const id = typeof session === 'string' ? session : session.id
    listeners.get('session/event')(
      typeof session === 'string' ? { id } : session,
      { type, seq: ++published, time: Date.now(), data },
    )
  }
  instance.disposeSession = async (id, cwd = '') => { await listeners.get('session/disposed')({ id, header: cwd ? { cwd } : {} }) }
  return instance
}

function sessionOf(id, header = {}) { return { id, header } }
function parentOf(cwd, id = 'parent-1') { return sessionOf(id, { cwd }) }
function childOf(cwd, parentSession, id, depth) { return sessionOf(id, { cwd, parentSession, origin: 'subagent', delegationDepth: depth }) }
function agentFor(cwd, id = 'parent-1') {
  const steers = [], followups = []
  return { id, session: { header: { cwd } }, steer: m => steers.push(m), followup: m => followups.push(m), steers, followups }
}

const file = p => ({ path: p, display: p, added: 1, deleted: 0 })

function writerTurn(svc, writer, turn, args, { end = true } = {}) {
  const id = writer.id
  svc.publish(writer, 'turn/start', { turn })
  svc.publish(writer, 'tool/call', { turn, name: 'write', arguments: JSON.stringify({ file_path: args, content: 'x\n' }) })
  if (end) svc.publish(writer, 'turn/end', { turn })
}

function parentIdleTurn(svc, parent, turn) {
  svc.publish(parent, 'turn/start', { turn })
  svc.publish(parent, 'user/message', userMessage(parent.id, turn))
  svc.publish(parent, 'turn/end', { turn })
}

function announceParentTurn(svc, parent, turn, files, cwd, calls = files.map(entry => entry.path), total = files.length) {
  const id = typeof parent === 'string' ? parent : parent.id
  svc.publish(parent, 'turn/start', { turn })
  svc.publish(parent, 'user/message', userMessage(id, turn))
  for (const call of calls) svc.publish(parent, 'tool/call', { turn, name: 'write', arguments: JSON.stringify({ file_path: call, content: 'x\n' }) })
  svc.publish(parent, 'workspace/changes', { turn })
  svc.changeService().entries.set(`${id}:${published}`, { turn, cwd, files, total, added: files.length, deleted: 0 })
  svc.publish(parent, 'turn/end', { turn })
}

function filesOf(report) {
  return report.repositories.flatMap(repo => repo.files.map(entry => entry.absolute)).sort()
}

// The attest-to-status path for a claimed file: an incomplete attest (claim only) names the review and
// demonstration obligations, and the complete attest (claim, review, demonstration) is complete in status.
async function assertClaimToComplete(svc, agent, root, claimPath, claimAbsolute) {
  const claimed = await svc.attest(agent, {
    action: 'attest', repository_root: root,
    claims: [{ path: claimPath, decision: 'mine' }],
    items: [],
  })
  assert.equal(claimed.pass, false, 'a claim alone owes review and demonstration')
  assert.ok(claimed.blockers.some(b => b.startsWith('Claimed code files not reviewed:')), claimed.markdown)
  assert.ok(claimed.blockers.some(b => b.startsWith('Claimed files reviewed but not demonstrated:')) === false, 'undemonstrated appears only once reviewed')
  const reviewed = await svc.attest(agent, {
    action: 'attest', repository_root: root,
    reviewed_code_files: [claimPath],
    items: [],
  })
  assert.ok(reviewed.blockers.some(b => b.startsWith('Claimed files reviewed but not demonstrated:')), reviewed.markdown)
  const done = await svc.attest(agent, {
    action: 'attest', repository_root: root,
    reviewed_code_files: [claimPath],
    demonstrated_files: [{ path: claimPath, note: 'ran the fixture' }],
    items: [],
  })
  assert.equal(done.pass, true, done.markdown)
  const report = await svc.repositoryReport(agent)
  const repo = report.repositories.find(r => r.root === root)
  assert.ok(repo, 'status lists the claimed repository')
  assert.ok(report.repositories.some(r => r.files.some(f => f.absolute === claimAbsolute && f.claim === 'mine' && f.reviewed && f.demonstrated)), 'status shows the file mine, reviewed, and demonstrated')
  assert.equal(repo.complete, true, 'the claimed repository is complete in status')
}

// A claim naming a path with no record entry files it.
test('a claim naming a path with no record entry files it', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shell.js'), 'export const shell = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(before.repositories, [], 'no record entry files nothing')
  await assertClaimToComplete(svc, agent, repo, 'shell.js', path.join(repo, 'shell.js'))
})

// A claim naming a path outside the covered repo files it under its owning root, including a previously unseen owning
// root, and register accepts that root too instead of refusing it.
test('a claim naming a sibling path files it under the unseen sibling root, and register accepts that root', async t => {
  const repo = tempRepo()
  const sibling = tempRepo()
  const sibFile = path.join(sibling, 'sib.js')
  fs.writeFileSync(sibFile, 'export const sib = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const registered = await svc.register(agent, { repository_root: sibling, items: [{ name: 'Smoke', proves: 'it starts' }] })
  assert.equal(registered.written, true, 'register accepts a root with no prior entry')
  assert.equal(JSON.parse(fs.readFileSync(path.join(sibling, '.dsh', 'verification.json'), 'utf8')).items[0].id, 'smoke', 'the sibling catalog holds the item')
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(before.repositories.map(repo => repo.root), [sibling], 'register records the sibling root, with no changed file yet')
  assert.deepEqual(before.repositories[0].files, [], 'no prior entry files nothing for the sibling')
  const claimed = await svc.attest(agent, {
    action: 'attest', repository_root: sibling,
    claims: [{ path: sibFile, decision: 'mine' }],
    items: [],
  })
  assert.equal(claimed.pass, false, 'the claim alone owes review and demonstration')
  assert.ok(claimed.blockers.some(b => b.startsWith('Claimed code files not reviewed:')), claimed.markdown)
  const done = await svc.attest(agent, {
    action: 'attest', repository_root: sibling,
    reviewed_code_files: [sibFile],
    demonstrated_files: [{ path: sibFile, note: 'ran the fixture' }],
    items: [],
  })
  assert.equal(done.pass, true, done.markdown)
  const report = await svc.repositoryReport(agent)
  assert.ok(report.repositories.some(r => r.root === sibling && r.files.some(f => f.absolute === sibFile && f.claim === 'mine')), 'the claimed file files under the sibling root')
  assert.equal(report.repositories.find(r => r.root === sibling).complete, true, 'the sibling repository is complete')
})

// Crediting a descendant only files the path unclaimed (child).
test('a credited child write files unclaimed', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'child.js'), 'const child = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(svc, parent, 1)
  writerTurn(svc, child, 1, 'child.js')
  const report = await svc.repositoryReport(agentFor(repo, parent.id))
  assert.deepEqual(filesOf(report), [path.join(repo, 'child.js')])
  assert.equal(report.repositories[0].files[0].claim, 'unclaimed', 'crediting files the path unclaimed')
})

// Crediting a descendant only files the path unclaimed (grandchild).
test('a credited grandchild write files unclaimed under the top parent', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'gc.js'), 'const gc = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  const gc = childOf(repo, child.id, 'gc-1', 2)
  svc.publish(child, 'turn/start', { turn: 1 })
  parentIdleTurn(svc, parent, 1)
  writerTurn(svc, gc, 1, 'gc.js')
  const report = await svc.repositoryReport(agentFor(repo, parent.id))
  assert.deepEqual(filesOf(report), [path.join(repo, 'gc.js')])
  assert.equal(report.repositories[0].files[0].claim, 'unclaimed', 'crediting files the path unclaimed')
})

// A stranger session is nobody's descendant, so its writes never file.
test('a stranger write never files', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'stranger.js'), 'const stranger = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  const stranger = sessionOf('stranger-1', { cwd: repo })
  parentIdleTurn(svc, parent, 1)
  writerTurn(svc, stranger, 1, 'stranger.js')
  const report = await svc.repositoryReport(agentFor(repo, parent.id))
  assert.deepEqual(report.repositories, [], 'a stranger write must not be adopted')
})

// A successful parent mine over a child file needs recorded adoption (no claim refused, positive accepted).
test('a parent mine over a child file without adoption stays unfinished, with adoption is accepted', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'child.js'), 'const child = 1\n')
  writeUnitCatalog(repo)
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(svc, parent, 1)
  writerTurn(svc, child, 1, 'child.js')
  const agent = agentFor(repo, parent.id)
  const base = {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'child.js', decision: 'mine' }],
    reviewed_code_files: ['child.js'],
    demonstrated_files: [{ path: 'child.js', note: 'ran the fixture' }],
    items: [{ id: 'unit', state: 'passed' }],
  }
  const unadopted = await svc.attest(agent, base)
  assert.equal(unadopted.pass, false, 'no adoption leaves the repository unfinished')
  assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
  const done = await svc.attest(agent, { ...base, adopted_files: ['child.js'] })
  assert.equal(done.pass, true, done.markdown)
  const report = await svc.repositoryReport(agent)
  assert.equal(report.repositories[0].files[0].claim, 'mine')
  assert.equal(report.repositories[0].files[0].adopted, true, 'adoption is recorded')
})

// A not-mine rejection never adopts.
test('a not-mine rejection never adopts a child file', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'child.js'), 'const child = 1\n')
  writeUnitCatalog(repo)
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(svc, parent, 1)
  writerTurn(svc, child, 1, 'child.js')
  const agent = agentFor(repo, parent.id)
  const rejected = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'child.js', decision: 'not-mine' }],
    adopted_files: ['child.js'],
    items: [{ id: 'unit', state: 'passed' }],
  })
  assert.equal(rejected.pass, true, rejected.markdown)
  const afterReject = await svc.repositoryReport(agent)
  assert.equal(afterReject.repositories[0].files[0].claim, 'not-mine')
  assert.equal(afterReject.repositories[0].files[0].adopted, false, 'not-mine never adopts')
  const laterMine = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'child.js', decision: 'mine' }],
    reviewed_code_files: ['child.js'],
    demonstrated_files: [{ path: 'child.js', note: 'ran the fixture' }],
    items: [{ id: 'unit', state: 'passed' }],
  })
  assert.equal(laterMine.pass, false, 'a later mine without adoption stays unfinished after a not-mine')
  assert.ok(laterMine.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(laterMine.problems)}`)
})

// Later content changes reopen a recorded adoption.
test('a later content change reopens a recorded adoption', async t => {
  const repo = tempRepo()
  const childFile = path.join(repo, 'child.js')
  fs.writeFileSync(childFile, 'const child = 1\n')
  writeUnitCatalog(repo)
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(svc, parent, 1)
  writerTurn(svc, child, 1, 'child.js')
  const agent = agentFor(repo, parent.id)
  const base = {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'child.js', decision: 'mine' }],
    reviewed_code_files: ['child.js'],
    demonstrated_files: [{ path: 'child.js', note: 'ran the fixture' }],
    adopted_files: ['child.js'],
    items: [{ id: 'unit', state: 'passed' }],
  }
  assert.equal((await svc.attest(agent, base)).pass, true)
  fs.writeFileSync(childFile, 'const child = 2\n')
  const report = await svc.repositoryReport(agent)
  assert.equal(report.repositories[0].files[0].claim, 'unclaimed', 'content change reopens the claims')
  assert.equal(report.repositories[0].files[0].adopted, false, 'content change reopens the adoption')
  const reopened = await svc.attest(agent, { ...base, adopted_files: undefined })
  assert.equal(reopened.pass, false, 'reopened adoption needs adopting again')
  assert.ok(reopened.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(reopened.problems)}`)
  assert.equal((await svc.attest(agent, base)).pass, true, 're-adopting after the reopen passes')
})

// An unknown item is dropped and named, and the claim it travelled with still files.
test('an unknown item is dropped while the claim it travelled with still files', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shell.js'), 'export const shell = 1\n')
  writeUnitCatalog(repo)
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const result = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'shell.js', decision: 'mine' }],
    items: [{ id: 'nope', state: 'passed' }],
  })
  assert.equal(result.pass, false, 'the dropped item state keeps the call from reporting a pass')
  assert.ok(result.problems.some(problem => /is not an item in this repository's catalog/.test(problem)), `the dropped item is named: ${JSON.stringify(result.problems)}`)
  const report = await svc.repositoryReport(agent)
  assert.equal(report.repositories[0].files[0].claim, 'mine', 'the claim still files')
})

// One named regression test each by case, asserting the public attest-to-status path.

test('regression: no record entry', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shell.js'), 'export const shell = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  await assertClaimToComplete(svc, agent, repo, 'shell.js', path.join(repo, 'shell.js'))
})

test('regression: pre-dirty file', async t => {
  const repo = tempRepo()
  // The file was dirty before the turn, so the turn record never lists it (baseline).
  fs.writeFileSync(path.join(repo, 'dirty.js'), 'export const dirty = 1\n')
  fs.writeFileSync(path.join(repo, 'other.js'), 'export const other = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  announceParentTurn(svc, parent, 1, [file('other.js')], repo)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(filesOf(before), [path.join(repo, 'other.js')], 'precondition: the pre-dirty file is baseline')
  // Attest the pre-dirty file by claim; the other recorded file is claimed too.
  const claimed = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'dirty.js', decision: 'mine' }, { path: 'other.js', decision: 'mine' }],
    items: [],
  })
  assert.equal(claimed.pass, false, 'a claim alone owes review and demonstration')
  const done = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    reviewed_code_files: ['dirty.js', 'other.js'],
    demonstrated_files: [{ path: 'dirty.js', note: 'ran the fixture' }, { path: 'other.js', note: 'ran the fixture' }],
    items: [],
  })
  assert.equal(done.pass, true, done.markdown)
  const report = await svc.repositoryReport(agent)
  const entry = report.repositories.flatMap(r => r.files).find(f => f.absolute === path.join(repo, 'dirty.js'))
  assert.equal(entry.claim, 'mine')
  assert.ok(entry.reviewed && entry.demonstrated, 'evidence obligations preserved')
})

test('regression: ignored path', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.js\n')
  fs.writeFileSync(path.join(repo, 'ignored.js'), 'export const ignored = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(before.repositories, [], 'the ignored path has no record entry')
  await assertClaimToComplete(svc, agent, repo, 'ignored.js', path.join(repo, 'ignored.js'))
})

test('regression: nested inner file', async t => {
  const repo = tempRepo()
  const nested = path.join(repo, 'vendor')
  fs.mkdirSync(nested)
  git(nested, ['init', '-q', '.'])
  git(nested, ['config', 'user.email', 'test@example.com'])
  git(nested, ['config', 'user.name', 'test'])
  const inner = path.join(nested, 'lib.js')
  fs.writeFileSync(inner, 'module.exports = 1\n')
  git(nested, ['add', '-A'])
  git(nested, ['commit', '-qm', 'nested'])
  fs.writeFileSync(inner, 'module.exports = 2\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(before.repositories, [], 'the inner file has no record entry')
  const claimed = await svc.attest(agent, {
    action: 'attest', repository_root: nested,
    claims: [{ path: inner, decision: 'mine' }],
    items: [],
  })
  assert.equal(claimed.pass, false, 'a claim alone owes review and demonstration')
  assert.ok(claimed.blockers.some(b => b.startsWith('Claimed code files not reviewed:')), claimed.markdown)
  const done = await svc.attest(agent, {
    action: 'attest', repository_root: nested,
    reviewed_code_files: [inner],
    demonstrated_files: [{ path: inner, note: 'ran the fixture' }],
    items: [],
  })
  assert.equal(done.pass, true, done.markdown)
  const report = await svc.repositoryReport(agent)
  assert.ok(report.repositories.some(r => r.root === nested && r.files.some(f => f.absolute === inner && f.claim === 'mine' && f.reviewed && f.demonstrated)), 'the inner file files under the nested root')
  assert.equal(report.repositories.find(r => r.root === nested).complete, true, 'the nested repository is complete')
})

test('regression: truncated record', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'first.js'), 'export const first = 1\n')
  fs.writeFileSync(path.join(repo, 'second.js'), 'export const second = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  // The record carries only first.js but reports total 2, so the change set is truncated.
  announceParentTurn(svc, parent, 1, [file('first.js')], repo, ['first.js'], 2)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.ok(before.notices.some(n => /only 1 of them/.test(n) || /truncated|complete set/.test(n)), `precondition: truncation is named: ${JSON.stringify(before.notices)}`)
  assert.deepEqual(filesOf(before), [path.join(repo, 'first.js')], 'only the carried file files from the truncated record')
  // The second file is named by neither the record nor a file-tool call, so the claim files it.
  const claimed = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'second.js', decision: 'mine' }, { path: 'first.js', decision: 'mine' }],
    items: [],
  })
  assert.equal(claimed.pass, false, 'claims alone owe review and demonstration')
  const done = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    reviewed_code_files: ['first.js', 'second.js'],
    demonstrated_files: [{ path: 'first.js', note: 'ran the fixture' }, { path: 'second.js', note: 'ran the fixture' }],
    items: [],
  })
  assert.equal(done.pass, true, done.markdown)
  const report = await svc.repositoryReport(agent)
  for (const name of ['first.js', 'second.js']) {
    const entry = report.repositories.flatMap(r => r.files).find(f => f.absolute === path.join(repo, name))
    assert.equal(entry.claim, 'mine', `${name} is claimed`)
    assert.ok(entry.reviewed && entry.demonstrated, `${name} evidence preserved`)
  }
  assert.equal(report.repositories[0].complete, true, 'the truncated-record repository is complete')
})

test('regression: symlink claim resolves to the filed file', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'real.js'), 'export const real = 1\n')
  fs.symlinkSync(path.join(repo, 'real.js'), path.join(repo, 'link.js'))
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  await assertClaimToComplete(svc, agent, repo, 'link.js', path.join(repo, 'real.js'))
})

test('regression: staged deletion claims with absent digest', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'gone.js'), 'export const gone = 1\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'add gone'])
  git(repo, ['rm', '-q', 'gone.js'])
  assert.equal(git(repo, ['status', '--short']).trim(), 'D  gone.js', 'precondition: the deletion is staged')
  assert.equal(git(repo, ['ls-files', 'gone.js']).trim(), '', 'precondition: the index entry is gone')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(before.repositories, [], 'no record entry files nothing')
  await assertClaimToComplete(svc, agent, repo, 'gone.js', path.join(repo, 'gone.js'))
  const report = await svc.repositoryReport(agent)
  const entry = report.repositories.flatMap(r => r.files).find(f => f.absolute === path.join(repo, 'gone.js'))
  assert.equal(entry.key, 'absent', 'the staged deletion keeps the absent digest')
})

test('regression: staged deletion with a tab in the filename claims with absent digest', async t => {
  const repo = tempRepo()
  const tabName = 'tab\tname.js'
  fs.writeFileSync(path.join(repo, tabName), 'export const tab = 1\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'add tab file'])
  git(repo, ['rm', '-q', tabName])
  assert.equal(git(repo, ['ls-files', tabName]).trim(), '', 'precondition: the index entry is gone')
  assert.ok(git(repo, ['ls-tree', '-z', 'HEAD', '--', tabName]).includes(`\t${tabName}\0`), 'precondition: the HEAD tree still names the tab file')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(before.repositories, [], 'no record entry files nothing')
  await assertClaimToComplete(svc, agent, repo, tabName, path.join(repo, tabName))
  const report = await svc.repositoryReport(agent)
  const entry = report.repositories.flatMap(r => r.files).find(f => f.absolute === path.join(repo, tabName))
  assert.equal(entry.key, 'absent', 'the staged deletion keeps the absent digest')
})

test('regression: a never-tracked missing claim is dropped and reported', async t => {
  const repo = tempRepo()
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const typo = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'typo.js', decision: 'mine' }],
    items: [],
  })
  assert.equal(typo.pass, false, 'a dropped typo claim is not a pass')
  assert.ok(typo.problems.some(problem => /typo\.js is not a changed file of this repository/.test(problem)), `the dropped claim is named: ${JSON.stringify(typo.problems)}`)
})

test('regression: a wildcard claim is dropped against a tracked matching file', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'missing1.js'), 'export const missing1 = 1\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'add missing1'])
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const wildcard = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'missing*.js', decision: 'mine' }],
    items: [],
  })
  assert.equal(wildcard.pass, false, 'a dropped wildcard claim is not a pass')
  assert.ok(wildcard.problems.some(problem => /missing\*\.js is not a changed file of this repository/.test(problem)), `the dropped claim is named: ${JSON.stringify(wildcard.problems)}`)
  const report = await svc.repositoryReport(agent)
  assert.deepEqual(report.repositories, [], 'the dropped wildcard claim files nothing')
})

test('regression: deleted tracked file claims with absent digest', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'deleted.js'), 'export const deleted = 1\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'add deleted'])
  fs.rmSync(path.join(repo, 'deleted.js'))
  assert.equal(git(repo, ['status', '--short']).trim(), 'D deleted.js', 'precondition: the deletion is the working-tree change')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(before.repositories, [], 'no record entry files nothing')
  await assertClaimToComplete(svc, agent, repo, 'deleted.js', path.join(repo, 'deleted.js'))
  const report = await svc.repositoryReport(agent)
  const entry = report.repositories.flatMap(r => r.files).find(f => f.absolute === path.join(repo, 'deleted.js'))
  assert.equal(entry.key, 'absent', 'the deleted file keeps the absent digest')
})

test('regression: symlinked cwd selected as the repository is one root for review and claim', async t => {
  // A non-git directory reaches the fallback root, which the claim route and seenRoot file and select lexically
  // (the symlink spelling). A review-only attest must therefore give the same-root advice (add it to claims),
  // not send the caller to attest against the same cwd, and a following claim against that cwd must file it.
  fs.mkdirSync(workRoot, { recursive: true })
  const real = fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'cg-symlinked-cwd-')))
  const linked = path.join(workRoot, `${path.basename(real)}-link`)
  fs.symlinkSync(real, linked)
  t.after(() => fs.rmSync(linked, { force: true }))
  t.after(() => fs.rmSync(real, { recursive: true, force: true }))
  fs.writeFileSync(path.join(real, 'a.js'), 'export const a = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(linked)
  parentIdleTurn(svc, parent, 1)
  const agent = agentFor(linked, parent.id)
  const reviewOnly = await svc.attest(agent, {
    action: 'attest', repository_root: linked,
    reviewed_code_files: ['a.js'],
    items: [],
  })
  assert.equal(reviewOnly.pass, false, 'a review of an unfiled file is not applied')
  const reviewProblem = reviewOnly.problems.join('\n')
  assert.match(reviewProblem, /Add it to claims instead/, 'a review of an unfiled file in the selected root advises the claim route')
  assert.doesNotMatch(reviewProblem, /attest against/, 'the selected root is not named as a different root')
  const done = await svc.attest(agent, {
    action: 'attest', repository_root: linked,
    claims: [{ path: 'a.js', decision: 'mine' }],
    reviewed_code_files: ['a.js'],
    demonstrated_files: [{ path: 'a.js', note: 'ran the fixture' }],
    items: [],
  })
  assert.equal(done.pass, true, done.markdown)
  assert.deepEqual(done.blockers, [])
  const report = await svc.repositoryReport(agent)
  assert.ok(report.repositories.some(r => r.root === linked && r.files.some(f => f.absolute === path.join(real, 'a.js') && f.claim === 'mine')), 'the claim files under the symlinked cwd root')
})

// T1 (OCR-CODE-T1-R1-1): with a symlinked working directory selected as the repository,
// filed paths are canonical (the link is resolved), so a group stem must be canonicalized
// the same way an exact value is, or the group reaches nothing and is reported.
test('T1 a group in a symlinked-cwd root reaches the canonical filed paths', async t => {
  fs.mkdirSync(workRoot, { recursive: true })
  const real = fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'cg-symlink-group-')))
  const linked = path.join(workRoot, `${path.basename(real)}-link`)
  fs.symlinkSync(real, linked)
  t.after(() => fs.rmSync(linked, { force: true }))
  t.after(() => fs.rmSync(real, { recursive: true, force: true }))
  fs.writeFileSync(path.join(real, 'a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(real, 'b.js'), 'export const b = 1\n')
  fs.mkdirSync(path.join(real, 'dir'))
  fs.writeFileSync(path.join(real, 'dir', 'c.js'), 'export const c = 1\n')
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(linked)
  announceParentTurn(svc, parent, 1, [file('a.js'), file('b.js'), file('dir/c.js')], linked)
  const agent = agentFor(linked, parent.id)
  const before = await svc.repositoryReport(agent)
  const filed = before.repositories.flatMap(r => r.files).map(f => f.absolute).sort()
  assert.deepEqual(filed, [path.join(real, 'a.js'), path.join(real, 'b.js'), path.join(real, 'dir', 'c.js')].sort(), 'precondition: files are filed under canonical paths in the linked root')
  await svc.attest(agent, {
    action: 'attest', repository_root: linked,
    claims: [{ path: 'a*', decision: 'mine' }, { path: 'dir/', decision: 'mine' }],
    reviewed_code_files: ['a*', 'dir/'],
    adopted_files: ['a*', 'dir/'],
    demonstrated_files: [{ path: 'a*', note: 'ran the fixture' }, { path: 'dir/', note: 'ran the fixture' }],
    items: [],
  })
  const entries = (await svc.repositoryReport(agent)).repositories.flatMap(r => r.files)
  const a = entries.find(f => f.absolute === path.join(real, 'a.js'))
  assert.equal(a.claim, 'mine', 'the group claim reaches the canonical a.js')
  assert.equal(a.reviewed, true, 'the group review reaches the canonical a.js')
  assert.equal(a.adopted, true, 'the group adoption reaches the canonical a.js')
  assert.ok(a.demonstrated, 'the group demonstration reaches the canonical a.js')
  const b = entries.find(f => f.absolute === path.join(real, 'b.js'))
  assert.equal(b.claim, 'unclaimed', 'a path outside the group is untouched')
  const c = entries.find(f => f.absolute === path.join(real, 'dir', 'c.js'))
  assert.ok(c, 'the real subdirectory is filed under its canonical path')
  assert.equal(c.claim, 'mine', 'the prefix claim reaches the canonical dir/c.js')
  assert.equal(c.reviewed, true, 'the prefix review reaches the canonical dir/c.js')
  assert.equal(c.adopted, true, 'the prefix adoption reaches the canonical dir/c.js')
  assert.ok(c.demonstrated, 'the prefix demonstration reaches the canonical dir/c.js')
})

// T1: universal path grouping. A group value is one bare string and its form is decided by the
// string alone: a trailing `*` is a pattern (paths starting with the stem), a trailing path
// separator is a prefix (paths starting with it), and any other value is exact (the one path it
// resolves to). Several paths are several entries; there is no fourth list shape. A filed path
// that is also a string prefix of another filed path is named only by the exact form, so the
// bare string never silently widens to its prefix match.

test('T1 group claim expands a trailing-star pattern over filed paths', async t => {
  const repo = tempRepo()
  for (const name of ['ab.js', 'abc.js', 'other.js']) fs.writeFileSync(path.join(repo, name), `export const ${name} = 1\n`)
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  announceParentTurn(svc, parent, 1, [file('ab.js'), file('abc.js'), file('other.js')], repo)
  const agent = agentFor(repo, parent.id)
  const before = await svc.repositoryReport(agent)
  assert.deepEqual(filesOf(before), ['ab.js', 'abc.js', 'other.js'].map(n => path.join(repo, n)), 'precondition: all three paths are filed')
  await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'ab*', decision: 'not-mine' }],
    items: [],
  })
  const report = await svc.repositoryReport(agent)
  const claimOf = name => report.repositories.flatMap(r => r.files).find(f => f.absolute === path.join(repo, name)).claim
  assert.equal(claimOf('ab.js'), 'not-mine', 'ab.js is cleared by the pattern')
  assert.equal(claimOf('abc.js'), 'not-mine', 'abc.js is cleared by the pattern')
  assert.equal(claimOf('other.js'), 'unclaimed', 'a filed path outside the pattern is untouched')
})

test('T1 exact, prefix, and pattern forms share one grammar across all three path arguments', async t => {
  const repo = tempRepo()
  for (const name of ['app.js', 'app.js.map', 'lib/one.js', 'lib/two.js']) {
    const target = path.join(repo, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, `export const ${name} = 1\n`)
  }
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  announceParentTurn(svc, parent, 1, [file('app.js'), file('app.js.map'), file('lib/one.js'), file('lib/two.js')], repo)
  const agent = agentFor(repo, parent.id)
  const claimOf = async name => (await svc.repositoryReport(agent)).repositories.flatMap(r => r.files).find(f => f.absolute === path.join(repo, name)).claim

  // `app.js` is both a filed path and a string prefix of `app.js.map`. The bare value is exact,
  // so it names only itself; this is the discriminator between the exact and prefix forms.
  await svc.attest(agent, { action: 'attest', repository_root: repo, claims: [{ path: 'app.js', decision: 'not-mine' }], items: [] })
  assert.equal(await claimOf('app.js'), 'not-mine', 'the exact form names the filed path')
  assert.equal(await claimOf('app.js.map'), 'unclaimed', 'the exact form does not widen to a path it prefixes')

  // A trailing-star pattern names every filed path starting with its stem, including the exact path.
  await svc.attest(agent, { action: 'attest', repository_root: repo, claims: [{ path: 'app.js*', decision: 'not-mine' }], items: [] })
  assert.equal(await claimOf('app.js.map'), 'not-mine', 'the pattern reaches the path the exact form could not')

  // A trailing-separator prefix names every filed path under it. The same form works in
  // reviewed_code_files, adopted_files and demonstrated_files, so one rule is learned for
  // all three arguments, and the prefix must reach the applied state for every named path.
  await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'lib/', decision: 'mine' }],
    reviewed_code_files: ['lib/'],
    adopted_files: ['lib/'],
    demonstrated_files: [{ path: 'lib/', note: 'ran the fixture' }],
    items: [],
  })
  const files = (await svc.repositoryReport(agent)).repositories.flatMap(r => r.files)
  for (const name of ['lib/one.js', 'lib/two.js']) {
    const entry = files.find(f => f.absolute === path.join(repo, name))
    assert.ok(entry, `${name} is filed`)
    assert.equal(entry.claim, 'mine', `${name} is claimed mine by the prefix group`)
    assert.equal(entry.reviewed, true, `${name} is reviewed by the prefix group`)
    assert.equal(entry.adopted, true, `${name} is adopted by the prefix group`)
    assert.ok(entry.demonstrated, `${name} is demonstrated by the prefix group`)
  }
  assert.ok(!files.some(f => f.absolute === path.join(repo, 'lib')), 'the directory itself is not filed as a changed file')
  const outside = files.find(f => f.absolute === path.join(repo, 'app.js.map'))
  assert.equal(outside.adopted, false, 'a path outside the prefix is not adopted by it')
  assert.equal(outside.reviewed, false, 'a path outside the prefix is not reviewed by it')
  assert.equal(outside.demonstrated, null, 'a path outside the prefix is not demonstrated by it')
})

// T1 (OCR-CODE-T1-R1-2): a trailing backslash is a declared prefix spelling, so on POSIX
// it must normalize to the host separator and reach the filed paths under the directory,
// without reaching a sibling whose name merely starts with the directory name.
test('T1 a trailing-backslash prefix reaches the same filed paths as a slash prefix', async t => {
  const repo = tempRepo()
  for (const name of ['lib/one.js', 'lib/two.js', 'library.js']) {
    const target = path.join(repo, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, 'x\n')
  }
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  announceParentTurn(svc, parent, 1, [file('lib/one.js'), file('lib/two.js'), file('library.js')], repo)
  const agent = agentFor(repo, parent.id)
  await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    reviewed_code_files: ['lib\\'],
    adopted_files: ['lib\\'],
    demonstrated_files: [{ path: 'lib\\', note: 'ran the fixture' }],
    items: [],
  })
  const files = (await svc.repositoryReport(agent)).repositories.flatMap(r => r.files)
  for (const name of ['lib/one.js', 'lib/two.js']) {
    const entry = files.find(f => f.absolute === path.join(repo, name))
    assert.ok(entry, `${name} is filed`)
    assert.equal(entry.reviewed, true, `${name} is reviewed by the backslash prefix`)
    assert.equal(entry.adopted, true, `${name} is adopted by the backslash prefix`)
    assert.ok(entry.demonstrated, `${name} is demonstrated by the backslash prefix`)
  }
  const sibling = files.find(f => f.absolute === path.join(repo, 'library.js'))
  assert.equal(sibling.adopted, false, 'a directory prefix does not reach a sibling')
  assert.equal(sibling.reviewed, false, 'a directory prefix does not review a sibling')
  assert.equal(sibling.demonstrated, null, 'a directory prefix does not demonstrate a sibling')
})

test('T1 a grouped claim carries its own mine decision and applies it to every named path', async t => {
  const repo = tempRepo()
  for (const name of ['ab.js', 'abc.js', 'other.js']) fs.writeFileSync(path.join(repo, name), `export const ${name} = 1\n`)
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  writerTurn(svc, child, 1, 'ab.js')
  announceParentTurn(svc, parent, 2, [file('abc.js'), file('other.js')], repo)
  const agent = agentFor(repo, parent.id)
  const done = await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'ab*', decision: 'mine' }],
    adopted_files: ['ab*'],
    reviewed_code_files: ['ab*'],
    demonstrated_files: [{ path: 'ab*', note: 'ran the fixture' }],
    items: [],
  })
  assert.ok(!done.blockers.some(blocker => /ab\.js|abc\.js/.test(blocker)), `the grouped paths owe nothing: ${done.markdown}`)
  const files = (await svc.repositoryReport(agent)).repositories.flatMap(r => r.files)
  const of = name => files.find(f => f.absolute === path.join(repo, name))
  for (const name of ['ab.js', 'abc.js']) {
    const entry = of(name)
    assert.equal(entry.claim, 'mine', `${name} is claimed mine by the grouped decision`)
    assert.equal(entry.reviewed, true, `${name} is reviewed by the group`)
    assert.ok(entry.demonstrated, `${name} is demonstrated by the group`)
  }
  assert.equal(of('ab.js').adopted, true, 'the grouped adoption covers the child-written path')
  assert.equal(of('other.js').claim, 'unclaimed', 'a path outside the group is untouched')
})

test('T1 a non-overlapping group and exact entry in claims are both applied', async t => {
  const repo = tempRepo()
  for (const name of ['ab.js', 'abc.js', 'a.js']) fs.writeFileSync(path.join(repo, name), `export const ${name} = 1\n`)
  const svc = service()
  t.after(() => fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }))
  const parent = parentOf(repo)
  announceParentTurn(svc, parent, 1, [file('ab.js'), file('abc.js'), file('a.js')], repo)
  const agent = agentFor(repo, parent.id)
  await svc.attest(agent, {
    action: 'attest', repository_root: repo,
    claims: [{ path: 'ab*', decision: 'not-mine' }, { path: 'a.js', decision: 'not-mine' }],
    items: [],
  })
  const files = (await svc.repositoryReport(agent)).repositories.flatMap(r => r.files)
  for (const name of ['ab.js', 'abc.js', 'a.js']) {
    assert.equal(files.find(f => f.absolute === path.join(repo, name)).claim, 'not-mine', `${name} is cleared by its entry`)
  }
})
