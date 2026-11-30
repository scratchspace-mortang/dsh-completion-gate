import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { gitRootOf, realPathOf } from './repositories.js'

const execFileP = promisify(execFile)

// The verification catalog of one repository: the items a session commits to run, each with a comment on what passing it
// proves. The file is knowledge for the next session to read. Nothing in this module runs an item's command.
export const CATALOG_VERSION = 1
const DIRECTORY = '.dsh'
const BOUNDS = { name: 120, proves: 1000, command: 4000 }
const SLUG_MAX = 60
const GIT_TIMEOUT_MS = 5000
const STALE_AFTER_MS = 2 * 24 * 60 * 60 * 1000

// A catalog problem. The message names what was wrong, so the caller can show it as it is.
export class CatalogError extends Error {}

export function catalogPathOf(root) { return path.join(root, DIRECTORY, 'verification.json') }

export function archivePathOf(root) { return path.join(root, DIRECTORY, 'verification-archive.json') }

// The two exact files hidden from git change detection, and the older whole-directory line they replace.
const EXCLUDED_PATHS = [catalogPathOf, archivePathOf]
const LEGACY_EXCLUDE_LINE = '.dsh/'

// A literal path can carry gitignore pattern syntax. Escape the characters git reads as a pattern so the line matches the
// directory by name, including a leading '#' or '!' which git would otherwise read as a comment or a negation.
function escapeGitPattern(raw) {
  return raw.replace(/[\\*?\[\]]/g, '\\$&').replace(/^[#!]/, '\\$&')
}

// Reads the catalog of one repository and never throws. A missing file is "absent". A file that cannot be read or parsed is
// "unreadable" and carries its problem. Callers show the problem and never treat an unreadable catalog as an empty one.
export function readCatalog(root) {
  const file = catalogPathOf(root)
  let text
  try { text = fs.readFileSync(file, 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return { path: file, state: 'absent', items: [], problem: null }
    return { path: file, state: 'unreadable', items: [], problem: `the file cannot be read: ${error?.message || error}` }
  }
  try { return { path: file, state: 'readable', items: parseCatalog(text).items, problem: null } }
  catch (error) { return { path: file, state: 'unreadable', items: [], problem: error.message } }
}

// Reads the archive of one repository and never throws, mirroring readCatalog: a missing file is "absent" and a file that
// cannot be read or parsed is "unreadable" with its problem. The archive uses the same `{version, items}` shape.
export function readArchive(root) {
  const file = archivePathOf(root)
  let text
  try { text = fs.readFileSync(file, 'utf8') }
  catch (error) {
    if (error?.code === 'ENOENT') return { path: file, state: 'absent', items: [], problem: null }
    return { path: file, state: 'unreadable', items: [], problem: `the file cannot be read: ${error?.message || error}` }
  }
  try { return { path: file, state: 'readable', items: parseCatalog(text).items, problem: null } }
  catch (error) { return { path: file, state: 'unreadable', items: [], problem: error.message } }
}

// True when the item has a parseable updatedAt more than 2 days before `now` (a Date, a millisecond number, or a date
// string; the current time when omitted). Exactly 2 days is not stale, and an unparseable updatedAt is never stale.
export function isStale(item, now) {
  const updated = Date.parse(item?.updatedAt)
  if (Number.isNaN(updated)) return false
  const moment = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : now === undefined ? Date.now() : Date.parse(now)
  if (Number.isNaN(moment)) return false
  return moment - updated > STALE_AFTER_MS
}

function parseCatalog(text) {
  let data
  try { data = JSON.parse(text) }
  catch (error) { throw new CatalogError(`the file is not valid JSON: ${error.message}`) }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CatalogError('the top level is not an object')
  if (data.version !== CATALOG_VERSION) throw new CatalogError(`the version is ${JSON.stringify(data.version)}, and this plugin reads version ${CATALOG_VERSION}`)
  if (!Array.isArray(data.items)) throw new CatalogError('items is not an array')
  data.items.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new CatalogError(`items[${index}] is not an object`)
    for (const key of ['id', 'name', 'proves', 'addedAt', 'updatedAt']) {
      if (typeof item[key] !== 'string' || !item[key].trim()) throw new CatalogError(`items[${index}].${key} is missing or empty`)
    }
    if (item.command !== undefined && typeof item.command !== 'string') throw new CatalogError(`items[${index}].command is not a string`)
  })
  return data
}

// Trims one text field and drops it when it is required and empty, or longer than its bound. The text is otherwise kept
// as entered, line breaks included; the status report flattens them where it lists an item. Text past its bound is dropped with a problem.
function textField(value, label, bound, required) {
  if (value === undefined || value === null) {
    if (required) throw new CatalogError(`${label} is required.`)
    return undefined
  }
  if (typeof value !== 'string') throw new CatalogError(`${label} must be a string.`)
  const text = value.trim()
  if (!text) {
    if (required) throw new CatalogError(`${label} is required, and it is empty.`)
    return undefined
  }
  if (text.length > bound) throw new CatalogError(`${label} is ${text.length} characters, over the limit of ${bound} characters.`)
  return text
}

// The items of one register call, each checked on its own: an item that fails its bound or misses a field is named in
// `problems` and skipped, and every other item is still written. The gate never refuses the model's own register.
function normalizeItems(items) {
  const problems = []
  if (!Array.isArray(items) || items.length === 0) return { items: [], problems: ['items must be a non-empty array of objects with name, proves, and an optional command.'] }
  const normalized = []
  items.forEach((input, index) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) { problems.push(`items[${index}] must be an object.`); return }
    try {
      normalized.push({
        name: textField(input.name, `items[${index}].name`, BOUNDS.name, true),
        proves: textField(input.proves, `items[${index}].proves`, BOUNDS.proves, true),
        command: textField(input.command, `items[${index}].command`, BOUNDS.command, false),
      })
    } catch (error) { problems.push(error.message) }
  })
  return { items: normalized, problems }
}

// The id of a new item: the lowercase name with each run of non-alphanumeric characters as one dash, at most SLUG_MAX
// characters. A name with no ASCII letter or digit gets the id "item".
export function slugOf(name) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug.slice(0, SLUG_MAX).replace(/-+$/, '') || 'item'
}

// The base id with a numeric suffix when the base is taken, so two names that share a slug still get distinct ids.
function uniqueId(base, taken) {
  if (!taken.has(base)) return base
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`
    const candidate = `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, '')}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}

function serializeCatalog(items) {
  return `${JSON.stringify({ version: CATALOG_VERSION, items }, null, 2)}\n`
}

function writeCatalogFile(file, items) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeAtomically(file, serializeCatalog(items))
}

// Two parsed items are the same item when every field matches, whatever the key order the JSON carried.
function sameItem(left, right) {
  return stableStringify(left) === stableStringify(right)
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

// Writes items into the catalog of one repository root and returns what was written. The gate never refuses this write:
// an item that fails its bound is named in `problems` and skipped, and every other item is written. A catalog that
// cannot be parsed is preserved under a timestamped name and replaced, so a corrupt file costs no bytes and no
// registration. A stale item (updated more than two days ago) moves to the archive, so the active catalog stays small;
// the archive is written first, and an archive that cannot be read or written leaves the stale items in the active
// catalog instead of losing them. An unreadable archive is reported and left untouched. The two exact catalog
// exclusions are written before the catalog is, so a catalog that exists is never missing its exclusions.
export async function registerItems(root, items) {
  const { items: incoming, problems } = normalizeItems(items)
  const file = catalogPathOf(root)
  const archiveFile = archivePathOf(root)
  const skipped = reason => ({ path: file, items: [], written: false, exclusion: { applied: false, reason }, archive: { path: archiveFile, moved: [], problem: null }, problems })
  // The root is checked before the item list is judged, so a call that names a missing or non-directory root always
  // reports that root, whether or not any item was valid.
  let stats = null
  try { stats = fs.statSync(root) }
  catch { problems.push(`${root} does not exist, so no catalog was written.`) }
  if (stats && !stats.isDirectory()) problems.push(`${root} is not a directory, so no catalog was written.`)
  if (!incoming.length) return skipped(problems.length ? 'no item was valid' : 'no item was given')
  if (!stats) return skipped('the root does not exist')
  if (!stats.isDirectory()) return skipped('the root is not a directory')

  let current = readCatalog(root)
  if (current.state === 'unreadable') {
    const backup = `${file}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      fs.renameSync(file, backup)
      problems.push(`${file} could not be read (${current.problem}), so it was moved to ${backup} and a new catalog was written.`)
      current = { path: file, state: 'absent', items: [], problem: null }
    } catch (error) {
      problems.push(`${file} could not be read (${current.problem}) and could not be moved aside (${error?.message || error}), so it was left untouched and nothing was written.`)
      return skipped('the catalog cannot be read')
    }
  }

  const archive = readArchive(root)
  let active = current.items.map(item => ({ ...item }))
  let archived = archive.state === 'unreadable' ? [] : archive.items.map(item => ({ ...item }))
  let archiveWritable = archive.state !== 'unreadable'
  if (!archiveWritable) problems.push(`${archiveFile} cannot be read (${archive.problem}), so no item was archived this time and the archive was left untouched.`)
  const now = Date.now()

  const writeArchive = next => {
    if (!archiveWritable) return false
    try { writeCatalogFile(archiveFile, next); archived = next; return true }
    catch (error) { archiveWritable = false; problems.push(`${archiveFile} could not be written (${error?.message || error}), so it was left as it was.`); return false }
  }
  const writeActive = next => {
    try { writeCatalogFile(file, next); active = next; return true }
    catch (error) { problems.push(`${file} could not be written (${error?.message || error}).`); return false }
  }

  // Reconcile a duplicate that a crash window left in both files, archive first. A duplicate that cannot be judged is
  // reported and left in both files; nothing is lost and the next pass tries again.
  const dropArchive = new Set()
  const dropActive = new Set()
  // A duplicate whose copies cannot be judged safely stays in both files and is never archived by this pass, so the
  // archived copy is not overwritten by the active one.
  const conflicted = new Set()
  for (const activeItem of active) {
    if (!archiveWritable) break
    const archivedItem = archived.find(item => item.id === activeItem.id)
    if (!archivedItem) continue
    const activeTime = Date.parse(activeItem.updatedAt)
    const archivedTime = Date.parse(archivedItem.updatedAt)
    if (Number.isNaN(activeTime) || Number.isNaN(archivedTime)) {
      conflicted.add(activeItem.id)
      problems.push(`${archiveFile} and ${file} both hold item "${activeItem.id}" with an unparseable updatedAt, so that duplicate was left in both files.`)
      continue
    }
    if (activeTime > archivedTime) dropArchive.add(activeItem.id)
    else if (archivedTime > activeTime) dropActive.add(activeItem.id)
    else if (sameItem(activeItem, archivedItem)) dropActive.add(activeItem.id)
    else {
      conflicted.add(activeItem.id)
      problems.push(`${archiveFile} and ${file} both hold item "${activeItem.id}" with the same updatedAt but different contents, so that duplicate was left in both files.`)
    }
  }
  if (dropArchive.size) writeArchive(archived.filter(item => !dropArchive.has(item.id)))
  if (dropActive.size) writeActive(active.filter(item => !dropActive.has(item.id)))

  // Move the stale items, archive first, then out of the active catalog. A failed archive write keeps them in the active
  // catalog; the archive write succeeding while the active write fails leaves a duplicate the next pass reconciles.
  const stale = active.filter(item => isStale(item, now) && !conflicted.has(item.id))
  const moved = []
  if (stale.length) {
    const nextArchive = archived.map(item => ({ ...item }))
    for (const item of stale) {
      const index = nextArchive.findIndex(entry => entry.id === item.id)
      if (index === -1) nextArchive.push({ ...item })
      else nextArchive[index] = { ...item }
    }
    if (writeArchive(nextArchive)) {
      const staleIds = new Set(stale.map(item => item.id))
      if (writeActive(active.filter(item => !staleIds.has(item.id)))) moved.push(...stale.map(item => item.id))
    }
  }

  const stamp = new Date(now).toISOString()
  const next = active.map(item => ({ ...item }))
  // Ids are reserved across both files, so a new name never takes an id the archive already holds.
  const taken = new Set([...next.map(item => item.id), ...archived.map(item => item.id)])
  const written = []
  for (const input of incoming) {
    const existing = next.find(item => item.name === input.name)
    if (existing) {
      existing.proves = input.proves
      if (input.command === undefined) delete existing.command
      else existing.command = input.command
      existing.updatedAt = stamp
      written.push({ id: existing.id, name: existing.name, created: false })
      continue
    }
    const id = uniqueId(slugOf(input.name), taken)
    taken.add(id)
    next.push({ id, name: input.name, proves: input.proves, ...(input.command === undefined ? {} : { command: input.command }), addedAt: stamp, updatedAt: stamp })
    written.push({ id, name: input.name, created: true })
  }
  let exclusion
  try { exclusion = await excludeCatalog(root) }
  catch (error) { exclusion = { applied: false, reason: `the exclude file could not be written: ${error?.message || error}` } }
  if (!writeActive(next)) return { path: file, items: [], written: false, exclusion, archive: { path: archiveFile, moved, problem: null }, problems }
  return { path: file, items: written, written: true, exclusion, archive: { path: archiveFile, moved, problem: null }, problems }
}

// Adds the two exact catalog paths to the local exclude file of the git repository that holds this root, once. That file is
// git's per-clone ignore list, so the tracked .gitignore is never edited. A root outside every repository gets no line and
// no error. A root inside a work tree is not always the work tree's top: a session working in a subdirectory files its
// outside-repository changes under that directory, and a folder holding an empty `.git` entry inside another repository is
// a root to the scanner. Git resolves the repository that owns the path either way, so the lines go into that repository's
// exclude file relative to the work tree's top level, where git reads them. An older whole-directory `.dsh/` line is
// removed, so only the two catalog files stay hidden.
export async function excludeCatalog(root) {
  if ((await gitRootOf(root)) === null) return { applied: false, reason: 'the root is not a git repository' }
  let excludeFile
  let topLevel
  try {
    const { stdout } = await execFileP('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude', '--show-toplevel'], { timeout: GIT_TIMEOUT_MS, maxBuffer: 4096, windowsHide: true })
    const resolved = stdout.split('\n')
    excludeFile = resolved[0]
    topLevel = resolved[1]
  } catch (error) {
    return { applied: false, reason: `git could not resolve the exclude file: ${String(error?.stderr || error?.message || error).trim()}` }
  }
  if (!excludeFile) return { applied: false, reason: 'git resolved no exclude file for this root' }
  if (!topLevel) return { applied: false, reason: 'git resolved no top level for this root' }
  // git reports its top level as a physical path, so the root must be canonicalized the same way. A lexical symlink in
  // the root otherwise makes the relative path climb out of the work tree and write an inert '..' pattern.
  const absoluteRoot = await realPathOf(path.resolve(root))
  const wanted = []
  // An earlier build wrote the raw spelling unescaped. Both spellings are legacy on a rewrite, or a stale raw line would
  // keep hiding unrelated paths that the raw pattern matches as a character class or a wildcard.
  const legacy = [LEGACY_EXCLUDE_LINE]
  for (const of of EXCLUDED_PATHS) {
    const raw = path.relative(topLevel, of(absoluteRoot)).split(path.sep).join('/')
    if (raw === '..' || raw.startsWith('../') || path.isAbsolute(raw) || /[\r\n]/.test(raw)) {
      return { applied: false, reason: `the catalog path ${JSON.stringify(raw)} for this root cannot be written as a git exclude pattern` }
    }
    wanted.push(escapeGitPattern(raw))
    legacy.push(raw)
  }
  let text = ''
  try { text = fs.readFileSync(excludeFile, 'utf8') }
  catch (error) { if (error?.code !== 'ENOENT') return { applied: false, reason: `the exclude file cannot be read: ${error.message}` } }
  const kept = text.split(/\r?\n/).filter(line => line && !legacy.includes(line) && !wanted.includes(line))
  const next = [...kept, ...wanted].join('\n') + '\n'
  if (next === text) return { applied: true, added: false, file: excludeFile }
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true })
  writeAtomically(excludeFile, next)
  return { applied: true, added: true, file: excludeFile }
}

// Writes a temporary file beside the catalog, then renames it over the catalog, so a failed write never leaves a part-written
// catalog behind. The rename replaces the target inode, so the target's permission bits are carried onto the temp file first:
// without this a rewrite silently replaces a user's deliberate mode with the mode from the process umask. An absent target is
// left alone so a new file gets the normal mode.
function writeAtomically(file, text) {
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    let mode
    try { mode = fs.statSync(file).mode & 0o7777 }
    catch (error) { if (error?.code !== 'ENOENT') throw error }
    fs.writeFileSync(temp, text, { flag: 'wx' })
    if (mode !== undefined) fs.chmodSync(temp, mode)
    fs.renameSync(temp, file)
  } catch (error) {
    try { fs.unlinkSync(temp) } catch {}
    throw error
  }
}
