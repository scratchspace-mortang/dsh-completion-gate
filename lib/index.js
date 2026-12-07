import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { catalogPathOf, readCatalog, registerItems } from './catalog.js'
import { ChangeTracker, changeDigest, contentKey, gitHistoryFacts, isTrackedFile, readGitPathStates, readTurnChanges } from './changes.js'
import { addedLinesForRecord, cleanText, resolveConfig, scanSecurity } from './core.js'
import { advisoryMessage, registerMarkdown, repositoriesMarkdown } from './report.js'
import { gitRootOf, owningRoot, realPathOf } from './repositories.js'
import { defaultSettingsPath, editableConfig, mergeSettings, readSavedSettings, removeSavedSettings, sanitizeSettingsPatch, settingsSummary, writeSavedSettings } from './settings.js'
import { ITEM_STATES, RepositoryTracker, attestSchemaErrors, evaluateRepository, groupKindOf, planAttest, repairAttestArgs, snapshotDigest } from './tracker.js'

const API_PREFIX = '/api/completion-gate/v1'
// The host admits a durable message source whose kind is a non-empty string other than the
// bare 'plugin' (session-format-v3-to-v4 message-sources.ts). The bare kind is the retired V3
// wrapper; the producer-owned form names this package, and no reader here needs the old field.
const SOURCE = Object.freeze({ kind: 'plugin:dsh-completion-gate' })
// Ticket personal#0k21: at most one non-credential advisory per session per hour.
// The hour is a settled constant (spec Q1), not a setting.
const ADVISORY_HOUR_MS = 60 * 60 * 1000

export const name = 'completion-gate'
export const inject = ['tools', 'commands', 'webServer', 'systemPrompt']

function sessionKey(agent) { return String(agent?.id || agent?.session?.header?.id || 'unknown') }
function sessionCwd(agent) { return String(agent?.session?.header?.cwd || '') }

// The three item fields an attest may carry without being asked for: the tool advertises them, but only id, state, and
// reason change ledger state. M2 removes these before validation and warns instead of refusing the call; any other key
// is reported by the schema check as a warning and has no effect on the stored state.
const IGNORED_ITEM_KEYS = new Set(['name', 'proves', 'command'])
function normalizeAttestArgs(args) {
  const clean = { ...args }
  const ignored = new Set()
  delete clean.verbose
  if (Array.isArray(clean.items)) {
    clean.items = clean.items.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const kept = {}
      for (const [key, value] of Object.entries(item)) {
        if (!IGNORED_ITEM_KEYS.has(key)) kept[key] = value
        else ignored.add(key)
      }
      return kept
    })
  }
  return { clean, ignored: [...ignored].sort() }
}

// The report's group and batch lines are presentation only: M1 owns the authoritative expansion and claim decisions.
// This reads the same group grammar through groupKindOf and the same path resolution through realPathOf so the count
// names exactly the filed paths the renderer will hide, but it never changes a claim, adoption, or review decision.
async function expandForReport(value, root, files) {
  const raw = String(value)
  const kind = groupKindOf(raw)
  const core = kind === 'pattern' ? raw.slice(0, -1) : raw
  const separator = /[\\/]$/.test(core)
  const stemText = separator ? core.slice(0, -1) : core
  let resolved = path.resolve(root, stemText)
  try { resolved = (await realPathOf(resolved)) ?? resolved } catch { resolved = path.resolve(root, stemText) }
  if (kind === 'exact') return [resolved]
  const stem = separator ? resolved + path.sep : resolved
  return files.filter(file => file.absolute.startsWith(stem)).map(file => file.absolute)
}

async function reportSections(snapshot, args, plan) {
  const claims = Array.isArray(args.claims) ? args.claims : []
  // One counted group line per distinct value. The same value may be filed in claims, a review, an adoption and a
  // demonstration; those are four mentions of one group, not four groups. Deduplicating here leaves the hide set
  // (the union of the matched paths) and every expansion rule untouched.
  const groups = []
  const seenGroups = new Set()
  const addGroup = async value => {
    if (typeof value !== 'string' || groupKindOf(value) === 'exact') return
    if (seenGroups.has(value)) return
    seenGroups.add(value)
    groups.push({ value, paths: await expandForReport(value, snapshot.root, snapshot.files) })
  }
  for (const claim of claims) if (typeof claim?.path === 'string') await addGroup(claim.path)
  for (const value of Array.isArray(args.reviewed_code_files) ? args.reviewed_code_files : []) await addGroup(value)
  for (const value of Array.isArray(args.adopted_files) ? args.adopted_files : []) await addGroup(value)
  for (const entry of Array.isArray(args.demonstrated_files) ? args.demonstrated_files : []) if (typeof entry?.path === 'string') await addGroup(entry.path)
  const batchEntries = claims.filter(claim => claim && typeof claim === 'object' && typeof claim.before_commit === 'string')
  const batches = []
  if (batchEntries.length && plan) {
    const explicit = new Set()
    for (const claim of claims) if (typeof claim?.path === 'string') for (const absolute of await expandForReport(claim.path, snapshot.root, snapshot.files)) explicit.add(absolute)
    const cleared = new Set(plan.claims.filter(claim => claim.decision === 'not-mine' && !explicit.has(claim.absolute)).map(claim => claim.absolute))
    // One counted line per before_commit value, named by that value alone. With one value the plan's cleared set is
    // already that value's own set, so the report adds no git read. With several values, plan.claims holds only the
    // union and does not record which entry cleared which path, so ask the owner of git facts for each value's own
    // set and intersect it with the plan's decisions. The entry-independent states are read once for the whole set.
    const names = [...new Set(batchEntries.map(entry => entry.before_commit))]
    if (names.length === 1) {
      batches.push({ name: names[0], paths: [...cleared] })
    } else {
      const paths = snapshot.files.map(file => file.absolute)
      const states = await readGitPathStates(snapshot.root, paths)
      for (const name of names) {
        const facts = await gitHistoryFacts(snapshot.root, name, paths, states)
        batches.push({ name, paths: (facts.before ?? []).filter(absolute => cleared.has(absolute)) })
      }
    }
  }
  return { groups, batches }
}

function isSubagent(agent) {
  const header = agent?.session?.header
  return Boolean(header?.parentSession) || Number(header?.delegationDepth || 0) > 0
}

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

function sameOrigin(req) {
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers?.origin
  const host = req.headers?.host
  if (typeof origin !== 'string') return req.headers?.['sec-fetch-site'] === 'same-origin'
  if (typeof host !== 'string') return false
  try { return new URL(origin).host === host } catch { return false }
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw new Error('Request body is too large.')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function messageContent(message) {
  const text = [], reasoning = []
  let toolCalls = 0
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text)
    else if (block?.type === 'reasoning' && typeof block.text === 'string') reasoning.push(block.text)
    else if (block?.type === 'tool-call') toolCalls += 1
  }
  return { text: text.join('\n').trim(), reasoning: reasoning.join('\n').trim(), toolCalls }
}

// Phrases that show the model's own pending work: "I need to", "I will" or "I'll" before a work verb, "let me"
// before a work verb, "in parallel" before a work verb, and "need to" with no subject (at a sentence start, at a
// bullet, or after and, but, or still). Advice to the user is not pending work: "you need to", "we need to", and
// a next-step line ("Next step: run the build again.", "Next step: we will publish after review.").
const FUTURE_INTENT = [
  /\bnow\s+i\s+need\b/i,
  /\bnext\s+i(?:'ll|\s+will|\s+need\s+to)\b/i,
  /\bi\s+(?:still\s+)?need\s+to\b/i,
  /\blet\s+me\s+(?:check|inspect|trace|verify|test|run|search|read|look|implement|fix|continue|start|compare|review|open)\b/i,
  /\bi(?:'ll|\s+will)\s+(?:now\s+)?(?:check|inspect|trace|verify|test|run|search|read|look|implement|fix|continue|start|compare|review|open)\b/i,
  /\bin\s+parallel\s+(?:start|begin|launch|kick|spawn|run|check|inspect|trace|verify|search|read|look|implement|fix|continue|compare|open)\b/i,
  /(?:^|[.!?;:\n]\s*|[-*]\s+|,\s*|\b(?:and|but|or)\s+)(?:(?:still|also|now)\s+)*need\s+to\s+(?:see|check|inspect|trace|verify|test|run|search|read|implement|fix)\b/i,
]

// The turn events the gate reads, fed from the session/event hook. A turn runs from its turn/start to its turn/end, and
// events after its turn/end are not kept. The host does not publish a session's seed events to the hook, so a turn that
// began before the gate started has no turn/start here (ACCEPT-H4). Only the most recent turns of a session are kept.
const TURN_EVENT_TYPES = new Set(['turn/start', 'turn/end', 'tool/call', 'tool/result', 'assistant/message'])
const TURNS_KEPT = 20

class TurnEvents {
  constructor() { this.sessions = new Map() }

  observe(session, event) {
    const id = String(session?.id ?? '')
    if (!id || !TURN_EVENT_TYPES.has(event?.type)) return
    const turn = Number(event?.data?.turn)
    if (!Number.isInteger(turn)) return
    let turns = this.sessions.get(id)
    if (!turns) this.sessions.set(id, turns = new Map())
    let record = turns.get(turn)
    if (!record) {
      turns.set(turn, record = { started: false, ended: false, events: [] })
      if (turns.size > TURNS_KEPT) turns.delete(turns.keys().next().value)
    }
    if (record.ended) return
    record.events.push(event)
    if (event.type === 'turn/start') record.started = true
    if (event.type === 'turn/end') record.ended = true
  }

  // The events of one turn, in order. Empty when the hook saw none of them.
  events(sessionId, turn) { return this.sessions.get(String(sessionId ?? ''))?.get(Number(turn))?.events ?? [] }

  forget(sessionId) { this.sessions.delete(String(sessionId ?? '')) }
}

export function turnEvidence(turnEvents) {
  const current = Array.isArray(turnEvents) ? turnEvents : []
  const assistant = current.filter(event => event?.type === 'assistant/message')
  const toolCalls = current.filter(event => event?.type === 'tool/call')
  const toolResults = current.filter(event => event?.type === 'tool/result')
  const content = messageContent(assistant.at(-1)?.data?.message)
  // With user-facing text, the text alone is judged, so reasoning that says "I need to check" does not block a
  // complete answer. Reasoning is judged only as reasoning-only output after tool work. A reasoning-only turn with no
  // tool call before it is not judged, so it passes.
  const judged = content.text || (toolCalls.length > 0 ? content.reasoning : '')
  return {
    assistantMessages: assistant.length,
    toolCalls: toolCalls.length,
    toolResults: toolResults.length,
    text: content.text,
    reasoning: content.reasoning,
    futureIntent: FUTURE_INTENT.some(pattern => pattern.test(judged)),
    reasoningOnlyAfterTools: toolCalls.length > 0 && Boolean(content.reasoning) && !content.text && content.toolCalls === 0,
  }
}

export class CompletionGateService {
  constructor(ctx, profileConfig = {}, deps = {}) {
    this.ctx = ctx
    this.profileConfig = resolveConfig(profileConfig)
    this.settingsPath = deps.settingsPath || defaultSettingsPath()
    const saved = readSavedSettings(this.settingsPath)
    this.config = mergeSettings(this.profileConfig, saved)
    this.hasSavedSettings = Boolean(saved)
    this.states = new Map()
    this.changes = new ChangeTracker(path.dirname(this.settingsPath))
    this.turns = new TurnEvents()
    // The last HEAD read for each nested repository path, so a failed read keeps the identity the path had.
    this.nestedHeads = new Map()
    // The repositories each session changed, held in memory per session (see lib/tracker.js).
    this.repositories = new RepositoryTracker()
    // The last attest call of each session, so the next call of that session starts after it (see attest).
    this.attesting = new Map()
    // The last register transaction of each repository root, so one repository's read-modify-write cycles never overlap
    // across sessions (see registerQueued).
    this.registering = new Map()
    this.disposers = []
  }

  state(agent) { return this.stateFor(sessionKey(agent)) }

  // The stop bookkeeping of one session. `promptId` is the latest real user message the session received, and
  // `spokenPromptId` is the prompt the advisory last spoke for. The advisory speaks only while those differ, so it
  // sends at most one message per real prompt (see stopping and observePrompt). Both start empty, so no stop speaks
  // before a real prompt arrives. `lastAdvisoryAt` is the time the advisory last spoke (null before the first),
  // and `heldAdvisory` is the latest advisory facts the hour silenced, spoken at the first prompt-eligible stop
  // at/after the hour (see stopping).
  stateFor(id) {
    const sessionId = String(id ?? '')
    if (!this.states.has(sessionId)) this.states.set(sessionId, {
      continuationTurn: 0, continuationBlocks: 0, recoveryPending: false, promptId: '', spokenPromptId: '',
      lastAdvisoryAt: null, heldAdvisory: null, heldCredentials: [], heldGaps: [],
    })
    return this.states.get(sessionId)
  }

  applies(agent) { return this.config.gateSubagents || !isSubagent(agent) }

  // Changing settings restarts the premature-stop bookkeeping. Claims, item states, attestations, and the
  // advisory's one-message-per-prompt bound are kept, so a settings change cannot speak twice in one prompt.
  restartStopBookkeeping() {
    for (const state of this.states.values()) {
      state.continuationTurn = 0
      state.continuationBlocks = 0
      state.recoveryPending = false
    }
  }

  updateSettings(patch) {
    const cleanPatch = sanitizeSettingsPatch(patch)
    const next = resolveConfig({ ...editableConfig(this.config), ...cleanPatch })
    writeSavedSettings(this.settingsPath, next)
    this.config = next
    this.hasSavedSettings = true
    this.restartStopBookkeeping()
    return settingsSummary(this.config)
  }

  resetSettings() {
    removeSavedSettings(this.settingsPath)
    this.config = resolveConfig(this.profileConfig)
    this.hasSavedSettings = false
    this.restartStopBookkeeping()
    return settingsSummary(this.config)
  }

  // The host change recorder is read without an inject requirement: listing it in `inject`
  // would make it a required dependency and unload this plugin wherever the recorder is not
  // mounted. `ctx.reflect.get` returns undefined instead, which the gate reports as
  // "changes cannot be determined" rather than treating the workspace as unchanged.
  changeService() {
    try { return this.ctx?.reflect?.get?.('workspaceChanges') ?? null } catch { return null }
  }

  // The latest turn this session opened. The tracker advances it from `turn/start`, so a tool
  // call inside a turn resolves that same turn, and the stop handler passes its own turn.
  currentTurn(agent) { return this.changes.lastTurn(sessionKey(agent)) }

  // A real user prompt is a `user/message` whose source kind is the host's `user` kind, the queued direct prompt.
  // The gate's own steer and its premature-stop followup carry this plugin's source kind, and synthetic context
  // carries its producer's kind (a census of recent session logs found time-context, tool-jobs, skill-router,
  // agent-message, subagent-settled, model-selection, and repeat-tool-reminder), so none of them starts a prompt. The
  // prompt is named by its own message id, which the host always assigns, and never by its turn: a steer-mode prompt
  // lands in a turn that already had one, and the two must not merge. Until the first real prompt arrives the bound
  // is unarmed, so an earlier stop cannot spend a prompt's message.
  observePrompt(session, event) {
    if (event?.type !== 'user/message' || event?.data?.source?.kind !== 'user') return
    const id = String(session?.id ?? '')
    const promptId = String(event?.data?.id ?? '')
    if (!id || !promptId) return
    this.stateFor(id).promptId = promptId
  }

  // Resolve what this turn changed, from the host's turn-scoped record. `determined: false`
  // means the source could not be trusted, and the gate says so in its advisory.
  async turnChanges(agent, requestedTurn = null, { stopping = false } = {}) {
    if (!sessionCwd(agent)) throw new Error('Completion Gate requires session.header.cwd')
    const turn = Number.isInteger(requestedTurn) ? requestedTurn : this.currentTurn(agent)
    const id = sessionKey(agent)
    const record = readTurnChanges({
      service: this.changeService(), tracker: this.changes, sessionId: id, turn,
      // The recorder never covers a subagent session, so for one of those a missing announcement
      // means the source is blind rather than that the turn changed nothing.
      recorded: !isSubagent(agent),
      // A missing record reads as "changed nothing" only once the turn has ended (its `turn/end`) or
      // at its stop-time check. Inside an open turn the recorder may simply not have written that
      // turn's record yet. Before any turn has started, the session has made no changes to attribute,
      // so a missing record is accurate.
      inTurn: !stopping && turn > 0 && !this.changes.hasEnded(id, turn),
    })
    // The operator's cap bounds what the gate will handle, but it must not silently exempt the
    // files beyond it from review: a truncated inventory means the complete changed set is
    // unknown, which is reported rather than treated as an unchanged or fully reviewed turn.
    const capped = record.files.length > this.config.maxChangedFiles
    const files = record.files.slice(0, this.config.maxChangedFiles)
    const determined = record.determined && !capped
    const service = this.changeService()
    let addedLines = [], diffGaps = []
    if (determined && record.seq !== null && files.length && service?.diff) {
      const collected = await addedLinesForRecord(service, id, record.seq, files, new AbortController().signal)
      addedLines = collected.lines
      diffGaps = collected.gaps
    }
    // The identity covers the changed files and their current bytes, never the record's sequence
    // number, so a later stop that re-records the same change set keeps earlier evidence valid.
    // An undetermined record takes a marker in the sequence slot, so it never shares an identity
    // with a determined record over the same files.
    const base = record.base || sessionCwd(agent)
    const contents = []
    const nested = { heads: this.nestedHeads, unreadable: [], unresolved: [] }
    for (const file of files) contents.push(`${file}\u0000${await contentKey(base, file, nested)}`)
    return {
      turn, sessionId: id,
      seq: record.seq, determined, addedLines, diffGaps, nestedUnreadable: nested.unreadable,
      reason: capped
        ? `This turn changed ${record.files.length} files, over the configured limit of ${this.config.maxChangedFiles}, so the complete set of changed files cannot be determined.`
        : record.reason,
      files,
      fingerprint: changeDigest(id, turn, determined ? null : 'undetermined', contents),
    }
  }

  // The attest action. It records one repository's claims, reviewed code files, documentation check, and item states, then
  // reports what the repository still owes. The gate never refuses a model's own attest: a malformed argument, an entry
  // naming something the repository does not hold, or a nested repository with no readable HEAD is named as a warning
  // and left out, and every other part of the call is stored. No check starts here.
  async attest(agent, args = {}) {
    const { clean, ignored } = normalizeAttestArgs(args)
    const warnings = attestSchemaErrors(clean)
    const repaired = repairAttestArgs(clean)
    const id = sessionKey(agent)
    return this.queued(id, () => this.stagedAttest(agent, repaired.args, id, { verbose: args?.verbose === true, ignored, warnings, dropped: repaired.dropped }))
  }

  // Runs one call that changes a session's tracker after the session's earlier such calls settle. Each call stages a copy of
  // the tracker and adopts it when it passes, so an overlapping call would let the later adopt replace the earlier call's
  // claims with its own older copy.
  queued(id, work) {
    const previous = this.attesting.get(id) ?? Promise.resolve()
    const call = previous.then(work)
    this.attesting.set(id, call.catch(() => {}))
    return call
  }

  // Runs one register transaction for a repository after every earlier register transaction of the same root, across
  // all sessions. Two sessions' read-modify-write cycles on one catalog must not overlap: the second read starts only
  // after the first has committed both files, so neither write overwrites the other. Attest and other actions keep the
  // per-session queue above.
  registerQueued(root, work) {
    const previous = this.registering.get(String(root)) ?? Promise.resolve()
    const call = previous.then(work)
    this.registering.set(String(root), call.catch(() => {}))
    return call
  }

  async stagedAttest(agent, args, id, render = {}) {
    const staged = this.repositories.stage(id)
    const report = await this.repositoryReport(agent, staged)
    const workspace = await this.turnChanges(agent)
    // Model claim route: file each claimed path that exists on disk but has no record entry, under its owning root.
    // The absolute is resolved against the claimed repository_root and canonicalized inside fileClaim, and the root
    // is validated there through the git lookup. Filing happens in the staged copy, so a filed path and the plan that
    // names it are adopted together. A name with no file on disk is left unfiled, so planAttest reports it as not a
    // changed file and leaves it out, except a tracked deletion: a shell deletion leaves no bytes but stays tracked in
    // git, so it files with the absent content digest. The register scope below is unchanged: only attest admits.
    const fallbackCwd = sessionCwd(agent)
    // A root the OS cannot resolve (a NUL byte) falls back to the session cwd, and the plan reports the entry that named
    // it. No model-supplied value may turn the call into a thrown error.
    let requestedBase
    try { requestedBase = path.resolve(fallbackCwd, String(args.repository_root ?? '').trim()) } catch { requestedBase = fallbackCwd }
    let claimFiled = false
    for (const claim of Array.isArray(args.claims) ? args.claims : []) {
      if (!claim || typeof claim.path !== 'string' || !claim.path.trim()) continue
      // A group value expands over paths already filed in this session, so it
      // needs no claim-route filing here; planAttest resolves it against the
      // staged snapshot and applies the entry's own decision to every match.
      // The skip is permanent for that value: a group claim never files a new
      // path, so planAttest's no-match problem names an exact claim of the
      // concrete path as the action that does file it.
      if (groupKindOf(claim.path) !== 'exact') continue
      let rawAbsolute
      try { rawAbsolute = path.resolve(requestedBase, claim.path) } catch { continue }
      let exists = true
      try { await fs.promises.lstat(rawAbsolute) }
      catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') exists = false
        // A path the OS refuses (no permission on an ancestor, a name over the limit) is left unfiled rather than
        // thrown: planAttest reports it as a path it could not check, and every other entry still applies.
        else continue
      }
      if (!exists) {
        // A missing claim files only when git still tracks it (a shell deletion). A typo never was tracked.
        let canonical = rawAbsolute
        try { canonical = (await realPathOf(rawAbsolute)) ?? rawAbsolute } catch { canonical = rawAbsolute }
        let root
        try { root = await owningRoot(canonical, fallbackCwd) } catch { root = fallbackCwd }
        let tracked = false
        try { tracked = await isTrackedFile(canonical, root) } catch { tracked = false }
        if (!tracked) continue
      }
      await staged.fileClaim(id, rawAbsolute, fallbackCwd)
      claimFiled = true
    }
    if (claimFiled) await staged.refresh(id, { heads: this.nestedHeads, unreadable: [], unresolved: [] })
    // An unseen root is attested as a repository with no changed file: the call applies what it can and the report says
    // what the repository still owes, so a root the turn record has not reached yet never costs the model a refusal.
    const { root } = await this.seenRoot(agent, args.repository_root, staged)
    const snapshot = staged.repositories(id).find(repo => repo.root === root) ?? {
      root, label: path.basename(root), catalogPath: catalogPathOf(root),
      files: [], itemStates: [], attestation: null, introduced: false, stale: false,
    }
    // A nested repository whose HEAD cannot be read keeps no readable content key. Its file stays out of the review and
    // demonstration lists, and the warning says why; the rest of the call still applies.
    // The same fallback cwd fileClaim files under above, so the plan's claim-route advice names the root the claim
    // route will actually file under (git root if present, else the fallback cwd).
    const plan = await planAttest(snapshot, args, readCatalog(root), fallbackCwd)
    const sections = await reportSections(snapshot, args, plan)
    // An attest with no changed file, no entry, and no item state records nothing, so it creates no empty repository
    // entry for the session: it is answered with the repository's obligations as they stand.
    const recordsSomething = snapshot.files.length || plan.claims.length || plan.reviewed.length || plan.demonstrated.size || plan.items.length
    if (recordsSomething) {
      staged.applyAttest(id, root, plan, Date.now())
      this.repositories.adopt(id, staged)
    }
    const after = this.repositories.repositories(id).find(repo => repo.root === root) ?? snapshot
    const evaluated = evaluateRepository(after, readCatalog(root))
    // A call that had to leave an entry out is not a pass, even when the repository itself owes nothing: the dropped
    // claim, review, or item state is named in the warnings and in blockers.
    const callProblems = plan.problems ?? []
    const droppedSomething = (render.dropped ?? 0) > 0
    const warnings = [...(render.warnings ?? []), ...(plan.problems ?? [])]
    if (render.ignored?.length) warnings.push(`attest went through, but only id, state, and reason were relevant on items, so ${render.ignored.join(', ')} were ignored.`)
    const section = repositoriesMarkdown({ turn: report.turn, notices: report.notices, warnings, repositories: [evaluated], verbose: render.verbose === true, groups: sections.groups, batches: sections.batches })
    return {
      pass: evaluated.complete && callProblems.length === 0 && !droppedSomething,
      problems: [...evaluated.problems, ...callProblems],
      blockers: [...evaluated.problems, ...callProblems],
      fingerprint: workspace.fingerprint,
      markdown: `# Completion Gate attest\n\n${section}`,
    }
  }

  // Clears this session's claims, item states, and attestations, and its premature-stop bookkeeping. The advisory's
  // one-message-per-prompt bound is kept, so a reset cannot speak twice in the same prompt. The repository tracker
  // forgets the session, so the next read files the session's turns again with every file unclaimed. No repository,
  // catalog, or file is touched.
  reset(agent) {
    const state = this.state(agent)
    state.continuationTurn = 0
    state.continuationBlocks = 0
    state.recoveryPending = false
    this.repositories.forget(sessionKey(agent))
  }

  premature(agent, turn) {
    if (!this.config.preventPrematureStops) return null
    const state = this.state(agent)
    const evidence = turnEvidence(this.turns.events(sessionKey(agent), turn))
    const emptyRecovery = state.recoveryPending && evidence.assistantMessages > 0 && !evidence.text && !evidence.reasoning && evidence.toolCalls === 0
    const unfinished = evidence.futureIntent || evidence.reasoningOnlyAfterTools || emptyRecovery
    if (!unfinished) {
      state.continuationBlocks = 0
      state.recoveryPending = false
      state.continuationTurn = turn
      return null
    }
    if (state.continuationBlocks >= this.config.prematureStopMaxContinuations) {
      state.recoveryPending = false
      return null
    }
    state.continuationTurn = turn
    state.continuationBlocks += 1
    state.recoveryPending = true
    return { ...evidence, emptyRecovery }
  }

  followupContinue(agent, evidence) {
    const why = evidence.emptyRecovery
      ? 'The previous recovery turn returned no useful assistant content.'
      : evidence.reasoningOnlyAfterTools
        ? 'The latest step ended with reasoning after tool work but no user-facing completion.'
        : 'The latest response explicitly described pending next actions.'
    agent.followup({
      id: crypto.randomUUID(), role: 'user',
      content: [{ type: 'text', text: `PREMATURE STOP RECOVERY: Continue the unfinished task. ${why} Execute the pending investigation or implementation now. Do not summarize or claim completion yet.` }],
      source: SOURCE,
    })
  }

  async stopping({ agent, turn, signal }) {
    if (!this.config.enabled || !this.applies(agent)) return
    const premature = this.premature(agent, turn)
    if (premature) {
      // The panel reads the tracker, so this stop files the turn before the recovery returns. A failed read must not
      // cost the recovery follow-up: the next evaluation files the turn again.
      try { await this.repositoryReport(agent) } catch {}
      this.followupContinue(agent, premature)
      return
    }
    // The stop path reads what this turn changed and the state of every repository the session changed. It runs no check
    // or probe, and it never stops the turn: at most one advisory steer per real user prompt.
    const id = sessionKey(agent)
    // The turn's own record and the repositories are read apart, so a repository read that fails still leaves the
    // changed lines of this turn to scan: a credential in them is visible evidence, and losing it would spend the
    // prompt's one message on the failure alone.
    let workspace = null, report = null, failure = ''
    try {
      workspace = await this.turnChanges(agent, turn, { stopping: true })
    } catch (error) { failure = cleanText(error?.message || error, 1000) || 'unknown error' }
    const scanned = !failure && workspace.determined && this.config.securityScan
    const credentials = scanned ? scanSecurity(workspace.addedLines) : []
    if (!failure) {
      try {
        report = await this.repositoryReport(agent)
      } catch (error) { failure = cleanText(error?.message || error, 1000) || 'unknown error' }
    }
    const undetermined = failure ? `Completion Gate could not evaluate the workspace: ${failure}.` : (workspace.determined ? null : workspace.reason)
    const open = failure ? [] : report.repositories.filter(repo => !repo.complete)
    // A nested repository whose HEAD could not be read keeps the identity it had, so the repository can read as complete. The
    // notice says the gate could not check its current commit at this stop, which no repository line above would show. Both
    // the nested repositories this turn changed and the attested ones that the status refresh read are named, once each.
    const unreadable = failure ? [] : [...new Set([...workspace.nestedUnreadable, ...report.nestedUnreadable])]
    // A turn whose files could not be attributed is named, because the gate saw that failure. Its files are in no
    // repository listed below, so the message asks for them to be checked by hand.
    const attribution = failure ? [] : report.attribution.map(item => `Completion Gate could not attribute the changed files of turn ${item.turn} to their repositories: ${item.message}. Those files are not listed below, so check them yourself.`)
    const notices = [...new Set([...unreadable.map(file => `Nested repository ${file}: could not read its HEAD at this stop, so the gate could not check its current commit.`), ...attribution, ...(report?.coverageNotices ?? [])])]
    // The unread-file and credential content is held separately below, so the advisory facts this stop carries are
    // only the undetermined reason, the notices, and the open repositories. Both hold paths share this one fact
    // set: a stop whose only content is credentials or an unread file never overwrites the facts an earlier stop
    // held. `hasAdvisoryFacts` is the same guard for the prompt bound and the hourly bound, so the two bounds
    // cannot disagree about what counts as advisory facts.
    const advisoryFacts = { undetermined, notices: [...notices], repositories: [...open] }
    const hasAdvisoryFacts = Boolean(advisoryMessage(advisoryFacts))
    // The unread-file line belongs to the credential scan, so it is sent only while that scan is on.
    const gaps = !scanned ? [] : workspace.diffGaps
    // The prompt bound: one message since the latest real user message. `promptId` moves only when a real user
    // message arrives (observePrompt). The gate's own steer stays inside the same turn and the premature-stop
    // recovery followup carries this plugin's source, so neither re-arms the message, and a changed change set does
    // not either. A credential hit or an unread file seen at a stop the bound silences is kept, because the change
    // record is turn-scoped and the next prompt would never read those lines again. Two silent stops of one prompt
    // rescan the same turn, so a hit is kept once by its rule, line and matched text, and an unread file once by its
    // path and error: a later stop over a changed file set can meet a different hit or file at the same position.
    const state = this.state(agent)
    if (state.spokenPromptId === state.promptId) {
      for (const hit of credentials) if (!state.heldCredentials.some(kept => kept.id === hit.id && kept.line === hit.line && kept.text === hit.text)) state.heldCredentials.push(hit)
      for (const gap of gaps) if (!state.heldGaps.some(kept => kept.path === gap.path && kept.reason === gap.reason)) state.heldGaps.push(gap)
      // Advisory facts other than credentials and gaps are held too, latest wins, mirroring the hourly branch below.
      // The shared facts guard keeps a credential-only or gap-only stop from overwriting a held advisory with empty facts.
      if (hasAdvisoryFacts) state.heldAdvisory = advisoryFacts
      return
    }
    const carried = state.heldCredentials
    // The same turn rescanned yields the same unread file, so one message names an unread file once by its path.
    const unread = [...state.heldGaps, ...gaps]
    const diffGaps = [...new Set(unread.map(gap => gap.path))].map(file => unread.find(gap => gap.path === file))
    const allCredentials = [...carried, ...credentials]
    const currentText = advisoryMessage({ undetermined, notices, repositories: open, credentials: allCredentials, diffGaps })
    const held = state.heldAdvisory
    // A stop with nothing to say, and nothing held, speaks nothing and holds everything: it neither spends the
    // message nor drops what it is holding (existing behavior).
    if (!currentText && !held) return
    // The hourly bound, checked after the prompt bound above: at most one non-credential advisory per session
    // per hour. The first advisory (no last-advisory time) speaks at once and starts the hour. A stop inside
    // the hour holds the latest throttled facts (a newer one replaces an older held one) and stays silent; they
    // speak at the first prompt-eligible stop at/after the hour that has an advisory or held facts. An advisory
    // carrying credential hits is not throttled: its existing hold-and-carry behavior is preserved, and a speak
    // restarts the hour (see the speak below). Unread-file gaps of a throttled stop go into heldGaps, the same
    // hold-and-carry mechanism the prompt bound uses, so they ride the next spoken advisory.
    const hasCredentials = allCredentials.length > 0
    const now = Date.now()
    const withinHour = state.lastAdvisoryAt !== null && now - state.lastAdvisoryAt < ADVISORY_HOUR_MS
    if (withinHour && !hasCredentials) {
      if (hasAdvisoryFacts) state.heldAdvisory = advisoryFacts
      // Unread-file gaps ride heldGaps outside the facts condition, so a stop whose only content is an unread file
      // keeps its gap for the next spoken advisory without touching the held facts.
      for (const gap of gaps) if (!state.heldGaps.some(kept => kept.path === gap.path && kept.reason === gap.reason)) state.heldGaps.push(gap)
      return
    }
    // Speak: the spoken advisory carries the newest held facts, never an older set, merged with this stop's own
    // facts. A repository this stop re-evaluates is named by its current state; a held repository it no longer
    // names is still named from the held snapshot.
    let text = currentText
    let spokenRepositories = open
    if (held) {
      const mergedUndetermined = held.undetermined && undetermined && held.undetermined !== undetermined
        ? `${held.undetermined} ${undetermined}`
        : (undetermined ?? held.undetermined)
      const byRoot = new Map()
      // A held repository this stop does not re-evaluate as open is a held snapshot, not current
      // unfinished work: the current report may show it complete, so it is labelled historical.
      for (const repo of held.repositories) byRoot.set(repo.root, { ...repo, historical: true })
      for (const repo of open) byRoot.set(repo.root, repo)
      spokenRepositories = [...byRoot.values()]
      // A held notice is a fact from the silenced stop, so it is marked as hold-time rather than claimed as a
      // current observation: its prefix names the silenced stop, and a nested-HEAD notice's "at this stop" becomes
      // "at the silenced stop", so the replay never says the failure happened now. Fresh notices keep their wording.
      // A held notice this stop re-observed as a current notice is the same fact persisting: it prints once, with
      // the current wording, so the held copy is dropped before prefixing (after prefixing its text no longer
      // matches the current copy and the set below could not dedupe them).
      const currentNotices = new Set(notices)
      const heldNotices = held.notices.filter(notice => !currentNotices.has(notice)).map(notice => `At the silenced stop: ${notice.replace('at this stop', 'at the silenced stop')}`)
      text = advisoryMessage({ undetermined: mergedUndetermined, notices: [...new Set([...heldNotices, ...notices])], repositories: spokenRepositories, credentials: allCredentials, diffGaps })
    }
    if (!text) return
    state.spokenPromptId = state.promptId
    state.lastAdvisoryAt = now
    state.heldAdvisory = null
    state.heldCredentials = []
    state.heldGaps = []
    agent.steer({ id: crypto.randomUUID(), role: 'user', content: [{ type: 'text', text }], source: SOURCE })
    // The message reached the session, so the introduction of each repository it named is not shown again.
    // A historical held snapshot is not the introduction of that repository's current state.
    for (const repo of spokenRepositories) if (!repo.historical) this.repositories.markIntroduced(id, repo.root)
  }

  // The operator panel's view. The sessions and repositories are the tracker's stored state, so a stop that has filed its
  // turn is visible without a later gate run. This reads recorded state and each repository's catalog from disk; it
  // refreshes no content key and starts no check, so a row can lag a change until the next evaluation replaces it.
  snapshot() {
    const sessions = [...this.repositories.sessions.keys()].sort().map(id => this.sessionSnapshot(id))
    return {
      settings: settingsSummary(this.config),
      profileDefaults: settingsSummary(this.profileConfig),
      hasSavedSettings: this.hasSavedSettings,
      pending: sessions.reduce((total, session) => total + session.pending, 0),
      sessions,
    }
  }

  // One session row of the panel: its repositories with claim counts, each changed file's claim and its reviewed and
  // demonstrated state, the catalog item states, and whether the attestation is current, stale, or missing. `pending`
  // counts the repositories that still owe something. A repository is judged against its catalog as read from disk now,
  // so the row is the state the last evaluation stored, not a fresh turn read.
  sessionSnapshot(id) {
    const repositories = this.repositories.repositories(id).map(repo => {
      const evaluated = evaluateRepository(repo, readCatalog(repo.root))
      const claimCounts = { mine: 0, notMine: 0, unclaimed: 0 }
      for (const file of evaluated.files) {
        if (file.claim === 'mine') claimCounts.mine += 1
        else if (file.claim === 'not-mine') claimCounts.notMine += 1
        else claimCounts.unclaimed += 1
      }
      return {
        root: evaluated.root,
        label: evaluated.label,
        catalogPath: evaluated.catalogPath,
        claimCounts,
        files: evaluated.files.map(file => ({ path: file.path, absolute: file.absolute, claim: file.claim, reviewed: file.reviewed, demonstrated: file.demonstrated, documentation: file.documentation })),
        items: evaluated.items.map(item => ({ id: item.id, name: item.name, state: item.state, ...(item.reason === undefined ? {} : { reason: item.reason }), ...(item.archived ? { archived: true } : {}) })),
        attestation: evaluated.attestation ? 'current' : (evaluated.stale ? 'stale' : 'missing'),
        complete: evaluated.complete,
        pending: !evaluated.complete,
      }
    })
    return { id, pending: repositories.filter(repo => repo.pending).length, repositories }
  }

  // The repositories this session changed. Every turn so far is read from the host's turn record: each record that was
  // read is merged once, then every known file's content key is refreshed. No check runs here. Git runs only to read a
  // changed nested repository's HEAD.
  // The tracker is the one this report reads and changes: attest passes a staged copy, the other callers pass the session's tracker.
  async repositoryReport(agent, tracker = this.repositories) {
    const id = sessionKey(agent)
    const fallback = sessionCwd(agent)
    if (!fallback) throw new Error('Completion Gate requires session.header.cwd')
    const service = this.changeService()
    const current = this.currentTurn(agent)
    const notices = new Set()
    // The turns whose files could not be attributed. The stop path names each one, so the failure is never silent.
    const attribution = []
    // With no recorder no turn can be read. The reason is named even when the session has no turns yet.
    if (!service) notices.add(readTurnChanges({ service, tracker: this.changes, sessionId: id, turn: current }).reason)
    // Outside a git repository the recorder has no baseline, so it lists file-tool edits only and never a shell edit.
    // The spec forbids a message for each quiet turn, so this limit is named once, here.
    try {
      if (!(await gitRootOf(fallback))) notices.add('The session\'s working directory is outside any git repository, so the host change record lists file-tool edits only, and a shell command that changes a file is not listed.')
    } catch (error) {
      notices.add(`Checking whether the session's working directory is inside a git repository failed: ${cleanText(error?.message || error, 300)}.`)
    }
    const nested = { heads: this.nestedHeads, unreadable: [], unresolved: [] }
    // The latest turn is the only turn that can be open, so only it can read "not written yet". A read here runs
    // before its stop or before the host appends its `turn/end`, so the gate cannot tell that turn from an earlier one
    // that ended before it was loaded, and naming the others would invent a notice for every such turn.
    const openTurn = this.changes.hasEnded(id, current) ? 0 : current
    for (let turn = 1; turn <= current; turn += 1) {
      const record = readTurnChanges({
        service, tracker: this.changes, sessionId: id, turn,
        recorded: !isSubagent(agent), inTurn: turn === openTurn,
      })
      // An undetermined turn is named, so a blind earlier turn never reads as unchanged.
      if (!record.determined && record.reason) notices.add(record.reason)
      // A truncated record still lists the files it carries, so those are merged, and its notice names the gap.
      if (record.seq !== null && (record.determined || record.truncated)) {
        try {
          await tracker.merge(id, {
            turn, seq: record.seq, base: record.base, files: record.files, fallback,
            // The turn's own file-tool paths, resolved against the same base the recorder reports its paths from, so
            // merge files only the paths both name: a shell command's edit or another writer's change is not this
            // session's obligation (see lib/changes.js and lib/tracker.js fileTurn).
            fileToolPaths: await this.changes.fileToolPaths(id, turn, record.base || fallback),
          })
        } catch (error) {
          // The turn stays unfiled, and the next status reads it again.
          const message = cleanText(error?.message || error, 300)
          attribution.push({ turn, message })
          notices.add(`Attributing the changed files of turn ${turn} to their repositories failed: ${message}. The next status reads it again.`)
        }
      }
    }
    // Credited descendant operations: a dispatched writer's named write/edit path files
    // under this session once the writer's own turn has ended, whether or not the
    // parent record names it. An incomplete chain or an unreadable retained record
    // leaves coverage unknown, which is named here rather than read as clean. The
    // coverage notices are also returned separately, so the stop advisory can
    // carry them (see stopping).
    const coverageNotices = []
    try {
      this.changes.loadRetained()
      const credited = await this.changes.creditedPaths(id, fallback)
      for (const problem of credited.retention) { const notice = `Warning: ${problem}`; notices.add(notice); coverageNotices.push(notice) }
      // The notice states only what the walk established: a link did not resolve.
      // The cause may be an ancestor record not observed yet or one with no link of
      // its own, so it names no missing record and promises no remedy.
      for (const unknown of credited.unknown) {
        const notice = `Warning: Coverage unknown: dispatched writer ${unknown.writerId} cannot be credited because its parent chain does not resolve at ${unknown.ancestorId}. The filed set is therefore incomplete.`
        notices.add(notice); coverageNotices.push(notice)
      }
      if (credited.ops.length) await tracker.fileCreditedOps(id, credited.ops, fallback)
    } catch (error) {
      const message = cleanText(error?.message || error, 300)
      attribution.push({ turn: 'credited writes', message })
      const notice = `Warning: Crediting dispatched writes failed: ${message}. Coverage stays unknown until the next status reads it again.`
      notices.add(notice); coverageNotices.push(notice)
    }
    // A nested repository created after a file was filed owns that file, so each file moves to the root that owns it now.
    await tracker.reroot(id, fallback)
    await tracker.refresh(id, nested)
    // A repository whose recorded files changed after its attestation reopens here, before its obligations are read. The
    // notice names the exception only when the session kept an unrelated mark, so a repository with no mark keeps the
    // wording it always had.
    for (const root of tracker.reopenChanged(id)) {
      notices.add(tracker.hasUnrelatedMark(id, root)
        ? `Repository ${root} changed after its attestation, so its claims, reviews, demonstrations and item states were cleared except the items marked unrelated, and the attestation was dropped.`
        : `Repository ${root} changed after its attestation, so its claims, reviews, demonstrations and item states were cleared and the attestation was dropped.`)
    }
    for (const file of nested.unreadable) notices.add(`Nested repository ${file}: could not read its HEAD.`)
    // Each repository is judged against its catalog as read from disk now, so status shows what the catalog holds at that moment.
    const repositories = tracker.repositories(id).map(repo => evaluateRepository(repo, readCatalog(repo.root)))
    return { turn: current, notices: [...notices], coverageNotices, repositories, nestedUnreadable: nested.unreadable, attribution }
  }

  // The repository a register or attest call names is the root of the path it gives. A root this session has not seen is
  // still resolved here: the gate answers with what the repository owes instead of refusing the call. A root is credited
  // exactly as it was filed: a session whose working directory sits inside a repository files a file outside every
  // repository under that working directory, which is no git root, so resolving it through git would name a root that
  // holds none of the session's files and leave the file unclaimable. A path that resolves into a repository keeps git's
  // answer, because a symlink into another repository must write there, not into the link's own directory, and that
  // repository counts as seen when the path through the link is the root the session filed its files under.
  async seenRoot(agent, requested, tracker = this.repositories) {
    const fallback = sessionCwd(agent)
    // A path the OS cannot resolve (a NUL byte, a name over the limit) falls back to the session cwd. A directory the
    // process cannot read has no discoverable git root, so its own path stands in. Neither case throws, because the
    // caller answers with what the repository owes.
    let requestedPath
    try { requestedPath = path.resolve(fallback, String(requested ?? '').trim()) } catch { requestedPath = fallback }
    let workspaceRoot = path.resolve(String(fallback))
    try { workspaceRoot = await owningRoot(fallback, fallback) } catch { workspaceRoot = path.resolve(String(fallback)) }
    const id = sessionKey(agent)
    let gitRoot = null
    try { gitRoot = await gitRootOf(requestedPath) } catch { gitRoot = null }
    if (gitRoot && gitRoot !== workspaceRoot) return { root: gitRoot }
    return { root: tracker.has(id, requestedPath) ? requestedPath : (gitRoot ?? requestedPath) }
  }

  // The register action. It writes verification items into one repository's catalog. The gate never refuses a model's own
  // register: any existing directory the session names is written, whether or not this turn's record has reached it yet,
  // and a root that is missing or is not a directory comes back as a problem in the result. Like attest, it runs on a
  // staged copy of the tracker, one call at a time per session. The repository report runs first, so every turn so far is
  // filed before the root is resolved. No check starts.
  async register(agent, args = {}) {
    const fallback = sessionCwd(agent)
    if (!fallback) throw new Error('Completion Gate requires session.header.cwd')
    const warnings = []
    let requested = args.repository_root
    if (typeof requested !== 'string' || !requested.trim()) {
      requested = fallback
      warnings.push(`register had no repository_root, so the session workspace root ${fallback} was used.`)
    } else if (String(requested).includes('\u0000')) {
      warnings.push(`repository_root is not a usable path, so the session workspace root ${fallback} was used.`)
      requested = fallback
    }
    const id = sessionKey(agent)
    return this.queued(id, async () => {
      const staged = this.repositories.stage(id)
      await this.repositoryReport(agent, staged)
      const { root } = await this.seenRoot(agent, requested, staged)
      const outcome = await this.registerQueued(root, () => registerItems(root, args.items))
      if (outcome.written) staged.addRepository(id, root)
      this.repositories.adopt(id, staged)
      return { ...outcome, warnings }
    })
  }

  // Whether disposal may drop the retained credited markers of a top parent:
  // only when a durable attestation covers the exact credited writer turns and
  // paths. The pending credited operations are collected first, then the
  // repository state is refreshed (which files them and recomputes their
  // content keys), then each operation is compared against the attestation of
  // the repository holding it: the operation must be filed there and the
  // attestation digest must equal the repository's current digest, content and
  // provenance included. A child write that ended after the last attestation
  // files a new path (or reopens the digest), so it fails the comparison and
  // its marker is retained. Unknown coverage or a retention loss retains too.
  // A still-open child turn never reaches the comparison (creditedPaths only
  // returns ended turns), so it retains on its own.
  async disposalAttested(agent, id) {
    const fallback = sessionCwd(agent)
    this.changes.loadRetained()
    const pending = await this.changes.creditedPaths(id, fallback)
    await this.repositoryReport(agent)
    if (pending.unknown.length || pending.retention.length || this.changes.hasUnendedCredited(id)) return false
    const repositories = this.repositories.repositories(id).map(repo => evaluateRepository(repo, readCatalog(repo.root)))
    if (repositories.length === 0 || !repositories.every(repo => repo.complete)) return false
    return pending.ops.every(op => {
      const repo = repositories.find(repo => repo.files.some(file => file.absolute === op.absolute))
      return Boolean(repo?.attestation) && repo.attestation.digest === snapshotDigest(repo)
    })
  }

  // The session report: every repository this session changed, with its files, catalog items, attestation, and what it
  // still owes. It reads recorded state and the repositories, and it starts no check.
  async statusResult(agent) {
    const section = repositoriesMarkdown(await this.repositoryReport(agent))
    return { markdown: `# Completion Gate\n\n${section}` }
  }

  registerTool() {
    return this.ctx.tools.register({
      name: 'completion_gate',
      description: 'Register the verification you run, attest what each changed repository still owes, or read the session report.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['register', 'attest', 'status'] },
          claims: { type: 'array', items: { oneOf: [
            { type: 'object', additionalProperties: false, properties: { path: { type: 'string', minLength: 1, pattern: '\\S' }, decision: { type: 'string', enum: ['mine', 'not-mine'] } }, required: ['path', 'decision'] },
            { type: 'object', additionalProperties: false, properties: { before_commit: { type: 'string', minLength: 1, pattern: '\\S' }, decision: { type: 'string', enum: ['not-mine'] } }, required: ['before_commit', 'decision'] },
          ] } },
          reviewed_code_files: { type: 'array', items: { type: 'string', minLength: 1, pattern: '\\S' } },
          docs_checked: { type: 'boolean' },
          demonstrated_files: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', minLength: 1, pattern: '\\S' }, note: { type: 'string', minLength: 1, pattern: '\\S' } }, required: ['path', 'note'] } },
          adopted_files: { type: 'array', items: { type: 'string', minLength: 1, pattern: '\\S' } },
          adoptedChildIds: { type: 'array', items: { type: 'string', minLength: 1, pattern: '\\S' }, description: 'Child session ids to adopt in this attest. Naming a child covers every path it wrote in any turn, without listing each path; explicit adopted_files still work. A path another session also wrote still needs that session adoption, and a not-mine rejection never adopts.' },
          verbose: { type: 'boolean', description: 'Show one line per filed path instead of the compact counts. Only the attest action uses it.' },
          summary: { type: 'string' },
          repository_root: { type: 'string', minLength: 1, pattern: '\\S' },
          items: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', minLength: 1, pattern: '\\S' }, state: { type: 'string', enum: [...ITEM_STATES] }, reason: { type: 'string', minLength: 1, pattern: '\\S' }, name: { type: 'string', minLength: 1, pattern: '\\S' }, proves: { type: 'string', minLength: 1, pattern: '\\S' }, command: { type: 'string', minLength: 1, pattern: '\\S' } } } },
        }, required: ['action'],
      },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: value.markdown }] },
      execute: async (args, exec) => {
        // Register writes catalog items for one repository the session has seen. It starts no check, and its result carries
        // the catalog path, the item ids, and whether git will ignore the catalog.
        if (args.action === 'register') {
          const registered = await this.register(exec.agent, args)
          return { pass: null, registered, markdown: registerMarkdown(registered) }
        }
        // Status reads recorded state and the repositories only, and never starts a check (see statusResult).
        if (args.action === 'status') return this.statusResult(exec.agent)
        // Attest records the repository's obligations and starts no check, so its result is that repository's own report.
        if (args.action === 'attest') {
          const attested = await this.attest(exec.agent, args)
          return { pass: attested.pass, fingerprint: attested.fingerprint, blockers: attested.blockers, markdown: attested.markdown }
        }
        throw new Error(`completion_gate takes three actions: register, attest, and status. "${args.action}" is not one of them, so nothing was changed.`)
      },
    })
  }

  registerCommands() {
    const registrations = []
    const register = (definition) => { try { registrations.push(this.ctx.commands.register(definition)) } catch {} }
    // /gate and /gate-status show the same session report as the status action. Neither starts a check.
    const report = async invocation => {
      if (!invocation.agent) return { kind: 'error', text: 'No active agent.' }
      return { kind: 'success', text: (await this.statusResult(invocation.agent)).markdown }
    }
    register({ name: 'gate', description: 'Show the Completion Gate report for this session.', handler: report })
    register({ name: 'gate-status', description: 'Show the Completion Gate report for this session.', handler: report })
    register({ name: 'gate-reset', description: 'Clear this session Completion Gate claims and attestations. No repository is touched.', handler: invocation => {
      if (!invocation.agent) return { kind: 'error', text: 'No active agent.' }
      this.reset(invocation.agent)
      return { kind: 'success', text: '# Completion Gate\n\nThis session claims and attestations were cleared. No repository, catalog, or file was touched.' }
    } })
    return registrations
  }

  async handleApi(req, res) {
    if (!sameOrigin(req)) return json(res, 403, { ok: false, error: 'forbidden' })
    const url = new URL(req.url || '/', 'http://localhost')
    try {
      if (req.method === 'GET' && url.pathname === `${API_PREFIX}/state`) return json(res, 200, { ok: true, ...this.snapshot() })
      if (req.method === 'POST' && url.pathname === `${API_PREFIX}/settings`) {
        const body = await readJsonBody(req)
        const settings = this.updateSettings(body.settings || body)
        return json(res, 200, { ok: true, settings, ...this.snapshot() })
      }
      if (req.method === 'POST' && url.pathname === `${API_PREFIX}/settings/reset`) {
        const settings = this.resetSettings()
        return json(res, 200, { ok: true, settings, ...this.snapshot() })
      }
      return json(res, 404, { ok: false, error: 'not-found' })
    } catch (error) {
      return json(res, 400, { ok: false, error: cleanText(error?.message || error, 1000) })
    }
  }

  start() {
    try { this.disposers.push(this.ctx.provide('completionGate', { snapshot: () => this.snapshot() })) } catch {}
    this.disposers.push(this.registerTool())
    this.disposers.push(...this.registerCommands())
    this.disposers.push(this.ctx.systemPrompt.section({
      name: 'tool:completion-gate', order: 188,
      text: 'For code-changing tasks, Completion Gate tracks every repository you change. Register the verification you commit to in each changed repository\'s .dsh/verification.json catalog, run it yourself, claim or reject every changed file, review every changed code file you claim (a separate reviewer subagent is the recommended pattern), and check the changed documentation you have not rejected for staleness, bloat, and conflicting information. A file another session wrote is claimed as yours by either listing it in adopted_files on the attest call, which records that adoption, or naming its writer in adoptedChildIds on the attest call; naming a dispatched child by its session id in adoptedChildIds adopts every path that child wrote in any turn without listing each path, while a path another session also wrote still needs the adoption of that session and a not-mine rejection never adopts. A review is only a reading, so then demonstrate each claimed file in real use and name it in demonstrated_files with the command that ran and its output; a claimed file that stays undemonstrated keeps the gate speaking. Then attest last with completion_gate action=attest, action=register at any point to add an item, and action=status to see what is still owed; an item the session does not state is history, so adopt only the items that fit this work. The gate runs nothing and believes you. Do not voluntarily stop immediately after stating pending work such as “now I need”, “next I will”, or “let me inspect”; execute those actions first. Never end on reasoning-only output after tool use.',
    }))
    // One session/event listener feeds the changed-file source (the host recorder's `workspace/changes` sequence per
    // turn), the turn events the premature-stop guard reads, and the real user prompt that bounds the advisory. A
    // disposed session's records are forgotten.
    this.disposers.push(this.ctx.on('session/event', (session, event) => {
      this.changes.observe(session, event)
      this.turns.observe(session, event)
      this.observePrompt(session, event)
    }))
    // Disposal forgets everything this session held, including its stop bookkeeping and the hits it was holding, so a
    // later session that reuses the id cannot inherit a credential the old one saw. The host dispatches disposal
    // fire-and-forget (see invokeContainedSessionObservers), so the attested comparison refreshes asynchronously and
    // forgets after it; a retained marker is the safe direction if that continuation never runs.
    this.disposers.push(this.ctx.on('session/disposed', async session => {
      const id = String(session?.id ?? '')
      if (!id) return
      const cwd = String(session?.header?.cwd ?? '')
      // Retained credited markers are dropped only when a durable attestation
      // covers the exact credited writer turns and paths (see disposalAttested);
      // an uncovered or unknown disposal keeps them recoverable.
      let attested = false
      if (cwd) {
        try { attested = await this.disposalAttested({ id, session: { header: session.header ?? { cwd } } }, id) }
        catch { attested = false }
      }
      this.changes.forget(id, { attested })
      this.turns.forget(id); this.repositories.forget(id); this.attesting.delete(id); this.states.delete(id)
    }))
    this.disposers.push(this.ctx.on('agent/turn-stopping', payload => this.stopping(payload)))
    this.disposers.push(this.ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: (req, res) => this.handleApi(req, res) }))
  }

  dispose() { for (const disposer of this.disposers.splice(0).reverse()) try { disposer?.() } catch {} }
}

export function apply(ctx, config = {}) {
  const service = new CompletionGateService(ctx, config)
  service.start()
  ctx.effect?.(() => () => service.dispose(), 'completion-gate')
}
