import path from 'node:path'

// The one compact-mode line that names the only route to the full per-path list. The status action and both report
// commands take no verbose argument, so the attest action is the route worth naming (design-gate.md narrowing).
const VERBOSE_HINT = 'For the full per-path list, call the completion_gate tool with action attest and verbose true.'

// The Repositories section of the status action. It renders the repository report it is given and reads no file
// and runs no command, so status stays a read of state the gate already holds.
export function repositoriesMarkdown({ turn, notices = [], warnings = [], repositories = [], verbose = false, groups = [], batches = [] } = {}) {
  const lines = ['## Repositories', '']
  if (turn !== undefined && turn !== null) lines.push(`Turn: ${turn}`)
  for (const notice of notices) lines.push(`Notice: ${notice}`)
  // A warning is a statement about this call, not about the recorded state, and it is written once for the whole report.
  // The ignored-field warning of an attest reaches here through the handler; no other caller passes warnings.
  for (const warning of warnings) lines.push(`Warning: ${oneLine(warning)}`)
  // The filed set is always qualified, because a record loss the gate cannot detect may be present even when every
  // observable record reads clean. This is a plain notice, not a warning: the ordinary no-work case carries it too.
  lines.push('Notice: A record loss the gate cannot detect may be present, so nothing here proves coverage is complete.')
  if (!verbose) lines.push(VERBOSE_HINT)
  if (!repositories.length) {
    lines.push('No changed file is attributed to a repository in this session yet.')
    return lines.join('\n')
  }
  // A group or a batch is counted by the number of filed paths it covers, read from the paths the caller resolved.
  // A path covered by a group is listed only in verbose mode; an individually filed path keeps its line in both, so
  // the compact report still names work no group claimed and the four compact call sites keep their existing detail.
  const grouped = verbose ? new Set() : new Set(groups.flatMap(group => group.paths ?? []))
  for (const repo of repositories) {
    lines.push('', `### ${repo.label}`, `Root: ${repo.root}`, `Catalog: ${repo.catalogPath}`)
    // The summary comes before the catalog section, so a reader learns that the unstated items are history without
    // passing the section first. The section names where to read to adopt, instead of listing the items.
    if (repo.unstatedCount > 0) lines.push(unstatedLine(repo.unstatedCount))
    lines.push(...catalogLines(repo.catalog, repo.catalogPath))
    if (!verbose) {
      for (const batch of batches) lines.push(`${(batch.paths ?? []).length} paths rejected by before_commit ${oneLine(batch.name)}`)
      for (const group of groups) lines.push(`${(group.paths ?? []).length} paths matched by ${oneLine(group.value)}`)
    }
    for (const file of repo.files) {
      if (grouped.has(file.absolute)) continue
      lines.push(`- ${file.absolute} (${file.claim}, ${stateText(file)})`)
    }
    if (!repo.files.length) lines.push('- no changed file yet in this repository')
    for (const item of repo.items) lines.push(`- ${item.id}: ${oneLine(item.name)} | ${itemStateText(item)}`)
    lines.push(`Attestation: ${repo.stale ? 'stale' : repo.attestation ? 'current' : 'missing'}`, `Status: ${repo.complete ? 'complete' : 'unfinished'}`, 'Problems:')
    if (repo.problems.length) for (const problem of repo.problems) lines.push(`- ${oneLine(problem)}`)
    else lines.push('- none')
  }
  return lines.join('\n')
}

// One changed file's two evidence states. A review is a reading; a demonstration is a run in which the change did what it
// claims, so "reviewed and demonstrated" is the strongest state a file reaches. A demonstrated file prints what the run
// showed, and a rejected file prints only its claim, because no obligation is left with it.
function stateText(file) {
  if (file.claim === 'not-mine') return 'rejected, so no review or demonstration is owed'
  if (file.reviewed && file.demonstrated) return `reviewed and demonstrated: ${oneLine(file.demonstrated)}`
  return file.reviewed ? 'reviewed, not demonstrated' : 'unreviewed'
}

// The state of one catalog item the session stated, as the report prints it: passed, assumed with the reason the model
// gave, unrelated to this session, or a stated entry with no state (an assumed item with no reason). A stated archived
// item is reported under its archived state, so the state carries an `(archived)` tag.
function itemStateText(item) {
  let base
  if (item.state === 'passed') base = 'passed'
  else if (item.state === 'assumed') base = `assumed, not run: ${oneLine(item.reason)}`
  else if (item.state === 'unrelated') base = 'unrelated to this session'
  else base = 'not stated'
  return item.archived ? `${base} (archived)` : base
}

// One line of report text. A line break or other control character becomes a space, so the text cannot start a line of
// the report of its own. The catalog keeps its text as entered; only the report and the panel flatten it, and the panel
// imports this one function so the two always render a note the same way.
export function oneLine(text) { return String(text).replace(/[\u0000-\u001f\u007f]/g, ' ') }

// The one line that carries the catalog items this session never stated. They are history: the session owes nothing for
// them unless it adopts one, and the catalog path below says where to read to adopt one.
function unstatedLine(count) { return `Unstated catalog items: ${count} (history; no action required unless adopted).` }

// The archive path, derived from the catalog path: both live in the repository's `.dsh/` directory, so the report
// computes it here instead of needing a new input threaded through the caller.
function archivePathOf(catalogPath) {
  if (!catalogPath) return null
  return path.join(path.dirname(catalogPath), 'verification-archive.json')
}

// The catalog lines of one repository: where to read to adopt, plus the active count. No item is listed here, so no
// unstated item's name, proves, or command text can reach the report; items the session stated keep their own lines
// elsewhere in the report. An unreadable catalog is named with its problem and counts nothing, because a count of
// zero would read as a repository with nothing to verify.
function catalogLines(catalog, catalogPath) {
  const resolvedPath = catalogPath ?? catalog?.path ?? null
  const archivePath = archivePathOf(resolvedPath)
  const pathLines = []
  if (resolvedPath) pathLines.push(`Catalog path: ${oneLine(resolvedPath)}`)
  if (archivePath) pathLines.push(`Archive path: ${oneLine(archivePath)}`)
  if (catalog.state === 'absent') return [...pathLines, 'Active catalog items: 0', 'No catalog exists yet. Register the verification items this repository needs with the register action.']
  if (catalog.state === 'unreadable') return [...pathLines, `Catalog unreadable, so its items are not listed: ${oneLine(catalog.problem)}. Register will not overwrite it.`]
  if (!catalog.items.length) return [...pathLines, 'Active catalog items: 0', 'Catalog readable, with no items yet.']
  return [...pathLines, `Active catalog items: ${catalog.items.length}`]
}

// The result of the register action: where the catalog was written, where the archive lives, which items it now
// holds, what it archived to keep the active catalog small, and whether git will ignore it. A warning or a problem is
// printed as it is: register always applies what it can and never refuses the model's write.
export function registerMarkdown(result) {
  const archive = result.archive ?? {}
  const archivePath = archive.path ?? archivePathOf(result.path)
  const lines = ['# Completion Gate register', '', `Catalog: ${result.path}`]
  if (archivePath) lines.push(`Archive: ${oneLine(archivePath)}`)
  for (const warning of result.warnings ?? []) lines.push(`Warning: ${oneLine(warning)}`)
  for (const problem of result.problems ?? []) lines.push(`Problem: ${oneLine(problem)}`)
  if (result.written === false) lines.push('Nothing was written.')
  for (const item of result.items ?? []) lines.push(`- ${item.id}: ${oneLine(item.name)} (${item.created ? 'registered' : 'updated'})`)
  if (archive.moved?.length) lines.push(`Archived ${archive.moved.length} stale ${archive.moved.length === 1 ? 'item' : 'items'} so the active catalog stays small: ${archive.moved.map(oneLine).join(', ')}. An archived item can still be adopted by id, or registered again under the same name.`)
  if (result.exclusion) lines.push(exclusionLine(result.exclusion))
  return lines.join('\n')
}

function exclusionLine(exclusion) {
  if (exclusion.applied && exclusion.added) return `Exclusion: .dsh/ was added to ${exclusion.file}, so git ignores the catalog.`
  if (exclusion.applied) return `Exclusion: .dsh/ was already listed in ${exclusion.file}, so git ignores the catalog.`
  return `Exclusion: not applied. Reason: ${exclusion.reason}.`
}

// The advisory message of a stop: one text for everything the session still has open. It says nothing is stopped and that
// no project verification check ran, and it never uses blocking wording or claims a check failed. It returns null when there
// is nothing to say. `undetermined` is the reason the change set could not be read, if it could not. `notices` are plain
// facts the gate could not check at this stop. `repositories` are the open repositories, which the caller selects (see
// evaluateRepository), and each one is listed. `credentials` are scanSecurity hits, of which only the rule message is
// written, never the matched text. `diffGaps` lists the changed files whose added lines were not read.
export function advisoryMessage({ undetermined = null, notices = [], repositories = [], credentials = [], diffGaps = [] } = {}) {
  const credentialLines = credentialSection(credentials, diffGaps)
  if (!undetermined && !notices.length && !repositories.length && !credentialLines.length) return null
  const parts = ['Completion Gate advisory. Nothing is stopped, and no project verification check ran.']
  if (undetermined) parts.push(`${oneLine(undetermined)} Check which files you changed yourself, then attest each repository you changed.`)
  if (notices.length) parts.push(notices.map(notice => oneLine(notice)).join('\n'))
  for (const repo of repositories) parts.push(repositorySection(repo))
  if (credentialLines.length) parts.push(credentialLines.join('\n'))
  return parts.join('\n\n')
}

function repositorySection(repo) {
  const lines = [`Repository: ${oneLine(repo.label)}${repo.historical ? ' (historical held facts, not current unfinished work)' : ''}`, `Root: ${oneLine(repo.root)}`]
  // The two path lines, so the reader can find the catalog and the archive without a full listing. The stated items
  // below keep their list; unstated items are only counted, never named.
  const catalogPath = repo.catalogPath ?? repo.catalog?.path ?? null
  const archivePath = archivePathOf(catalogPath)
  if (catalogPath) lines.push(`Catalog path: ${oneLine(catalogPath)}`)
  if (archivePath) lines.push(`Archive path: ${oneLine(archivePath)}`)
  // The active count, independently of the unstated count below: the adoption signal on every advisory. An unreadable
  // catalog prints no count, as the status report does, because a zero would read as a repository with nothing to verify.
  if (repo.catalog.state === 'absent') lines.push('Active catalog items: 0')
  else if (repo.catalog.state !== 'unreadable') lines.push(`Active catalog items: ${repo.catalog.items.length}`)
  if (!repo.introduced && !repo.historical) lines.push(introLine(repo))
  const claimed = repo.files.filter(file => file.claim === 'mine').map(file => file.absolute)
  const rejected = repo.files.filter(file => file.claim === 'not-mine').map(file => file.absolute)
  // A historical held snapshot keeps its facts but carries no current obligation: headings are past-tense and
  // the call to action below is omitted, so an obsolete obligation never reads as present unfinished work.
  const historicalHeadings = repo.historical ? {
    unclaimed: 'Historical changed files not claimed yet at hold time:',
    unreviewed: 'Historical changed code not reviewed yet at hold time:',
    docsUnchecked: 'Historical changed documentation not checked yet at hold time:',
    undemonstrated: 'Historical reviewed but not demonstrated yet at hold time:',
  } : null
  lines.push(...listLines(historicalHeadings?.unclaimed ?? 'Changed files not claimed yet (claim each as yours, or reject it):', repo.unclaimed))
  lines.push(...listLines('Claimed as yours:', claimed))
  lines.push(...listLines('Rejected as not yours:', rejected))
  lines.push(...listLines(historicalHeadings?.unreviewed ?? 'Changed code not reviewed yet:', repo.unreviewed))
  lines.push(...listLines(historicalHeadings?.docsUnchecked ?? 'Changed documentation not checked yet:', repo.docsUnchecked))
  lines.push(...listLines(historicalHeadings?.undemonstrated ?? 'Reviewed as a reading but not demonstrated yet (a review is not a run; show the change working in the place it serves):', repo.undemonstrated))
  if (repo.catalog.state === 'unreadable') lines.push(`Catalog unreadable, so its items cannot be checked: ${oneLine(repo.catalog.problem)}. Register will move it aside as a .broken-<stamp> file and write a new catalog.`)
  // The unreadable archive is an unfinished obligation, not a silent drop: its problem names the archive path and the
  // cause, and the repair guidance says to fix the archive before items can be archived again.
  for (const problem of repo.problems ?? []) {
    if (typeof problem !== 'string' || !problem.startsWith('The archive at ')) continue
    if (repo.historical) continue
    lines.push(`- ${oneLine(problem)} Repair the archive at ${oneLine(archivePath ?? problem)} so it reads again; until then no item is archived and the active catalog keeps them.`)
  }
  // Only the items the session stated are listed, and an item marked unrelated is left out entirely: the mark says the
  // item does not bear on this work, so listing it would ask again for what the session already silenced. The status
  // report still lists the mark. Items the session never stated are not per-item lines here either; one summary line
  // carries their count below.
  const items = repo.items.filter(item => item.state !== 'unrelated')
  if (items.length) lines.push('Verification items:', ...items.map(item => `- ${oneLine(item.name)} (${oneLine(item.id)}): ${advisoryItemText(item)}`))
  if (repo.unstatedCount > 0) lines.push(unstatedLine(repo.unstatedCount))
  lines.push(attestationLine(repo))
  if (!repo.historical) lines.push(nextLine(repo))
  return lines.join('\n')
}

// The introduction, shown until the message that carries it is delivered. It is not repeated after that. An unreadable
// catalog or archive is not offered as a clean read, because a register preserves an unreadable catalog and reports an unreadable archive.
function introLine(repo) {
  const archiveProblem = (repo.problems ?? []).find(problem => typeof problem === 'string' && problem.startsWith('The archive at '))
  const archivePath = archivePathOf(repo.catalogPath ?? repo.catalog?.path ?? null) ?? archiveProblem
  if (repo.catalog.state === 'unreadable' && archiveProblem) return `This repository is new to this session. Its verification catalog at ${oneLine(repo.catalogPath)} cannot be read, and its verification archive at ${oneLine(archivePath)} cannot be read. A register moves the catalog aside as a .broken-<stamp> file and writes a new one; repair the archive so items can be archived again.`
  if (repo.catalog.state === 'unreadable') return `This repository is new to this session. Its verification catalog at ${oneLine(repo.catalogPath)} cannot be read. A register moves it aside as a .broken-<stamp> file and writes a new catalog beside it.`
  if (archiveProblem) return `This repository is new to this session. Its verification archive at ${oneLine(archivePath)} cannot be read. Repair it so it reads again; until then no item is archived and the active catalog keeps them.`
  return `This repository is new to this session. Its verification catalog is at ${oneLine(repo.catalogPath)}. Read it, adopt the items that fit this work by attesting to them, and register the items you will run. Each item says what passing it proves.`
}

// One heading and every one of its paths. Nothing is listed under a heading with no path.
function listLines(heading, paths) {
  if (!paths.length) return []
  return [heading, ...paths.map(item => `- ${oneLine(item)}`)]
}

// An item's state as the advisory states it. An assumed item is a promise with its reason, never a pass or a run. An item
// marked unrelated never reaches this line, because repositorySection leaves it out of the list. A stated archived item
// is reported under its archived state, marked with an `(archived)` tag like the status report.
function advisoryItemText(item) {
  let base
  if (item.state === 'passed') base = 'passed'
  else if (item.state === 'assumed') base = `assumed, not run. This is a promise, not a pass. Reason: ${oneLine(item.reason ?? '')}`
  else base = 'unfinished, no state reported yet'
  return item.archived ? `${base} (archived)` : base
}

function attestationLine(repo) {
  const prefix = repo.historical ? 'Attestation at hold time:' : 'Attestation:'
  if (repo.attestation) return `${prefix} current.`
  if (repo.stale) return `${prefix} stale (files changed after the last attestation, so it was dropped).`
  return `${prefix} missing.`
}

// The one call to action of a repository, once per repository block. Every unreadable file is repaired first:
// a register preserves an unreadable catalog beside a new one and reports an unreadable archive.
function nextLine(repo) {
  const archiveProblem = (repo.problems ?? []).find(problem => typeof problem === 'string' && problem.startsWith('The archive at '))
  const archivePath = archivePathOf(repo.catalogPath ?? repo.catalog?.path ?? null) ?? archiveProblem
  let first
  if (repo.catalog.state === 'unreadable' && archiveProblem) first = `repair the verification catalog at ${oneLine(repo.catalogPath)} so it reads again and repair the verification archive at ${oneLine(archivePath)} so it reads again, then register`
  else if (repo.catalog.state === 'unreadable') first = `repair the verification catalog at ${oneLine(repo.catalogPath)} so it reads again, then register`
  else if (archiveProblem) first = `repair the verification archive at ${oneLine(archivePath)} so it reads again, then register`
  else first = 'register'
  return `Next: ${first} the verification you will run, run it yourself, claim or reject each changed file, review each changed code file you claim, check each changed document you did not reject, demonstrate the change in real use, then honestly attest by calling completion_gate with action=attest, demonstrated_files naming each path with the command it ran and that command's output, and repository_root set to ${oneLine(repo.root)}.`
}

// The credential hits of this turn's added lines, grouped by rule with a count per rule. The matched text is not written.
// An unread file gets its own line whether or not a hit exists, because the scan may then be incomplete.
function credentialSection(credentials, diffGaps) {
  const lines = []
  if (credentials.length) {
    const byRule = new Map()
    for (const hit of credentials) byRule.set(hit.message, (byRule.get(hit.message) ?? 0) + 1)
    lines.push('Possible credentials in this turn\'s added lines, by rule (the matched text is not shown):')
    for (const [message, count] of byRule) lines.push(`- ${oneLine(message)}: ${count} ${count === 1 ? 'line' : 'lines'}`)
  }
  if (diffGaps.length) {
    lines.push(`${diffGaps.length} changed ${diffGaps.length === 1 ? 'file' : 'files'} could not be read for this scan, so the scan may be incomplete.`)
    // A gap names the file by its path, so the file can be had checked; an older gap carries only its one-line text.
    for (const gap of diffGaps) lines.push(`- ${oneLine(gap.path === undefined ? gap.text ?? String(gap) : `${gap.path}: ${gap.reason}`)}`)
  }
  return lines
}
