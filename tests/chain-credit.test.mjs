import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CompletionGateService } from '../lib/index.js'
import { adoptionCovers, attestSchemaErrors, evaluateRepository } from '../lib/tracker.js'
import { readCatalog } from '../lib/catalog.js'
import { userMessage } from './user-message.mjs'

// Chain credit (ticket x9qb): a dispatched child writer's write/edit call files
// its named path under the top parent, without any parent recorder entry, once
// the writer's own turn has ended. These tests drive the real service through
// its session/event listener, the way the host publishes events: the session
// first (with its header lineage), then { type, seq, time, data }.
const workRoot = path.join(os.homedir(), 'Trash', '3t34-tests')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function tempRepo() {
  fs.mkdirSync(workRoot, { recursive: true })
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'cg-chain-')))
  git(dir, ['init', '-q', '.'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'test'])
  fs.writeFileSync(path.join(dir, 'app.js'), 'const value = 1\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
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
  const dir = settingsDir ?? fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'cg-chain-settings-')))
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

// Run the body against a fresh service and remove its state directory after,
// so the cleanup in every test stays one line (a third copy of the setup
// block factors a helper instead of repeating the try/finally).
async function withCleanup(svc, body) {
  try { return await body(svc) } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
}

// Run the body with a first service and its shared state directory, for the
// restart tests that stand in a second service over the same directory.
async function withSharedSettings(body) {
  const first = service()
  const settingsDir = first.__testSettingsDir
  try { return await body(first, settingsDir) } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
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

function announceParentTurn(svc, parent, turn, files, cwd, calls = files.map(entry => entry.path)) {
  const id = typeof parent === 'string' ? parent : parent.id
  svc.publish(parent, 'turn/start', { turn })
  svc.publish(parent, 'user/message', userMessage(id, turn))
  for (const call of calls) svc.publish(parent, 'tool/call', { turn, name: 'write', arguments: JSON.stringify({ file_path: call, content: 'x\n' }) })
  svc.publish(parent, 'workspace/changes', { turn })
  svc.changeService().entries.set(`${id}:${published}`, { turn, cwd, files, total: files.length, added: files.length, deleted: 0 })
  svc.publish(parent, 'turn/end', { turn })
}

function filesOf(report) {
  return report.repositories.flatMap(repo => repo.files.map(entry => entry.absolute)).sort()
}

// A child write in the covered repository files under the parent, with no parent
// recorder entry naming it: the parent turn announced no change record at all.
test('a child write in the covered repository files under the parent without a parent record entry', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'child.js'), 'const child = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'child.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(
      report.repositories.map(repository => ({ root: repository.root, files: repository.files.map(entry => entry.absolute) })),
      [{ root: repo, files: [path.join(repo, 'child.js')] }],
      'the credited child path files under the parent repository',
    )
    const entry = report.repositories[0].files[0]
    assert.equal(entry.claim, 'unclaimed', 'crediting files the path unclaimed')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// The whole chain: a grandchild write files under the top parent, not under the
// intermediate child.
test('a grandchild write files under the top parent', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'grandchild.js'), 'const grandchild = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    const grandchild = childOf(repo, child.id, 'grandchild-1', 2)
    // The intermediate child emits an event so its own lineage link is observed,
    // as its dispatch of the grandchild would.
    svc.publish(child, 'turn/start', { turn: 1 })
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, grandchild, 1, 'grandchild.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'grandchild.js')], 'the grandchild write files under the top parent')
    assert.deepEqual(report.repositories.map(repository => repository.root), [repo])
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// A credited write to a sibling repository files under that repository's own
// root, not under the parent's repository.
test('a sibling-repository credited write files under its own repository root', async t => {
  const repo = tempRepo()
  const sibling = tempRepo()
  const siblingFile = path.join(sibling, 'sibling.js')
  fs.writeFileSync(siblingFile, 'const sibling = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, siblingFile)
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(
      report.repositories.map(repository => ({ root: repository.root, files: repository.files.map(entry => entry.absolute) })),
      [{ root: sibling, files: [siblingFile] }],
      'the credited path files under the repository that owns it',
    )
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// A background child that writes after the parent turn ended files once its
// own turn ends: before that it files nothing, after it files the path.
test('a background child write made after the parent turn ends files once that child turn ends', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'late.js'), 'const late = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'late.js', { end: false })
    const before = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(before.repositories, [], 'a still-running child wait: nothing files before its turn ends')
    svc.publish(child, 'turn/end', { turn: 1 })
    const after = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(after), [path.join(repo, 'late.js')], 'the write files once the child turn ends, even though the parent turn already ended')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// A credited write counts once the writer's own turn has ended, not earlier:
// the parent is still in an open turn here.
test('a credited write counts only once the writer turn has ended', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'early.js'), 'const early = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    svc.publish(parent, 'turn/start', { turn: 1 })
    svc.publish(parent, 'user/message', userMessage(parent.id, 1))
    writerTurn(svc, child, 1, 'early.js', { end: false })
    const before = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(before.repositories, [], 'a write whose writer turn is still open files nothing yet')
    svc.publish(child, 'turn/end', { turn: 1 })
    const after = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(after), [path.join(repo, 'early.js')], 'once the writer turn ends the write files, even in the parent open turn')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// A stranger session is nobody's descendant, so its writes never file.
test('a stranger session write never files', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'stranger.js'), 'const stranger = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const stranger = sessionOf('stranger-1', { cwd: repo })
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, stranger, 1, 'stranger.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(report.repositories, [], 'a stranger write must not be adopted')
    assert.ok(!report.notices.some(notice => /Coverage unknown/.test(notice)), 'a stranger is a known root, not unknown coverage')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// Pre-existing dirt stays baseline for non-credited paths: a recorder path no
// file-tool call names stays out, while a credited path files beside it.
test('a pre-dirty file stays baseline for non-credited paths while a credited path files', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'dirty.js'), 'const dirty = 1\n')
  fs.writeFileSync(path.join(repo, 'credited.js'), 'const credited = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    // The parent turn's recorder names the shell-changed dirty file; no parent
    // file-tool call names it, so it is not the session's obligation.
    announceParentTurn(svc, parent, 1, [file('dirty.js')], repo, [])
    writerTurn(svc, child, 1, 'credited.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'credited.js')], 'only the credited path files; the shell-changed dirty file stays baseline')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// Retention on disposal: a child session disposed after its turn ends keeps its
// credited write available to the parent.
test('a disposed child keeps its credited write for the parent', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'kept.js'), 'const kept = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'kept.js')
    await svc.disposeSession(child.id)
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'kept.js')], 'disposal of the child must not drop its credited write')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// Retention across restart: a fresh service over the same state dir recovers
// the retained credited record without any event being replayed.
test('a restarted gate recovers the retained credited record', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'retained.js'), 'const retained = 1\n')
  const first = service()
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(first, parent, 1)
  writerTurn(first, child, 1, 'retained.js')
  const settingsDir = first.__testSettingsDir
  try {
    // A new service instance over the same settings/state directory stands in
    // for a host restart: its in-memory ledger is empty.
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    const report = await second.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'retained.js')], 'the retained record files after restart without replayed events')
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// Undetectable loss: a writer whose parent chain is incomplete never resolves a
// top, so nothing files and the status names coverage unknown, not clean.
test('an incomplete parent chain leaves coverage unknown rather than clean', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'orphan.js'), 'const orphan = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const orphan = childOf(repo, 'missing-middle', 'orphan-1', 2)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, orphan, 1, 'orphan.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(report.repositories, [], 'an orphaned write files nothing')
    assert.ok(report.notices.some(notice => /Coverage unknown/.test(notice)), `status names coverage unknown, not clean: ${JSON.stringify(report.notices)}`)
    // The notice names the writer and the ancestor whose link is missing, so the
    // reader knows which record has to come back; a count alone cannot be acted on.
    assert.ok(report.notices.some(notice => notice.includes('orphan-1') && notice.includes('missing-middle')), `the notice names the writer and the missing link: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

function writeUnitCatalog(repo) {
  fs.mkdirSync(path.join(repo, '.dsh'), { recursive: true })
  const stamp = '2026-11-07T00:00:00.000Z'
  fs.writeFileSync(path.join(repo, '.dsh', 'verification.json'), `${JSON.stringify({ version: 1, items: [{ id: 'unit', name: 'Unit', proves: 'child.js works', addedAt: stamp, updatedAt: stamp }] }, null, 2)}\n`)
}

// F1: a credited file carries its writer; claiming it mine without a recorded
// adoption is reported as missing, and with an explicit adoption it is accepted.
test('claiming a credited child write mine without adoption applies, with adoption is accepted', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'child.js'), 'const child = 1\n')
  writeUnitCatalog(repo)
  const svc = service()
  try {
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
      items: [{ id: 'unit', state: 'passed' }], summary: 'Adopted the child write.',
    }
    const unadopted = await svc.attest(agent, base)
    assert.equal(unadopted.pass, false, 'a claim over another writer bytes without recorded adoption stays unfinished')
    assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    assert.match(unadopted.markdown, /not adopted/, 'the markdown names the file as not adopted')
    const accepted = await svc.attest(agent, { ...base, adopted_files: ['child.js'] })
    assert.equal(accepted.pass, true, `attest with explicit adoption must pass: ${JSON.stringify(accepted.blockers)}`)
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// F2: after restart, a resumed child write before the first repositoryReport
// must not overwrite the retained marker with only its new path.
test('a resumed child write before the first status keeps the earlier retained paths', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'first.js'), 'const first = 1\n')
  fs.writeFileSync(path.join(repo, 'second.js'), 'const second = 1\n')
  const first = service()
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(first, parent, 1)
  writerTurn(first, child, 1, 'first.js')
  const settingsDir = first.__testSettingsDir
  try {
    const secondSvc = service({ settingsDir })
    secondSvc.__testSettingsDir = settingsDir
    parentIdleTurn(secondSvc, parent, 1)
    writerTurn(secondSvc, child, 2, 'second.js')
    const report = await secondSvc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'first.js'), path.join(repo, 'second.js')], 'both the retained and the resumed write file')
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// F3: parent disposal before attestation must retain the descendant marker so
// a restart recovers it.
test('parent disposal before attestation retains the marker for a restart', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'kept.js'), 'const kept = 1\n')
  const first = service()
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(first, parent, 1)
  writerTurn(first, child, 1, 'kept.js')
  const settingsDir = first.__testSettingsDir
  try {
    await first.disposeSession(parent.id, repo)
    const secondSvc = service({ settingsDir })
    secondSvc.__testSettingsDir = settingsDir
    parentIdleTurn(secondSvc, parent, 1)
    const report = await secondSvc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'kept.js')], 'an unattested parent disposal must not delete the recoverable marker')
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// The host creates its own review sessions with the subagent origin and no
// parent link. Such a session is a root, not a delegated writer with a missing
// ancestor, so it must never raise the coverage notice.
test('a review session with no parent link is a root and leaves coverage clean', async t => {
  const repo = tempRepo()
  const svc = service()
  try {
    const parent = parentOf(repo)
    const review = sessionOf('review-1', { cwd: repo, origin: 'subagent', delegationDepth: 0 })
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, review, 1, 'orphan.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.equal(report.notices.some(notice => /Coverage unknown/.test(notice)), false, `a root session is not unknown coverage: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// A dispatched writer that changes a file through bash or run_code names no
// path, and that unnamed write is the one the notice exists for: a broken
// chain over it must still read unknown, never clean.
test('a broken chain over a write the gate cannot name still reads unknown', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shelled.js'), 'const shelled = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const orphan = childOf(repo, 'missing-middle', 'orphan-shell', 2)
    parentIdleTurn(svc, parent, 1)
    svc.publish(orphan, 'turn/start', { turn: 1 })
    svc.publish(orphan, 'turn/end', { turn: 1 })
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(report.repositories, [], 'an unnamed orphan write files nothing')
    assert.ok(report.notices.some(notice => /Coverage unknown/.test(notice)), `an unnamed write must not read clean: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// A retained marker written before the root rule carries no parent link. It must
// restore as the root its live header says it is, not as a delegated writer with
// a missing ancestor, or every restart would resurrect the false gap.
test('a retained marker with no parent link restores as a root', async t => {
  const repo = tempRepo()
  const first = service()
  const settingsDir = first.__testSettingsDir
  try {
    const parent = parentOf(repo)
    parentIdleTurn(first, parent, 1)
    // The tracker reads its markers from the settings directory itself.
    fs.mkdirSync(settingsDir, { recursive: true })
    fs.writeFileSync(path.join(settingsDir, 'completion-gate-credited-review-1.json'), JSON.stringify({
      version: 1, writerId: 'review-1', parentId: null, cwd: repo, chain: ['review-1'], complete: false,
      turns: [{ turn: 1, ended: true, paths: ['orphan.js'] }],
    }, null, 2) + '\n')
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    parentIdleTurn(second, parent, 1)
    const report = await second.repositoryReport(agentFor(repo, parent.id))
    assert.equal(report.notices.some(notice => /Coverage unknown/.test(notice)), false, `a rooted marker is not unknown coverage: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// Two markers can name one chain. Each writer's own entry must keep its own
// marker's working directory, and a marker must never overwrite an ancestor
// another marker owns, or a credited path is resolved against the wrong root.
test('two markers over one chain keep their own working directories', async t => {
  const midRoot = tempRepo()
  const leafRoot = tempRepo()
  const first = service()
  const settingsDir = first.__testSettingsDir
  try {
    const parent = parentOf(midRoot)
    parentIdleTurn(first, parent, 1)
    fs.mkdirSync(settingsDir, { recursive: true })
    const marker = (name, payload) => fs.writeFileSync(path.join(settingsDir, name), JSON.stringify(payload, null, 2) + '\n')
    // The writer ids are chosen so the ancestor's marker is read FIRST: the leaf
    // marker then walks the same chain afterwards, which is the order that lets a
    // descendant's marker overwrite an ancestor's entry.
    marker('completion-gate-credited-a-mid-1.json', { version: 1, writerId: 'a-mid-1', parentId: parent.id, cwd: midRoot, chain: ['a-mid-1', parent.id], complete: true, turns: [{ turn: 1, ended: true, paths: ['mid.js'] }] })
    marker('completion-gate-credited-z-leaf-1.json', { version: 1, writerId: 'z-leaf-1', parentId: 'a-mid-1', cwd: leafRoot, chain: ['z-leaf-1', 'a-mid-1', parent.id], complete: true, turns: [{ turn: 1, ended: true, paths: ['leaf.js'] }] })
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    parentIdleTurn(second, parent, 1)
    const report = await second.repositoryReport(agentFor(midRoot, parent.id))
    const filed = report.repositories.flatMap(repo => repo.files.map(file => file.absolute)).sort()
    assert.deepEqual(filed, [path.join(midRoot, 'mid.js'), path.join(leafRoot, 'leaf.js')].sort(), `each marker resolves against its own cwd: ${JSON.stringify(filed)}`)
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// An incomplete marker can only guess at an ancestor; a complete marker
// resolves it. `loadRetained` sorts marker FILE names, so the file names decide
// the read order. Both orders are pinned, and each test asserts the order it
// actually produced: swapping only the write order leaves both iterations
// reading the same file first, which is how the complete-first case once looked
// green while it never ran.
for (const guessedReadsFirst of [true, false]) {
  test(`an incomplete chain is refined by a complete one (${guessedReadsFirst ? 'guessed read first' : 'complete read first'})`, async t => {
    const midRoot = tempRepo()
    const childRoot = tempRepo()
    const first = service()
    const settingsDir = first.__testSettingsDir
    try {
      const parent = parentOf(midRoot)
      parentIdleTurn(first, parent, 1)
      fs.mkdirSync(settingsDir, { recursive: true })
      const marker = (writerId, payload) => fs.writeFileSync(path.join(settingsDir, `completion-gate-credited-${writerId}.json`), JSON.stringify(payload, null, 2) + '\n')
      // The guess sorts first in one iteration and the complete chain first in
      // the other, so the two iterations really read opposite orders.
      const guessedId = guessedReadsFirst ? 'a-child' : 'z-child'
      const completeId = guessedReadsFirst ? 'z-child' : 'a-child'
      marker(guessedId, { version: 1, writerId: guessedId, parentId: 'm-mid', cwd: childRoot, chain: [guessedId, 'm-mid'], complete: false, turns: [{ turn: 1, ended: true, paths: ['guessed.js'] }] })
      marker(completeId, { version: 1, writerId: completeId, parentId: 'm-mid', cwd: childRoot, chain: [completeId, 'm-mid', parent.id], complete: true, turns: [{ turn: 1, ended: true, paths: ['leaf.js'] }] })
      const readOrder = fs.readdirSync(settingsDir).filter(name => name.endsWith('.json')).sort()
      const firstRead = guessedReadsFirst ? guessedId : completeId
      assert.match(readOrder[0], new RegExp(firstRead), `this iteration reads ${firstRead} first: ${JSON.stringify(readOrder)}`)
      const second = service({ settingsDir })
      second.__testSettingsDir = settingsDir
      parentIdleTurn(second, parent, 1)
      const report = await second.repositoryReport(agentFor(midRoot, parent.id))
      assert.deepEqual(filesOf(report), [path.join(childRoot, 'guessed.js'), path.join(childRoot, 'leaf.js')].sort(), `both writes file whichever marker is read first: ${JSON.stringify(filesOf(report))}`)
      assert.equal(report.notices.some(notice => /Coverage unknown/.test(notice)), false, `no false gap: ${JSON.stringify(report.notices)}`)
    } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
  })
}

// A writer's own marker fills its record whenever it is read, not only when no
// other marker mentioned the writer first. Read between two sibling markers, its
// own parent link and its own working directory must survive, or both siblings'
// writes stop filing and the middle write is resolved against a sibling's root.
test("a writer's own marker read between two siblings owns its record", async t => {
  const midRoot = tempRepo()
  const childRoot = tempRepo()
  const first = service()
  const settingsDir = first.__testSettingsDir
  try {
    const parent = parentOf(midRoot)
    parentIdleTurn(first, parent, 1)
    fs.mkdirSync(settingsDir, { recursive: true })
    const marker = (writerId, payload) => fs.writeFileSync(path.join(settingsDir, `completion-gate-credited-${writerId}.json`), JSON.stringify(payload, null, 2) + '\n')
    marker('a-leaf-1', { version: 1, writerId: 'a-leaf-1', parentId: 'm-mid', cwd: childRoot, chain: ['a-leaf-1', 'm-mid'], complete: false, turns: [{ turn: 1, ended: true, paths: ['a.js'] }] })
    marker('m-mid', { version: 1, writerId: 'm-mid', parentId: parent.id, cwd: midRoot, chain: ['m-mid', parent.id], complete: true, turns: [{ turn: 1, ended: true, paths: ['mid.js'] }] })
    marker('z-leaf-2', { version: 1, writerId: 'z-leaf-2', parentId: 'm-mid', cwd: childRoot, chain: ['z-leaf-2', 'm-mid'], complete: false, turns: [{ turn: 1, ended: true, paths: ['z.js'] }] })
    const readOrder = fs.readdirSync(settingsDir).filter(name => name.endsWith('.json')).sort()
    assert.deepEqual(readOrder, ['completion-gate-credited-a-leaf-1.json', 'completion-gate-credited-m-mid.json', 'completion-gate-credited-z-leaf-2.json'], `the middle marker is read between its siblings: ${JSON.stringify(readOrder)}`)
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    parentIdleTurn(second, parent, 1)
    const report = await second.repositoryReport(agentFor(midRoot, parent.id))
    assert.deepEqual(filesOf(report), [path.join(childRoot, 'a.js'), path.join(midRoot, 'mid.js'), path.join(childRoot, 'z.js')].sort(), `every writer files against its own root: ${JSON.stringify(filesOf(report))}`)
    assert.equal(report.notices.some(notice => /Coverage unknown/.test(notice)), false, `no false gap: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// A sibling's complete chain resolves a shared ancestor before that ancestor's
// own marker is read. The own marker then still decides the ancestor's working
// directory: taking the sibling's root would file the mid write in the wrong
// repository with no notice at all, which is worse than a false gap.
test("a complete sibling chain cannot move another writer's record", async t => {
  const midRoot = tempRepo()
  const childRoot = tempRepo()
  const first = service()
  const settingsDir = first.__testSettingsDir
  try {
    const parent = parentOf(midRoot)
    parentIdleTurn(first, parent, 1)
    fs.mkdirSync(settingsDir, { recursive: true })
    const marker = (writerId, payload) => fs.writeFileSync(path.join(settingsDir, `completion-gate-credited-${writerId}.json`), JSON.stringify(payload, null, 2) + '\n')
    marker('a-leaf-1', { version: 1, writerId: 'a-leaf-1', parentId: 'm-mid', cwd: childRoot, chain: ['a-leaf-1', 'm-mid', parent.id], complete: true, turns: [{ turn: 1, ended: true, paths: ['a.js'] }] })
    marker('m-mid', { version: 1, writerId: 'm-mid', parentId: parent.id, cwd: midRoot, chain: ['m-mid', parent.id], complete: true, turns: [{ turn: 1, ended: true, paths: ['mid.js'] }] })
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    parentIdleTurn(second, parent, 1)
    const report = await second.repositoryReport(agentFor(midRoot, parent.id))
    assert.deepEqual(filesOf(report), [path.join(childRoot, 'a.js'), path.join(midRoot, 'mid.js')].sort(), `the mid write files in its own repository: ${JSON.stringify(filesOf(report))}`)
    assert.equal(report.notices.some(notice => /Coverage unknown/.test(notice)), false, `no false gap: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// A live header outranks every retained record: a marker whose chain names an
// ancestor must not replace that ancestor's own entry, or the chain is walked
// through a parent link the ancestor never had.
test('a marker chain cannot replace a live header', async t => {
  const midRoot = tempRepo()
  const childRoot = tempRepo()
  const first = service()
  const settingsDir = first.__testSettingsDir
  try {
    const parent = parentOf(midRoot)
    parentIdleTurn(first, parent, 1)
    fs.mkdirSync(settingsDir, { recursive: true })
    fs.writeFileSync(path.join(settingsDir, 'completion-gate-credited-a-child.json'), JSON.stringify({
      version: 1, writerId: 'a-child', parentId: parent.id, cwd: childRoot,
      chain: ['a-child', parent.id, 'ghost-top'], complete: true,
      turns: [{ turn: 1, ended: true, paths: ['a.js'] }],
    }, null, 2) + '\n')
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    parentIdleTurn(second, parent, 1)
    const report = await second.repositoryReport(agentFor(midRoot, parent.id))
    assert.deepEqual(filesOf(report), [path.join(childRoot, 'a.js')], `the header's root decides the chain: ${JSON.stringify(filesOf(report))}`)
    assert.equal(report.notices.some(notice => /Coverage unknown/.test(notice)), false, `no false gap: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// A writer that changed a file through bash or run_code records no path, and its
// recorder entry exists only once a call reached the gate. The steady state is a
// status before that call, so the walk must visit lineage writers too, not only
// those holding credited paths.
test('an unnamed write is named in the steady state, after an earlier status', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'big.js'), 'const big = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const orphan = childOf(repo, 'missing-middle', 'orphan-steady', 2)
    const agent = agentFor(repo, parent.id)
    parentIdleTurn(svc, parent, 1)
    await svc.repositoryReport(agent)
    svc.publish(orphan, 'turn/start', { turn: 1 })
    svc.publish(orphan, 'tool/call', { turn: 1, name: 'run_code', arguments: JSON.stringify({ code: "await tools.write({file_path:'big.js',content:'x'})", description: 'write' }) })
    svc.publish(orphan, 'turn/end', { turn: 1 })
    const report = await svc.repositoryReport(agent)
    assert.ok(report.notices.some(notice => /Coverage unknown/.test(notice)), `the steady state names the unnamed write: ${JSON.stringify(report.notices)}`)
    await svc.stopping({ agent, turn: 1 })
    assert.equal(agent.steers.length, 1, 'the stop advisory carries it')
    assert.match(agent.steers[0].content[0].text, /Coverage unknown/, 'the advisory names coverage')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// A chain link the walk never saw as a session has not written anything, so it
// must never appear as a writer that lost coverage.
test('a chain placeholder is not reported as a writer', async t => {
  const repo = tempRepo()
  const svc = service()
  try {
    const parent = parentOf(repo)
    const orphan = childOf(repo, 'never-a-session', 'orphan-ph', 2)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, orphan, 1, 'lost-ph.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    const notices = report.notices.filter(notice => /Coverage unknown/.test(notice))
    assert.equal(notices.some(notice => /dispatched writer never-a-session/.test(notice)), false, `a placeholder is not a writer: ${JSON.stringify(notices)}`)
    assert.ok(notices.some(notice => /dispatched writer orphan-ph/.test(notice)), 'the real writer is still named')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// The notice states what the walk established and nothing more: it names where
// the chain stopped and never promises that restoring a record will fix it.
test('the coverage notice promises no remedy', async t => {
  const repo = tempRepo()
  const svc = service()
  try {
    const parent = parentOf(repo)
    const orphan = childOf(repo, 'missing-middle', 'orphan-text', 2)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, orphan, 1, 'lost.js')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    const notice = report.notices.find(n => /Coverage unknown/.test(n))
    assert.ok(notice, 'the notice is present')
    assert.match(notice, /orphan-text/, 'the notice names the writer')
    assert.match(notice, /missing-middle/, 'the notice names where the chain stopped')
    assert.doesNotMatch(notice, /restored|until that record/, `the notice promises no remedy: ${notice}`)
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// F4: a late-arriving ancestor header must update the descendant marker, so a
// restart still completes the chain.
test('a late ancestor header updates the descendant marker before a restart', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'grandchild.js'), 'const grandchild = 1\n')
  const first = service()
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  const grandchild = childOf(repo, child.id, 'grandchild-1', 2)
  const settingsDir = first.__testSettingsDir
  try {
    // Grandchild writes before the intermediate child's header is ever seen.
    writerTurn(first, grandchild, 1, 'grandchild.js')
    // The ancestor header arrives late, completing the chain in memory.
    first.publish(child, 'turn/start', { turn: 1 })
    parentIdleTurn(first, parent, 1)
    const before = await first.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(before), [path.join(repo, 'grandchild.js')], 'precondition: the completed in-memory chain files')
    const secondSvc = service({ settingsDir })
    secondSvc.__testSettingsDir = settingsDir
    parentIdleTurn(secondSvc, parent, 1)
    const report = await secondSvc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'grandchild.js')], 'after restart the late ancestor must still complete the chain from the retained marker')
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// F5a: coverage-unknown for an orphan writer must reach the stop advisory.
test('stopping on an orphan writer names unknown coverage in the advisory', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'orphan.js'), 'const orphan = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const orphan = childOf(repo, 'missing-middle', 'orphan-1', 2)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, orphan, 1, 'orphan.js')
    const agent = agentFor(repo, parent.id)
    await svc.stopping({ agent, turn: 1 })
    assert.equal(agent.steers.length, 1, 'the stop must speak about unknown coverage')
    assert.match(agent.steers[0].content[0].text, /Coverage unknown/, 'the advisory must carry the coverage notice')
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// F5b: a corrupt retained marker must reach the stop advisory after restart.
test('stopping with a corrupt retained marker names the retention loss in the advisory', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'corrupt.js'), 'const corrupt = 1\n')
  const first = service()
  const parent = parentOf(repo)
  const child = childOf(repo, parent.id, 'child-1', 1)
  parentIdleTurn(first, parent, 1)
  writerTurn(first, child, 1, 'corrupt.js')
  const settingsDir = first.__testSettingsDir
  try {
    const dir = first.changes.creditedDir
    for (const marker of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, marker), '{ not json')
    const secondSvc = service({ settingsDir })
    secondSvc.__testSettingsDir = settingsDir
    parentIdleTurn(secondSvc, parent, 1)
    const agent = agentFor(repo, parent.id)
    await secondSvc.stopping({ agent, turn: 1 })
    assert.equal(agent.steers.length, 1, 'the stop must speak about the corrupt retained marker')
    assert.match(agent.steers[0].content[0].text, /[Rr]etained|unknown/, 'the advisory must carry the retention/coverage notice')
  } finally { fs.rmSync(settingsDir, { recursive: true, force: true }) }
})

// A corrupt retained marker is a known loss: the status names it as a warning
// and coverage stays unknown.
test('a corrupt retained marker is named as a warning with unknown coverage', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'corrupt.js'), 'const corrupt = 1\n')
  const svc = service()
  try {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'corrupt.js')
    // Corrupt every retained marker file for this state directory, as a torn
    // write or disk damage would.
    const dir = svc.changes.creditedDir
    const markers = fs.readdirSync(dir)
    assert.ok(markers.length > 0, 'the credited write retains a marker file')
    for (const marker of markers) fs.writeFileSync(path.join(dir, marker), '{ not json')
    const report = await svc.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'corrupt.js')], 'the in-memory record still files while the marker is corrupt')
    assert.ok(report.notices.some(notice => /retained/i.test(notice) && /unknown/i.test(notice)), `status names the retained-record loss with unknown coverage: ${JSON.stringify(report.notices)}`)
  } finally { fs.rmSync(svc.__testSettingsDir, { recursive: true, force: true }) }
})

// Per-operation provenance: a second child writer on the same unchanged path
// does not ride the first writer's adoption. The attestation digest binds the
// credited provenance, so the second write reopens the repository, and a new
// attest without adopted_files is reported as not adopted until the new provenance is adopted.
test('a second child writer on the same unchanged path does not ride the first adoption', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shared.js'), 'const same = 1\n')
  writeUnitCatalog(repo)
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const first = childOf(repo, parent.id, 'child-1', 1)
    const second = childOf(repo, parent.id, 'child-2', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, first, 1, 'shared.js')
    const agent = agentFor(repo, parent.id)
    const base = {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'shared.js', decision: 'mine' }],
      reviewed_code_files: ['shared.js'],
      demonstrated_files: [{ path: 'shared.js', note: 'ran the fixture' }],
      items: [{ id: 'unit', state: 'passed' }], summary: 'Adopted the first write.',
    }
    const accepted = await svc.attest(agent, { ...base, adopted_files: ['shared.js'] })
    assert.equal(accepted.pass, true, 'attest adopting the first writer passes')
    writerTurn(svc, second, 1, 'shared.js')
    const report = await svc.repositoryReport(agent)
    assert.equal(report.repositories[0].complete, false, 'the second writer reopens the repository instead of riding the first adoption')
    assert.equal(report.repositories[0].files[0].writerId, 'child-2', 'the filed record names the latest writer')
    const unadopted = await svc.attest(agent, base)
    assert.equal(unadopted.pass, false, 'attest without adoption leaves the new writer provenance unfinished')
    assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    const readopted = await svc.attest(agent, { ...base, adopted_files: ['shared.js'] })
    assert.equal(readopted.pass, true, `attest adopting the new writer passes: ${JSON.stringify(readopted.blockers)}`)
  })
})

// docs_checked is a review of documentation, so it needs adoption for a
// child-written doc the same way a code review does: the second writer's doc
// write is not covered by docs_checked without adopted_files.
test('docs_checked does not cover a second writer doc without adoption', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'doc.md'), '# Doc\n')
  writeUnitCatalog(repo)
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const first = childOf(repo, parent.id, 'child-1', 1)
    const second = childOf(repo, parent.id, 'child-2', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, first, 1, 'doc.md')
    const agent = agentFor(repo, parent.id)
    const base = {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'doc.md', decision: 'mine' }],
      docs_checked: true,
      demonstrated_files: [{ path: 'doc.md', note: 'read the doc' }],
      items: [{ id: 'unit', state: 'passed' }], summary: 'Adopted the first doc write.',
    }
    const accepted = await svc.attest(agent, { ...base, adopted_files: ['doc.md'] })
    assert.equal(accepted.pass, true, 'attest adopting the first doc writer passes')
    writerTurn(svc, second, 1, 'doc.md')
    const unadopted = await svc.attest(agent, base)
    assert.equal(unadopted.pass, false, 'docs_checked without adoption leaves the new writer provenance unfinished')
    assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    const readopted = await svc.attest(agent, { ...base, adopted_files: ['doc.md'] })
    assert.equal(readopted.pass, true, `attest adopting the new doc writer passes: ${JSON.stringify(readopted.blockers)}`)
  })
})

// Corrupt marker preservation: a corrupt marker is renamed aside with its
// bytes intact before the same writer's new write overwrites that writer's
// record, not silently replaced by it. The loss is named with unknown
// coverage in the status.
test('a corrupt retained marker is preserved when the same writer writes after a restart', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(repo, 'b.js'), 'const b = 1\n')
  await withSharedSettings(async (first, settingsDir) => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(first, parent, 1)
    writerTurn(first, child, 1, 'a.js')
    const dir = first.changes.creditedDir
    for (const marker of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, marker), '{ not json CORRUPT-BYTES')
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    parentIdleTurn(second, parent, 1)
    writerTurn(second, child, 2, 'b.js')
    const preserved = fs.readdirSync(dir).filter(name => fs.readFileSync(path.join(dir, name), 'utf8').includes('CORRUPT-BYTES'))
    assert.equal(preserved.length, 1, 'the corrupt bytes survive in exactly one preserved file')
    const report = await second.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'b.js')], 'the new write files while the corrupt record stays unknown')
    assert.ok(report.notices.some(notice => /retained/i.test(notice) && /unknown/i.test(notice)), `status names the preserved corrupt marker with unknown coverage: ${JSON.stringify(report.notices)}`)
  })
})

// Stale parent snapshot: a child write that ends after the last attestation
// but before disposal must not be unlinked with its marker. Disposal refreshes
// and compares, so the marker survives for the restart that recovers it.
test('parent disposal after a late child write retains the marker for a restart', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'first.js'), 'const first = 1\n')
  fs.writeFileSync(path.join(repo, 'second.js'), 'const second = 1\n')
  writeUnitCatalog(repo)
  await withSharedSettings(async (first, settingsDir) => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(first, parent, 1)
    writerTurn(first, child, 1, 'first.js')
    const agent = agentFor(repo, parent.id)
    const attested = await first.attest(agent, {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'first.js', decision: 'mine' }],
      reviewed_code_files: ['first.js'],
      demonstrated_files: [{ path: 'first.js', note: 'ran the fixture' }],
      adopted_files: ['first.js'],
      items: [{ id: 'unit', state: 'passed' }], summary: 'Adopted the first write.',
    })
    assert.equal(attested.pass, true, 'precondition: the first write is attested')
    // The interleaving: the child write ends after the attestation, and no
    // report runs before disposal.
    writerTurn(first, child, 2, 'second.js')
    await first.disposeSession(parent.id, repo)
    const secondSvc = service({ settingsDir })
    secondSvc.__testSettingsDir = settingsDir
    parentIdleTurn(secondSvc, parent, 1)
    const report = await secondSvc.repositoryReport(agent)
    assert.deepEqual(filesOf(report), [path.join(repo, 'first.js'), path.join(repo, 'second.js')], 'the retained marker keeps every child write, including the late one, for a restart')
  })
})

// Same-process unattested disposal: disposing the parent without attestation
// keeps the credited operations in memory, so a same-process report still
// files them instead of silently seeing nothing.
test('unattested parent disposal keeps credited writes for a same-process report', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'kept.js'), 'const kept = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'kept.js')
    const agent = agentFor(repo, parent.id)
    assert.deepEqual(filesOf(await svc.repositoryReport(agent)), [path.join(repo, 'kept.js')], 'precondition: the child write files')
    await svc.disposeSession(parent.id, repo)
    parentIdleTurn(svc, parent, 2)
    const after = await svc.repositoryReport(agent)
    assert.deepEqual(filesOf(after), [path.join(repo, 'kept.js')], 'the same process must still file the unattested credited write after disposal')
  })
})

// Durable corrupt-loss indication: a corrupt marker preserved aside during a
// later write must keep the loss unknown after another restart, not read as
// clean on a fresh tracker whose in-memory losses are empty.
test('a preserved corrupt marker keeps coverage unknown after a second restart', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(repo, 'b.js'), 'const b = 1\n')
  await withSharedSettings(async (first, settingsDir) => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(first, parent, 1)
    writerTurn(first, child, 1, 'a.js')
    const dir = first.changes.creditedDir
    for (const marker of fs.readdirSync(dir)) fs.writeFileSync(path.join(dir, marker), '{ not json CORRUPT-BYTES')
    const second = service({ settingsDir })
    second.__testSettingsDir = settingsDir
    parentIdleTurn(second, parent, 1)
    writerTurn(second, child, 2, 'b.js')
    const preserved = fs.readdirSync(dir).filter(name => name.includes('.json.corrupt-'))
    assert.equal(preserved.length, 1, 'precondition: the corrupt marker is preserved aside')
    const third = service({ settingsDir })
    third.__testSettingsDir = settingsDir
    parentIdleTurn(third, parent, 1)
    const report = await third.repositoryReport(agentFor(repo, parent.id))
    assert.deepEqual(filesOf(report), [path.join(repo, 'b.js')], 'the new write files after the second restart')
    assert.ok(report.notices.some(notice => /retained/i.test(notice) && /unknown/i.test(notice)), `status names the preserved corrupt marker with unknown coverage: ${JSON.stringify(report.notices)}`)
  })
})

// A still-open descendant turn is not part of the credited operations the
// attestation comparison sees, so disposal must retain the marker even when
// the earlier ended writes are fully attested; otherwise it deletes the
// in-flight write before its turn ends.
test('parent disposal with a still-open child turn retains the in-flight write for recovery', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'first.js'), 'const first = 1\n')
  fs.writeFileSync(path.join(repo, 'second.js'), 'const second = 1\n')
  writeUnitCatalog(repo)
  await withSharedSettings(async (first, settingsDir) => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(first, parent, 1)
    writerTurn(first, child, 1, 'first.js')
    const agent = agentFor(repo, parent.id)
    const attested = await first.attest(agent, {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'first.js', decision: 'mine' }],
      reviewed_code_files: ['first.js'],
      demonstrated_files: [{ path: 'first.js', note: 'ran the fixture' }],
      adopted_files: ['first.js'],
      items: [{ id: 'unit', state: 'passed' }], summary: 'Adopted the first write.',
    })
    assert.equal(attested.pass, true, 'precondition: the first write is attested')
    writerTurn(first, child, 2, 'second.js', { end: false })
    await first.disposeSession(parent.id, repo)
    assert.ok(fs.readdirSync(first.changes.creditedDir).some(name => name.endsWith('.json')), 'disposal must retain the marker while a credited turn is still open')
    const secondSvc = service({ settingsDir })
    secondSvc.__testSettingsDir = settingsDir
    parentIdleTurn(secondSvc, parent, 1)
    secondSvc.publish(child, 'turn/end', { turn: 2 })
    const report = await secondSvc.repositoryReport(agent)
    assert.deepEqual(filesOf(report), [path.join(repo, 'first.js'), path.join(repo, 'second.js')], 'after restart and child turn end, both writes file')
  })
})

// The other side of disposal: once a durable attestation covers the exact
// writer turns and paths, disposal deletes the markers.
test('parent disposal deletes markers once the attestation covers the child writes', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'covered.js'), 'const covered = 1\n')
  writeUnitCatalog(repo)
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'covered.js')
    const agent = agentFor(repo, parent.id)
    const attested = await svc.attest(agent, {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'covered.js', decision: 'mine' }],
      reviewed_code_files: ['covered.js'],
      demonstrated_files: [{ path: 'covered.js', note: 'ran the fixture' }],
      adopted_files: ['covered.js'],
      items: [{ id: 'unit', state: 'passed' }], summary: 'Adopted the child write.',
    })
    assert.equal(attested.pass, true, 'precondition: the child write is attested')
    assert.ok(fs.readdirSync(svc.changes.creditedDir).length > 0, 'precondition: a retained marker exists')
    await svc.disposeSession(parent.id, repo)
    assert.deepEqual(fs.readdirSync(svc.changes.creditedDir), [], 'disposal deletes the markers the attestation covers')
  })
})

// T3: all-turn child adoption by session id. These cases drive the real service
// the way the host publishes child turns, then attest through the recorded
// tracker state, so they pin adoptedChildIds at the same seam as the other
// chain-credit cases rather than reconstructing the tracker in the test.

function adoptArgs(paths, repo, extra = {}) {
  return {
    action: 'attest',
    repository_root: repo,
    claims: paths.map(p => ({ path: p, decision: 'mine' })),
    reviewed_code_files: paths,
    demonstrated_files: paths.map(p => ({ path: p, note: `ran ${p}` })),
    summary: 'Adopted the named child writes.',
    ...extra,
  }
}

// Captures the published tool schema and system-prompt section the way the host
// registers them, so the model-facing guidance can be read without a live host.
function capturedService() {
  const listeners = new Map()
  const off = () => () => {}
  let tool = null
  let prompt = null
  fs.mkdirSync(workRoot, { recursive: true })
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(workRoot, 'cg-t3-capture-')))
  const ctx = {
    reflect: { get: () => undefined },
    on: (name, listener) => { listeners.set(name, listener); return off() },
    provide: off,
    tools: { register: definition => { tool = definition; return off() } },
    commands: { register: off },
    systemPrompt: { section: definition => { prompt = definition; return off() } },
    webServer: { register: off },
  }
  const svc = new CompletionGateService(ctx, {}, { settingsPath: path.join(dir, 'settings.json') })
  svc.__testSettingsDir = dir
  svc.__tool = () => tool
  svc.__prompt = () => prompt
  svc.start()
  return svc
}

function adoptedFilesOf(report) {
  const files = report.repositories.flatMap(repo => repo.files)
  return new Map(files.map(file => [path.basename(file.absolute), file]))
}

test('T3 naming a child adopts every path that child wrote in any turn', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(repo, 'b.js'), 'const b = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'a.js')
    writerTurn(svc, child, 2, 'b.js')
    const agent = agentFor(repo, parent.id)
    const args = adoptArgs(['a.js', 'b.js'], repo, { adoptedChildIds: ['child-1'] })
    const unadopted = await svc.attest(agent, { ...args, adoptedChildIds: undefined })
    assert.equal(unadopted.pass, false, 'without a child id neither turn is adopted')
    assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    const accepted = await svc.attest(agent, args)
    assert.equal(accepted.pass, true, `naming the child must adopt both turns: ${JSON.stringify(accepted.blockers)}`)
    const files = adoptedFilesOf(await svc.repositoryReport(agent))
    assert.ok(files.get('a.js').adoptedFor.includes('child-1#1'), 'the turn 1 provenance is adopted')
    assert.ok(files.get('b.js').adoptedFor.includes('child-1#2'), 'the turn 2 provenance is adopted')
  })
})

test('T3 a write from a later turn is adopted by naming the child', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(repo, 'late.js'), 'const late = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'a.js')
    writerTurn(svc, child, 2, 'late.js')
    const agent = agentFor(repo, parent.id)
    const args = {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'a.js', decision: 'not-mine' }, { path: 'late.js', decision: 'mine' }],
      reviewed_code_files: ['late.js'],
      demonstrated_files: [{ path: 'late.js', note: 'ran the fixture' }],
      adoptedChildIds: ['child-1'], summary: 'Adopted the later turn.',
    }
    const accepted = await svc.attest(agent, args)
    assert.equal(accepted.pass, true, `the later turn must be covered by the child id: ${JSON.stringify(accepted.blockers)}`)
    const files = adoptedFilesOf(await svc.repositoryReport(agent))
    assert.ok(files.get('late.js').adoptedFor.includes('child-1#2'), 'the later turn provenance entry is recorded as adopted')
  })
})

test('T3 explicit adopted_files survive when a child id is resolved', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(repo, 'b.js'), 'const b = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const named = childOf(repo, parent.id, 'child-1', 1)
    const other = childOf(repo, parent.id, 'child-2', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, named, 1, 'a.js')
    writerTurn(svc, other, 1, 'b.js')
    const agent = agentFor(repo, parent.id)
    const args = adoptArgs(['a.js', 'b.js'], repo, { adoptedChildIds: ['child-1'], adopted_files: ['b.js'] })
    const accepted = await svc.attest(agent, args)
    assert.equal(accepted.pass, true, `the explicit adoption must survive resolving the child id: ${JSON.stringify(accepted.blockers)}`)
    const files = adoptedFilesOf(await svc.repositoryReport(agent))
    assert.ok(files.get('b.js').adoptedFor.includes('child-2#1'), 'the explicitly adopted writer stays adopted')
  })
})

test('T3 an unnamed writer is not adopted by naming a different child', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(repo, 'b.js'), 'const b = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const named = childOf(repo, parent.id, 'child-1', 1)
    const other = childOf(repo, parent.id, 'child-2', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, named, 1, 'a.js')
    writerTurn(svc, other, 1, 'b.js')
    const agent = agentFor(repo, parent.id)
    const args = adoptArgs(['a.js', 'b.js'], repo, { adoptedChildIds: ['child-1'] })
    const unadopted = await svc.attest(agent, args)
    assert.equal(unadopted.pass, false, 'the unnamed writer stays unadopted')
    const problem = unadopted.problems.find(text => /adopt/i.test(text)) ?? ''
    assert.ok(problem, `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    assert.match(problem, /b\.js/, 'the problem names the unnamed writer path')
  })
})

test('T3 a path another session also wrote still needs that session adoption', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shared.js'), 'const shared = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const named = childOf(repo, parent.id, 'child-1', 1)
    const other = childOf(repo, parent.id, 'child-2', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, named, 1, 'shared.js')
    writerTurn(svc, other, 1, 'shared.js')
    const agent = agentFor(repo, parent.id)
    const args = adoptArgs(['shared.js'], repo, { adoptedChildIds: ['child-1'] })
    const unadopted = await svc.attest(agent, args)
    assert.equal(unadopted.pass, false, 'the second writer bytes still need adoption')
    assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    const accepted = await svc.attest(agent, { ...args, adopted_files: ['shared.js'] })
    assert.equal(accepted.pass, true, `adopting the second writer must pass: ${JSON.stringify(accepted.blockers)}`)
  })
})

test('T3 a not-mine rejection records no adoption even when the child is named', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'a.js'), 'const a = 1\n')
  fs.writeFileSync(path.join(repo, 'b.js'), 'const b = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const child = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, child, 1, 'a.js')
    writerTurn(svc, child, 1, 'b.js')
    const agent = agentFor(repo, parent.id)
    const accepted = await svc.attest(agent, {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'a.js', decision: 'mine' }, { path: 'b.js', decision: 'not-mine' }],
      reviewed_code_files: ['a.js'],
      demonstrated_files: [{ path: 'a.js', note: 'ran the fixture' }],
      adoptedChildIds: ['child-1'], summary: 'Rejected one child write.',
    })
    assert.equal(accepted.pass, true, `the accepted call must be complete: ${JSON.stringify(accepted.blockers)}`)
    const files = adoptedFilesOf(await svc.repositoryReport(agent))
    assert.equal(files.get('a.js').adopted, true, 'the mine file records adoption')
    assert.equal(files.get('b.js').adopted, false, 'a not-mine file never records adoption')
    assert.deepEqual(files.get('b.js').adoptedFor, [], 'a not-mine file keeps no adopted-for entries')
  })
})

test('T3 adoptionCovers requires the adopted flag for empty provenance', () => {
  const uncredited = { provenance: [], adoptedFor: [], adopted: false }
  assert.equal(adoptionCovers(uncredited), false, 'empty provenance still needs the adopted flag')
  assert.equal(adoptionCovers({ ...uncredited, adopted: true }), true, 'a flag-backed adoption covers an uncredited file')
})

test('T3 adoptedChildIds is a published attest argument with matching schema and prompt guidance', async t => {
  assert.deepEqual(attestSchemaErrors({ repository_root: process.cwd(), adoptedChildIds: ['child-1'] }), [], 'the handler accepts adoptedChildIds')
  assert.ok(attestSchemaErrors({ repository_root: process.cwd(), unknownT3: 1 }).some(error => error.includes('Unknown argument: unknownT3')), 'unknown keys stay refused')
  assert.ok(attestSchemaErrors({ repository_root: process.cwd(), adoptedChildIds: ['   '] }).some(error => error.includes('adoptedChildIds must be an array of non-empty')), 'blank child ids are refused')
  await withCleanup(capturedService(), async svc => {
    const prop = svc.__tool().parameters.properties.adoptedChildIds
    assert.ok(prop, 'the tool schema publishes adoptedChildIds')
    assert.equal(prop.type, 'array', 'the property is an array of session ids')
    assert.equal(prop.items.type, 'string', 'the published item requires a string id')
    assert.equal(prop.items.minLength, 1, 'the published item requires a non-empty id')
    assert.equal(prop.items.pattern, '\\S', 'the property refuses whitespace-only ids')
    assert.match(prop.description, /any turn|every turn/, 'the property says naming a child covers every turn')
    assert.match(prop.description, /another session.*adoption/i, 'the property keeps the other-session rule')
    const prompt = svc.__prompt().text
    assert.match(prompt, /adoptedChildIds/, 'the system-prompt adoption paragraph names adoptedChildIds')
    assert.match(prompt, /any turn|every turn/, 'the system prompt states the same all-turn rule')
    assert.doesNotMatch(prompt, /only by listing it in adopted_files/, 'the prompt does not present adopted_files as the only route')
    assert.match(prompt, /either listing it in adopted_files/, 'the prompt states that either route claims a child-written file')
    assert.match(prompt, /needs the adoption of that session/, 'the prompt keeps the other-session adoption clause')
    assert.match(prompt, /not-mine rejection never adopts/, 'the prompt keeps the not-mine clause')
  })
})

// OCR-1: the application side records only the named child's provenance on a
// shared path. The other writer's bytes stay uncovered for a later mine claim.
test('T3 naming one child records only that child provenance on a shared path', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'own.js'), 'const own = 1\n')
  fs.writeFileSync(path.join(repo, 'shared.js'), 'const shared = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const named = childOf(repo, parent.id, 'child-1', 1)
    const other = childOf(repo, parent.id, 'child-2', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, named, 1, 'own.js')
    writerTurn(svc, named, 1, 'shared.js')
    writerTurn(svc, other, 1, 'shared.js')
    const agent = agentFor(repo, parent.id)
    await svc.attest(agent, adoptArgs(['own.js'], repo, { adoptedChildIds: ['child-1'] }))
    const files = adoptedFilesOf(await svc.repositoryReport(agent))
    assert.deepEqual(files.get('shared.js').adoptedFor, ['child-1#1'], 'only the named child provenance is recorded')
    const unadopted = await svc.attest(agent, adoptArgs(['shared.js'], repo))
    assert.equal(unadopted.pass, false, 'the second writer still needs its own adoption')
    assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
  })
})

// OCR-4: writer-id equality, not a prefix match. child-10 must not be adopted
// by naming child-1, and the problem must name the child-10 provenance.
test('T3 a prefix-sharing child id is not adopted by naming a shorter child id', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shared.js'), 'const shared = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const named = childOf(repo, parent.id, 'child-1', 1)
    const other = childOf(repo, parent.id, 'child-10', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, named, 1, 'shared.js')
    writerTurn(svc, other, 1, 'shared.js')
    const agent = agentFor(repo, parent.id)
    const args = adoptArgs(['shared.js'], repo, { adoptedChildIds: ['child-1'] })
    const unadopted = await svc.attest(agent, args)
    assert.equal(unadopted.pass, false, 'naming child-1 does not adopt child-10')
    const problem = unadopted.problems.find(text => /adopt/i.test(text)) ?? ''
    assert.ok(problem, `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    assert.match(problem, /child-10/, `the problem names the other writer: ${problem}`)
  })
})

// OCR-2: the writer id is everything before the last '#'. A writer id that
// contains '#' is matched only by its exact name, not by its leading segment.
test('T3 a writer id containing a hash is parsed before the last hash', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'hash.js'), 'const hash = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const writer = childOf(repo, parent.id, 'a#b', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, writer, 1, 'hash.js')
    const agent = agentFor(repo, parent.id)
    const args = adoptArgs(['hash.js'], repo)
    const unadopted = await svc.attest(agent, { ...args, adoptedChildIds: ['a'] })
    assert.equal(unadopted.pass, false, 'naming a does not adopt writer a#b')
    assert.ok(unadopted.problems.some(problem => /adopt/i.test(problem)), `the report names the adoption: ${JSON.stringify(unadopted.problems)}`)
    const accepted = await svc.attest(agent, { ...args, adoptedChildIds: ['a#b'] })
    assert.equal(accepted.pass, true, `naming the exact writer adopts it: ${JSON.stringify(accepted.blockers)}`)
    const files = adoptedFilesOf(await svc.repositoryReport(agent))
    assert.ok(files.get('hash.js').adoptedFor.includes('a#b#1'), 'the exact writer provenance is recorded')
  })
})

// OCR-3: every adoption problem names both recorded routes, so a model that
// named a child which did not cover the path is told about the other route.
test('T3 an adoption problem names both adopted_files and adoptedChildIds', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shared.js'), 'const shared = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const named = childOf(repo, parent.id, 'child-1', 1)
    const other = childOf(repo, parent.id, 'child-2', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, named, 1, 'shared.js')
    writerTurn(svc, other, 1, 'shared.js')
    const agent = agentFor(repo, parent.id)
    const unadopted = await svc.attest(agent, adoptArgs(['shared.js'], repo, { adoptedChildIds: ['child-1'] }))
    const problem = unadopted.problems.find(text => /adopt/i.test(text)) ?? ''
    assert.match(problem, /adopted_files/, `the problem names adopted_files: ${problem}`)
    assert.match(problem, /adoptedChildIds/, `the problem names adoptedChildIds: ${problem}`)
  })
})

// OCR-9: wrong-typed adoptedChildIds values are clean refusals, not a throw.
test('T3 wrong-type adoptedChildIds values are refused cleanly', () => {
  const notArray = attestSchemaErrors({ repository_root: process.cwd(), adoptedChildIds: 'child-1' })
  assert.ok(notArray.some(error => error.includes('adoptedChildIds must be an array of non-empty child session ids.')), `a non-array value must be refused: ${notArray.join('; ')}`)
  const notString = attestSchemaErrors({ repository_root: process.cwd(), adoptedChildIds: [123] })
  assert.ok(notString.some(error => error.includes('adoptedChildIds must be an array of non-empty child session ids.')), `a non-string entry must be refused: ${notString.join('; ')}`)
})

// OCR-3 round 2: the status report's unadopted problem is model-facing text too.
// It must name both recorded routes, so a model reading status is not steered
// back to per-path adoption. This calls the evaluator directly on the state it
// prints: a child-written file claimed mine whose provenance is not adopted.
test('T3 an unadopted status problem names both adoption routes', () => {
  const repo = tempRepo()
  const absolute = path.join(repo, 'shared.js')
  const snapshot = {
    root: repo, label: 'repo', catalogPath: path.join(repo, '.dsh', 'verification.json'),
    files: [{
      path: 'shared.js', absolute, claim: 'mine', writerId: 'child-1',
      documentation: false, reviewed: false, demonstrated: false,
      provenance: ['child-1#1'], adoptedFor: [], adopted: false, key: 'child-key',
    }],
    itemStates: [],
    attestation: { digest: 'digest', summary: '', createdAt: 0 }, introduced: false, stale: false,
  }
  const evaluated = evaluateRepository(snapshot, readCatalog(repo))
  const problem = evaluated.problems.find(text => text.includes('not adopted'))
  assert.ok(problem, `the report names the unadopted file: ${evaluated.problems.join(' | ')}`)
  assert.match(problem, /adopted_files/, `the status problem names adopted_files: ${problem}`)
  assert.match(problem, /adoptedChildIds/, `the status problem names adoptedChildIds: ${problem}`)
})

// OCR-3 round 2: the docs_checked adoption problem must name both routes on its
// own clause, not just on the sibling claiming-it-mine clause in the same problem.
// The clause is isolated by line so a mutant that touches only the docs site dies
// here even while the shared-constant test stays green.
test('T3 a docs_checked adoption problem names both adoption routes', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'doc.md'), '# Doc\n')
  writeUnitCatalog(repo)
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const writer = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, writer, 1, 'doc.md')
    const agent = agentFor(repo, parent.id)
    const args = {
      action: 'attest', repository_root: repo,
      claims: [{ path: 'doc.md', decision: 'mine' }],
      docs_checked: true,
      demonstrated_files: [{ path: 'doc.md', note: 'read the doc' }],
      items: [{ id: 'unit', state: 'passed' }], summary: 'Cover the child doc write.',
    }
    const unadopted = await svc.attest(agent, args)
    assert.equal(unadopted.pass, false, 'docs_checked over a child-written doc stays unfinished')
    const clause = unadopted.problems.find(line => line.includes('not adopted')) ?? ''
    assert.ok(clause, `the report names the unadopted doc: ${JSON.stringify(unadopted.problems)}`)
    assert.match(clause, /doc\.md/, 'the docs_checked problem names the documentation file')
    assert.match(clause, /adopted_files/, `the problem names adopted_files: ${clause}`)
    assert.match(clause, /adoptedChildIds/, `the problem names adoptedChildIds: ${clause}`)
    const accepted = await svc.attest(agent, { ...args, adopted_files: ['doc.md'] })
    assert.equal(accepted.pass, true, `adopting the doc writer explicitly passes: ${JSON.stringify(accepted.blockers)}`)
  })
})

// OCR-4 round 2, mirrored direction: exact writer-id equality in both prefix
// directions. The shorter writer child-1 must not be adopted by naming a longer
// child id child-10, even though 'child-10' starts with 'child-1'. Naming the
// exact writer must still adopt it.
test('T3 a shorter writer id is not adopted by naming a longer child id', async t => {
  const repo = tempRepo()
  fs.writeFileSync(path.join(repo, 'shared.js'), 'const shared = 1\n')
  await withCleanup(service(), async svc => {
    const parent = parentOf(repo)
    const writer = childOf(repo, parent.id, 'child-1', 1)
    parentIdleTurn(svc, parent, 1)
    writerTurn(svc, writer, 1, 'shared.js')
    const agent = agentFor(repo, parent.id)
    const args = adoptArgs(['shared.js'], repo, { adoptedChildIds: ['child-10'] })
    const unadopted = await svc.attest(agent, args)
    assert.equal(unadopted.pass, false, 'naming child-10 does not adopt writer child-1')
    const claimingMine = unadopted.problems.find(text => /written by child-1(?!\d)/.test(text)) ?? ''
    assert.ok(claimingMine, `the report names the uncovered writer: ${JSON.stringify(unadopted.problems)}`)
    assert.match(claimingMine, /adopt/i, 'the problem names the adoption')
    const accepted = await svc.attest(agent, { ...args, adoptedChildIds: ['child-1'] })
    assert.equal(accepted.pass, true, `naming the exact writer adopts it: ${JSON.stringify(accepted.blockers)}`)
  })
})
