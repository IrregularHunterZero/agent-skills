/**
 * fs-operator: recycle-bin-only file operations for agents.
 *
 * Exposes eight structured tools (fs_list, fs_stat, fs_hash, fs_mkdir, fs_move,
 * fs_rename, fs_copy, fs_delete) so a model never needs `ls` / `mv` / `cp` /
 * `rm` / `Get-FileHash` from a shell, where a mis-expanded variable, a missing
 * quote, or a computed path cannot be reviewed before it runs. Every call
 * resolves one explicit path, counts what it is about to touch, refuses to
 * overwrite silently, sends deletions to the OS Recycle Bin, and records an
 * audit line.
 *
 * Permissions follow the session sandbox policy resolved per call
 * (`ctx.sandboxPolicy`): read-only refuses writes, workspace-write stays
 * inside its writable roots, danger-full-access lifts the path fence. A small
 * set of refusals survives every policy: the working directory and its
 * ancestors, drive roots and their direct children, operating-system files,
 * the Recycle Bin store, and symlinked paths.
 *
 * A shell guard additionally denies destructive file verbs — including direct
 * .NET deletion APIs the verb pass cannot see — issued through the bash/pwsh
 * tools and points the model at these tools instead.
 *
 * The plugin has no runtime dependency: it imports only node: builtins, so it
 * activates from any profile without resolving a peer package.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fsp, constants as fsConstants, createReadStream } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'fs-operator'
export const inject = ['tools', 'workingDirectory']

/** Root of the audit trail, relative to the session working directory. */
const AUDIT_DIR = ['.dsh', 'fs-operator']
const AUDIT_FILE = 'history.jsonl'
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024

const DEFAULTS = {
  /** Fallback fence when the host exposes no sandbox-policy service; a resolved policy wins when present. */
  confineToWorkingDirectory: true,
  /** Deny destructive file verbs in shell tools and point at the fs_* tools. */
  blockShellFileOps: true,
  /** Tool names treated as shell tools by the guard. */
  shellTools: ['bash', 'pwsh'],
  /** Largest item count a single call may touch. */
  maxEntries: 20000,
  /** Largest total size a single delete may send to the Recycle Bin (the OS bin may still refuse larger items). */
  maxRecycleBytes: 2 * 1024 * 1024 * 1024,
  /** Append one line per completed operation under .dsh/fs-operator/. */
  auditLog: true,
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    source: { type: 'string' },
    destination: { type: 'string' },
    kind: { type: 'string', enum: ['file', 'directory'] },
    entries: { type: 'integer' },
    bytes: { type: 'integer' },
  },
  required: ['summary', 'source', 'kind', 'entries', 'bytes'],
}

const LIST_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    path: { type: 'string' },
    kind: { type: 'string', enum: ['directory'] },
    entries: { type: 'integer' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          kind: { type: 'string', enum: ['file', 'directory', 'symlink', 'other'] },
          size: { type: 'integer' },
        },
        required: ['name', 'kind', 'size'],
      },
    },
  },
  required: ['summary', 'path', 'kind', 'entries', 'items'],
}

const STAT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    path: { type: 'string' },
    kind: { type: 'string', enum: ['file', 'directory', 'symlink', 'other'] },
    size: { type: 'integer' },
    modified: { type: 'string' },
    entries: { type: 'integer' },
  },
  required: ['summary', 'path', 'kind', 'size', 'modified'],
}

const HASH_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    path: { type: 'string' },
    algorithm: { type: 'string', enum: ['sha256', 'sha1', 'md5'] },
    digest: { type: 'string' },
    bytes: { type: 'integer' },
  },
  required: ['summary', 'path', 'algorithm', 'digest', 'bytes'],
}

const MKDIR_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    path: { type: 'string' },
    kind: { type: 'string', enum: ['directory'] },
  },
  required: ['summary', 'path', 'kind'],
}

function fail(message) {
  throw new Error(message)
}

function normalize(p) {
  const resolved = path.resolve(p)
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved
}

function samePath(a, b) {
  return normalize(a) === normalize(b)
}

/** True when `child` is strictly inside `parent` (equal paths are not inside). */
function isInside(parent, child) {
  const relative = path.relative(parent, child)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

function formatCount(entries) {
  return entries === 1 ? '1 entry' : `${entries} entries`
}

function kindOf(stat) {
  if (stat === undefined) return 'unknown'
  if (stat.isSymbolicLink()) return 'symlink'
  if (stat.isDirectory()) return 'directory'
  if (stat.isFile()) return 'file'
  return 'other'
}

/** Hash one file by streaming it, so size does not bound memory. */
async function hashFile(target, algorithm, signal) {
  const hash = createHash(algorithm)
  let bytes = 0
  for await (const chunk of createReadStream(target)) {
    signal.throwIfAborted()
    bytes += chunk.length
    hash.update(chunk)
  }
  return { digest: hash.digest('hex'), bytes }
}

/**
 * Describe a replaced destination truthfully. `confirmed` comes from the
 * Recycle Bin comparison: false means the OS removed the item without leaving
 * a recoverable entry, so the summary must not promise a restore.
 */
function recycleNote(label, target, confirmed) {
  if (confirmed === false) {
    return ` The previous ${label} was removed without a new Recycle Bin entry and may have been deleted permanently: ${target}.`
  }
  if (confirmed === undefined) {
    return ` The previous ${label} was moved to the Recycle Bin, but the new entry could not be verified: ${target}.`
  }
  return ` The previous ${label} was moved to the Recycle Bin: ${target}.`
}

/** The same distinction for an error raised after the destination was replaced. */
function replacedNote(label, replaced) {
  if (replaced.confirmed === false) {
    return ` (the previous ${label} may have been deleted permanently: no new Recycle Bin entry was observed)`
  }
  if (replaced.confirmed === undefined) {
    return ` (the previous ${label} was moved to the Recycle Bin, but the entry could not be verified)`
  }
  return ` (the previous ${label} was already moved to the Recycle Bin)`
}

function isDriveRoot(p) {
  return path.dirname(p) === p
}

/** Keys under the filesystem or home root that hold user data at scale. */
const CATASTROPHIC_ROOTS = new Set([
  'users', 'windows', 'program files', 'program files (x86)', 'programdata',
  'appdata', 'documents', 'desktop', 'downloads', 'pictures', 'music', 'videos',
  'onedrive', '.dsh', '.ssh', '.git', '.config', '.local',
])

function isAuditProtected(target, root) {
  const audit = path.join(root, ...AUDIT_DIR)
  const dsh = path.join(root, '.dsh')
  return [audit, dsh].some((protectedPath) => samePath(target, protectedPath))
}

/** Windows system directories that stay off-limits whatever the sandbox policy says. */
const SYSTEM_DRIVE = (process.env.SystemDrive ?? 'C:').toUpperCase()

function osProtectedRoots() {
  if (process.platform !== 'win32') return []
  const system = `${SYSTEM_DRIVE}\\`
  return [
    path.join(system, 'Windows'),
    path.join(system, 'Program Files'),
    path.join(system, 'Program Files (x86)'),
    path.join(system, 'ProgramData'),
    path.join(system, 'Boot'),
    path.join(system, 'Recovery'),
    path.join(system, 'System Volume Information'),
  ]
}

const OS_PROTECTED_ROOTS = osProtectedRoots()

/** Refuse operating-system files and the Recycle Bin store of any drive. */
function assertNotSystemPath(target) {
  const normalized = path.normalize(target)
  for (const protectedRoot of OS_PROTECTED_ROOTS) {
    if (samePath(normalized, protectedRoot) || isInside(protectedRoot, normalized)) {
      fail(`refusing to touch operating-system files: ${normalized}`)
    }
  }
  const bin = path.join(`${path.parse(normalized).root}`, '$Recycle.Bin')
  if (samePath(normalized, bin) || isInside(bin, normalized)) {
    fail(`refusing to touch the Recycle Bin store: ${normalized}`)
  }
}

/** Refuse a delete that starts at drive-root level: a root or one of its direct children. */
function assertNotDriveLevel(target) {
  const normalized = path.normalize(target)
  if (isDriveRoot(normalized) || /^[A-Za-z]:[\\/]?$/.test(normalized) || normalized === path.sep) {
    fail(`refusing to operate on an entire drive or volume root: ${normalized}`)
  }
  if (isDriveRoot(path.dirname(normalized))) {
    fail(`refusing to delete at drive-root level: ${normalized} (name a directory further inside the volume)`)
  }
}

/**
 * Refuse any removal that would take out more than the agent can name: the
 * working directory, a directory that contains it, filesystem roots, a whole
 * drive, the home directory, operating-system files, and the standard
 * top-level data directories.
 */
function assertDeletable(target, root) {
  assertNotDriveLevel(target)
  if (samePath(target, root)) fail(`refusing to operate on the working directory itself: ${target}`)
  if (isInside(target, root)) {
    fail(`refusing to operate on a directory that contains the working directory: ${target}`)
  }
  if (samePath(target, os.homedir())) fail(`refusing to operate on the home directory itself: ${target}`)
  if (isAuditProtected(target, root)) fail(`refusing to operate on the fs-operator audit directory: ${target}`)
  assertNotSystemPath(target)
  const home = path.normalize(os.homedir())
  const leaf = path.basename(path.normalize(target)).toLowerCase()
  for (const protectedRoot of new Set([path.parse(home).root, home])) {
    if (!samePath(path.dirname(path.normalize(target)), protectedRoot)) continue
    if (CATASTROPHIC_ROOTS.has(leaf)) {
      fail(`refusing to operate on a top-level data directory: ${target}`)
    }
  }
}

async function realpathIfPresent(p) {
  try {
    return await fsp.realpath(p)
  } catch {
    return undefined
  }
}

/** Read this call's sandbox policy from the host service; undefined when absent. */
function resolveSandboxPolicy(ctx, agent) {
  let service
  try {
    service = ctx.get('sandboxPolicy')
  } catch {
    return undefined
  }
  if (service === undefined || typeof service.resolve !== 'function') return undefined
  try {
    return service.resolve(agent?.session === undefined ? {} : { session: agent.session })
  } catch {
    return undefined
  }
}

/** Writable roots a policy grants, `null` for anywhere, `[]` for read-only, undefined for no policy. */
function writableRoots(policy) {
  if (policy === undefined) return undefined
  if (policy.mode === 'danger-full-access') return null
  if (policy.mode === 'read-only') return []
  return [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
}

/** Fallback fence used only when the host has no sandbox-policy service. */
async function assertLegacyContained(scope, target) {
  if (!scope.confineToWorkingDirectory) return
  let dir = path.dirname(target)
  let parentReal = await realpathIfPresent(dir)
  while (parentReal === undefined && !isDriveRoot(dir)) {
    dir = path.dirname(dir)
    parentReal = await realpathIfPresent(dir)
  }
  if (parentReal === undefined) fail(`destination directory does not exist: ${path.dirname(target)}`)
  if (!samePath(parentReal, scope.rootReal) && !isInside(scope.rootReal, parentReal)) {
    fail(`path escapes the working directory ${scope.root}: ${target} (the fs_* tools follow the session sandbox policy; ask the user before touching files outside)`)
  }
  const existingReal = await realpathIfPresent(target)
  if (existingReal !== undefined && !isInside(scope.rootReal, existingReal)) {
    fail(`existing target resolves outside the working directory ${scope.root}: ${target}`)
  }
}

/** Enforce the session sandbox policy for a write target. */
async function assertPolicyWritable(scope, target) {
  const roots = writableRoots(scope.policy)
  if (roots === undefined) return assertLegacyContained(scope, target)
  if (roots === null) return
  if (roots.length === 0) fail('the session sandbox is read-only; this file modification is refused')
  // A new directory may be several levels deep; judge the nearest existing ancestor.
  let dir = path.dirname(target)
  let parentReal = await realpathIfPresent(dir)
  while (parentReal === undefined && !isDriveRoot(dir)) {
    dir = path.dirname(dir)
    parentReal = await realpathIfPresent(dir)
  }
  if (parentReal === undefined) fail(`destination directory does not exist: ${path.dirname(target)}`)
  const existingReal = await realpathIfPresent(target)
  const candidates = existingReal === undefined ? [parentReal] : [parentReal, existingReal]
  for (const root of roots) {
    const rootReal = (await realpathIfPresent(root)) ?? root
    for (const candidate of candidates) {
      if (samePath(candidate, rootReal) || isInside(rootReal, candidate)) return
    }
  }
  fail(`the session sandbox policy does not allow writing here: ${target} (mode: ${scope.policy.mode}; writable roots: ${roots.join(', ')})`)
}

/**
 * Resolve the caller's model-facing path into an absolute path and verify the
 * source. `mutate: false` is for copy sources: reading outside the policy's
 * writable roots is allowed, removing is not.
 */
async function resolveSource(value, scope, options = {}) {
  if (typeof value !== 'string' || value.trim() === '') fail('path must be a non-empty string')
  const root = scope.root
  const resolved = path.resolve(root, value)
  if (samePath(resolved, root)) fail(`refusing to operate on the working directory itself: ${root}`)
  let stat
  try {
    stat = await fsp.lstat(resolved)
  } catch {
    fail(`path does not exist: ${value}`)
  }
  if (stat.isSymbolicLink()) {
    fail(`symlinks are not supported; resolve the real path first: ${value}`)
  }
  if (options.mutate !== false) {
    assertDeletable(resolved, root)
    await assertPolicyWritable(scope, resolved)
  }
  return { absolute: resolved, stat }
}

/** Apply Unix-style "into directory" destination semantics and return the final path. */
async function resolveDestination(value, source, scope) {
  if (typeof value !== 'string' || value.trim() === '') fail('destination must be a non-empty string')
  const root = scope.root
  const resolved = path.resolve(root, value)
  let stat
  try {
    stat = await fsp.lstat(resolved)
  } catch {
    stat = undefined
  }
  let final = resolved
  if (stat !== undefined && stat.isDirectory()) final = path.join(resolved, path.basename(source))
  if (samePath(final, source)) fail('source and destination are the same path')
  if (samePath(final, root)) fail(`refusing to operate on the working directory itself: ${root}`)
  if (isDriveRoot(final)) fail(`refusing to operate on a filesystem root: ${final}`)
  if (stat?.isSymbolicLink()) fail(`destination is a symlink; resolve the real path first: ${value}`)
  assertNotSystemPath(final)
  await assertPolicyWritable(scope, final)
  return { absolute: final, exists: await realpathIfPresent(final) !== undefined }
}

/** Count entries and bytes without following symlinks; refuse oversized trees. */
async function scanTree(target, signal, option) {
  const stat = await fsp.lstat(target)
  if (!stat.isDirectory()) return { entries: 1, bytes: stat.size, kind: 'file' }
  let entries = 1
  let bytes = 0
  const stack = [target]
  while (stack.length > 0) {
    const dir = stack.pop()
    let list
    try {
      list = await fsp.readdir(dir, { withFileTypes: true })
    } catch (error) {
      fail(`cannot read directory ${dir}: ${error.message}`)
    }
    for (const entry of list) {
      signal.throwIfAborted()
      entries += 1
      if (entries > option.maxEntries) {
        fail(`refusing to touch more than ${option.maxEntries} entries in one call; move or delete the pieces separately`)
      }
      const child = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(child)
      } else if (entry.isFile()) {
        const childStat = await fsp.lstat(child)
        bytes += childStat.size
      }
    }
  }
  return { entries, bytes, kind: 'directory' }
}

function runOnce(file, args, signal, capture) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(file, args, {
        windowsHide: true,
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'ignore', 'ignore'],
      })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    if (capture) {
      child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
      child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    }
    const onAbort = () => child.kill()
    signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      signal.throwIfAborted()
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

/**
 * Run one helper process and return its exit code. Some deployments confine a
 * process to inherited stdio only (piped stdio raises EPERM); falling back to
 * ignored stdio keeps the operation working, losing only the diagnostic text.
 */
function runCommand(file, args, signal) {
  return runOnce(file, args, signal, true).catch((error) => {
    if (error?.code !== 'EPERM' && error?.code !== 'EINVAL') throw error
    return runOnce(file, args, signal, false)
  })
}

function quotePowerShell(value) {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * Snapshot the metadata entries of one drive's Recycle Bin. Windows records one
 * `$I<id>` file per recycled item, so a new entry proves the item was recycled
 * rather than silently deleted when the shell cannot use the bin.
 */
async function snapshotRecycleBin(driveRoot) {
  const names = new Set()
  const base = path.join(driveRoot, '$Recycle.Bin')
  let entries
  try {
    entries = await fsp.readdir(base, { withFileTypes: true })
  } catch {
    return { readable: false, names }
  }
  let readable = false
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const files = await fsp.readdir(path.join(base, entry.name))
      readable = true
      for (const file of files) names.add(`${entry.name}\\${file}`)
    } catch {
      // Another user's bin is not readable; its entries cannot be observed.
    }
  }
  return { readable, names }
}

/**
 * Prefer Electron's native trash when this handle runs inside the Desktop app:
 * no child process, and the platform implementation is the OS Recycle Bin.
 * Returns false when Electron is unavailable so a CLI handle keeps working.
 */
async function electronTrash(target) {
  let electron
  try {
    electron = await import('electron')
  } catch {
    return false
  }
  const shell = electron?.shell ?? electron?.default?.shell
  if (typeof shell?.trashItem !== 'function') return false
  await shell.trashItem(target)
  return true
}

/**
 * Compare the Recycle Bin before and after one recycle request.
 * Returns true when a new entry was observed, false when the OS removed the
 * item without recording one, and undefined when the bin cannot be inspected.
 */
async function confirmRecycled(driveRoot, before, target) {
  if (driveRoot === undefined || before === undefined) return true
  if (!before.readable) return undefined
  const after = await snapshotRecycleBin(driveRoot)
  if (!after.readable) return undefined
  return [...after.names].some((name) => !before.names.has(name))
}

/**
 * Move one path to the OS Recycle Bin. Never falls back to a permanent delete:
 * when the platform facility is missing the call fails and the path stays.
 * Returns whether a new Recycle Bin entry was observed; `false` means the OS
 * removed the item without recording it, so recovery cannot be assumed.
 */
async function recycle(target, signal) {
  signal.throwIfAborted()
  const driveRoot = process.platform === 'win32' ? path.parse(target).root : undefined
  const before = driveRoot === undefined ? undefined : await snapshotRecycleBin(driveRoot)
  if (await electronTrash(target)) {
    return confirmRecycled(driveRoot, before, target)
  }
  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      `$p = ${quotePowerShell(target)}`,
      'if ([System.IO.Directory]::Exists($p)) {',
      '  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
      '} elseif ([System.IO.File]::Exists($p)) {',
      '  [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)',
      '} else {',
      '  throw "path not found: $p"',
      '}',
    ].join('\n')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const result = await runCommand(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], signal)
    if (result.code !== 0) fail(`the Recycle Bin refused this item: ${result.stderr || result.stdout || `exit ${result.code}`}`)
    return confirmRecycled(driveRoot, before, target)
  }
  if (process.platform === 'darwin') {
    const escaped = target.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    const result = await runCommand('/usr/bin/osascript', ['-e', `tell application "Finder" to delete (POSIX file "${escaped}")`], signal)
    if (result.code !== 0) fail(`the Finder refused this item: ${result.stderr || `exit ${result.code}`}`)
    return true
  }
  try {
    const result = await runCommand('gio', ['trash', '--', target], signal)
    if (result.code === 0) return true
    fail(`gio trash failed: ${result.stderr || `exit ${result.code}`}`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const result = await runCommand('trash-put', ['--', target], signal)
    if (result.code !== 0) fail(`no trash facility accepted this item: ${result.stderr || `exit ${result.code}`}`)
    return true
  }
}

async function rotateAudit(file) {
  try {
    const stat = await fsp.stat(file)
    if (stat.size < AUDIT_ROTATE_BYTES) return
    const rotated = `${file}.1`
    await fsp.rm(rotated, { force: true })
    await fsp.rename(file, rotated)
  } catch {
    // Rotation is best effort.
  }
}

async function writeAudit(root, record, option) {
  if (!option.auditLog) return
  const file = path.join(root, ...AUDIT_DIR, AUDIT_FILE)
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await rotateAudit(file)
    await fsp.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // The audit trail must never turn a successful operation into a failed one.
  }
}

function renderSummary(value) {
  return [{ type: 'text', text: value.summary }]
}

function requireObject(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('arguments must be an object')
  return args
}

function requireBoolean(args, key) {
  if (args[key] === undefined) return false
  if (typeof args[key] !== 'boolean') fail(`${key} must be a boolean`)
  return args[key]
}

/**
 * Split a shell command into top-level statements and pipeline stages,
 * ignoring separators inside quotes, so a verb is judged where it is issued.
 */
function splitStatements(command) {
  const segments = []
  let current = ''
  let quote = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote !== null) {
      current += char
      if (char === '\\' && quote === '"') {
        index += 1
        current += command[index] ?? ''
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '\n' || char === ';') {
      segments.push(current)
      current = ''
      continue
    }
    if (char === '|' || char === '&') {
      segments.push(current)
      current = ''
      if (command[index + 1] === char) index += 1
      continue
    }
    current += char
  }
  segments.push(current)
  return segments
}

const DESTRUCTIVE_VERBS = new Set([
  'rm', 'rmdir', 'unlink', 'del', 'erase', 'rd', 'rmtree', 'shred', 'sdelete',
  'mv', 'move', 'cp', 'copy', 'xcopy', 'robocopy', 'ren', 'rename',
  'trash', 'trash-put', 'remove-item', 'move-item', 'copy-item', 'rename-item',
])

function normalizeToken(token) {
  return token.replace(/^["'`]+|["'`]+$/g, '').replace(/\.exe$/i, '').toLowerCase()
}

function segmentHit(segment) {
  const tokens = segment.trim()
  if (tokens === '') return undefined
  const parts = tokens.split(/\s+/)
  let index = 0
  for (;;) {
    const token = normalizeToken(parts[index] ?? '')
    if (token === 'sudo' || token === 'doas' || token === '&' || token === '.') {
      index += 1
      continue
    }
    if (token === 'cmd') {
      index += 1
      if (['/c', '/k'].includes((parts[index] ?? '').toLowerCase())) index += 1
      continue
    }
    if (token === 'powershell' || token === 'pwsh') {
      index += 1
      while (index < parts.length && (parts[index].startsWith('-'))) {
        if (['-command', '-c'].includes(parts[index].toLowerCase())) index += 1
        index += 1
      }
      continue
    }
    break
  }
  const verb = normalizeToken(parts[index] ?? '')
  if (verb === '') return undefined
  if (verb === 'git') {
    const sub = normalizeToken(parts[index + 1] ?? '')
    if (sub === 'rm' || sub === 'mv' || sub === 'clean') return `git ${sub}`
    return undefined
  }
  if (verb === 'find' && parts.some((part) => part.toLowerCase() === '-delete')) return 'find -delete'
  if (DESTRUCTIVE_VERBS.has(verb)) return verb
  return undefined
}

/** Return the first destructive file verb in a shell command, if any. */
function detectShellFileOp(command) {
  for (const segment of splitStatements(command)) {
    const hit = segmentHit(segment)
    if (hit !== undefined) return hit
  }
  return undefined
}

/**
 * Shapes that removed a whole drive in the field: a recursive delete verb
 * whose target is a drive root, a bare separator, or a variable that can
 * expand to one. Kept as a second, verb-independent pass because the verb may
 * sit inside a wrapper (`for`, `if`, `& { }`) the statement splitter does not
 * understand.
 */
const CATASTROPHIC_DELETE_SHAPES = [
  { pattern: /\b(?:rmdir|rd)\b(?=[^\n;]*?\s\/s\b)[^\n;]*?(?:"[A-Za-z]:\\?"|"\\{1,2}"|'[A-Za-z]:\\?'|'\\{1,2}'|"\$\{?\w+\}?"|%\w+%)(?=\s|$)/i, label: 'recursive rmdir on a root or variable target' },
  { pattern: /\b(?:del|erase)\b[^\n;]*?\/s[^\n;]*?(?:"?[A-Za-z]:\\?\*?"?|%\w+%\\?\*?)/i, label: 'recursive del on a drive root' },
  { pattern: /\bremove-item\b[^\n;]*?-recurse[^\n;]*?(?:"[A-Za-z]:\\?"|"\$\{?\w+\}?"|"\$p"|%[A-Za-z_]\w*%)/i, label: 'recursive Remove-Item on a root or variable target' },
  { pattern: /\b(?:rmdir|rd)\b[^\n;]*?(?:"\\{1,2}"|'\\{1,2}')\s*(?:\/s|\/q|$)/i, label: 'rmdir on a bare path separator' },
  { pattern: /\bdiskpart\b/i, label: 'disk partitioning tool' },
  { pattern: /\b(?:format|mkfs(?:\.\w+)?)\b[^\n;]*?\b[A-Za-z]:/i, label: 'volume formatting' },
  { pattern: /\b(?:wipe|sdelete)\b[^\n;]*?(?:-z\s+-r|-accepteula\s+-q\s+-r|\/p\s+\d+\s+\/[a-z])/i, label: 'secure erase of a directory tree' },
  { pattern: /\bGet-ChildItem\b[^\n;]*?(?:[A-Za-z]:\\|\$env:\w+|\$home|\$env:USERPROFILE|\\?\*)[^\n;]*\|\s*Remove-Item\b[^\n;]*?-Recurse/i, label: 'listing piped into recursive removal' },
]

/** Return the first catastrophic delete shape in a command, if any. */
function detectCatastrophicDelete(command) {
  for (const { pattern, label } of CATASTROPHIC_DELETE_SHAPES) {
    if (pattern.test(command)) return label
  }
  return undefined
}

/**
 * Direct .NET / Visual Basic deletion APIs bypass the destructive-verb pass;
 * reaching for them from a shell tool is still a file change outside the fs_*
 * tools, and bypasses the sandbox-policy check those tools apply.
 */
const API_FILE_OP_SHAPES = [
  { pattern: /\[(?:System\.IO\.(?:File|Directory)|Microsoft\.VisualBasic\.FileIO\.FileSystem)\]::Delete(?:File|Directory)?\s*\(/i, label: 'direct .NET file deletion' },
  { pattern: /\[(?:System\.IO\.(?:File|Directory))\]::(?:Move|Copy)\s*\(/i, label: 'direct .NET file move or copy' },
]

/** Return the first direct API file operation in a command, if any. */
function detectApiFileOp(command) {
  for (const { pattern, label } of API_FILE_OP_SHAPES) {
    if (pattern.test(command)) return label
  }
  return undefined
}

export function apply(ctx, config) {
  const option = { ...DEFAULTS }
  if (config !== null && typeof config === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      if (config[key] !== undefined) option[key] = config[key]
    }
  }
  option.shellTools = Array.from(new Set((Array.isArray(option.shellTools) ? option.shellTools : DEFAULTS.shellTools).map((entry) => String(entry).toLowerCase())))

  /** One shared prologue: caller, working directory, and containment base. */
  async function context(exec) {
    if (exec.agent === undefined) fail('fs-operator requires a calling agent')
    exec.signal.throwIfAborted()
    const root = path.resolve(await ctx.workingDirectory.ensure(exec.agent, exec.signal))
    const rootReal = (await realpathIfPresent(root)) ?? root
    return {
      root,
      rootReal,
      policy: resolveSandboxPolicy(ctx, exec.agent),
      confineToWorkingDirectory: option.confineToWorkingDirectory !== false,
      maxEntries: option.maxEntries,
    }
  }

  async function finish(exec, root, record, value) {
    await writeAudit(root, { at: new Date().toISOString(), ...record }, option)
    return value
  }

  const tools = [
    {
      name: 'fs_move',
      description:
        'Move a file or directory to a new path. Permissions follow the session sandbox policy: read-only refuses, workspace-write stays inside its writable roots, danger-full-access allows any path the hard safety rules permit. Never removes the working directory, a directory that contains it, drive roots, drive-root-level entries, or operating-system files. Moving onto an existing directory places the item inside it; any other existing destination fails unless overwrite is true, which sends the existing destination to the Recycle Bin first. Use this instead of shell mv/move.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Path to move: relative to the working directory, or absolute when the sandbox policy allows writing there.' },
          destination: { type: 'string', description: 'New path, or an existing directory that receives the item.' },
          overwrite: { type: 'boolean', description: 'Replace an existing destination by sending it to the Recycle Bin first. Defaults to false.' },
        },
        required: ['path', 'destination'],
      },
      output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const overwrite = requireBoolean(args, 'overwrite')
        const scope = await context(exec)
        const source = await resolveSource(args.path, scope)
        const destination = await resolveDestination(args.destination, source.absolute, scope)
        if (isInside(source.absolute, destination.absolute)) fail('cannot move a directory inside itself')
        const scan = await scanTree(source.absolute, exec.signal, scope)
        let replaced = null
        if (destination.exists) {
          if (!overwrite) fail(`destination already exists: ${destination.absolute} (pass overwrite: true to replace it; the old destination goes to the Recycle Bin)`)
          replaced = { target: destination.absolute, confirmed: await recycle(destination.absolute, exec.signal) }
        }
        try {
          await fsp.rename(source.absolute, destination.absolute)
        } catch (error) {
          if (error?.code === 'EXDEV') {
            fail(`cannot move across filesystems with a rename; use fs_copy then fs_delete: ${source.absolute} -> ${destination.absolute}`)
          }
          if (replaced !== null) fail(`${error.message}${replacedNote('destination', replaced)}`)
          throw error
        }
        exec.signal.throwIfAborted()
        const summary = `Moved ${scan.kind} (${formatCount(scan.entries)}, ${formatBytes(scan.bytes)}) from ${source.absolute} to ${destination.absolute}.${replaced === null ? '' : recycleNote('destination', replaced.target, replaced.confirmed)}`
        return finish(exec, scope.root, {
          tool: 'fs_move', source: source.absolute, destination: destination.absolute,
          entries: scan.entries, bytes: scan.bytes, ok: true,
          ...(replaced === null ? {} : { overwrote: true, recycled: replaced.confirmed ?? null }),
        }, { summary, source: source.absolute, destination: destination.absolute, kind: scan.kind, entries: scan.entries, bytes: scan.bytes })
      },
    },
    {
      name: 'fs_rename',
      description:
        'Rename a file or directory in place. The name is a single new file name without a directory part. Permissions follow the session sandbox policy: the item must sit inside a writable root. Fails when the target name already exists unless overwrite is true, which sends the existing target to the Recycle Bin first.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Path to rename: relative to the working directory, or absolute when the sandbox policy allows writing there.' },
          name: { type: 'string', description: 'New name for the item, without a directory part.' },
          overwrite: { type: 'boolean', description: 'Replace an existing item with the new name by sending it to the Recycle Bin first. Defaults to false.' },
        },
        required: ['path', 'name'],
      },
      output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const overwrite = requireBoolean(args, 'overwrite')
        const scope = await context(exec)
        const source = await resolveSource(args.path, scope)
        if (typeof args.name !== 'string' || args.name.trim() === '') fail('name must be a non-empty string')
        const newName = args.name
        if (newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') {
          fail(`name must be a single file name, not a path: ${JSON.stringify(newName)}`)
        }
        if (process.platform === 'win32' && /[<>:"|?*\u0000-\u001f]/.test(newName)) {
          fail(`name contains characters Windows does not allow: ${JSON.stringify(newName)}`)
        }
        const final = path.join(path.dirname(source.absolute), newName)
        if (samePath(final, source.absolute)) fail('source and destination are the same path')
        assertNotSystemPath(final)
        await assertPolicyWritable(scope, final)
        const scan = await scanTree(source.absolute, exec.signal, scope)
        const exists = await realpathIfPresent(final) !== undefined
        let replaced = null
        if (exists) {
          if (!overwrite) fail(`an item with the new name already exists: ${final} (pass overwrite: true to replace it; the old item goes to the Recycle Bin)`)
          replaced = { target: final, confirmed: await recycle(final, exec.signal) }
        }
        try {
          await fsp.rename(source.absolute, final)
        } catch (error) {
          if (replaced !== null) fail(`${error.message}${replacedNote('item', replaced)}`)
          throw error
        }
        const summary = `Renamed ${scan.kind} from ${source.absolute} to ${final} (${formatCount(scan.entries)}, ${formatBytes(scan.bytes)}).${replaced === null ? '' : recycleNote('item', replaced.target, replaced.confirmed)}`
        return finish(exec, scope.root, {
          tool: 'fs_rename', source: source.absolute, destination: final,
          entries: scan.entries, bytes: scan.bytes, ok: true,
          ...(replaced === null ? {} : { overwrote: true, recycled: replaced.confirmed ?? null }),
        }, { summary, source: source.absolute, destination: final, kind: scan.kind, entries: scan.entries, bytes: scan.bytes })
      },
    },
    {
      name: 'fs_copy',
      description:
        'Copy a file or directory to a new path, recursively and without following symlinks. The source may be read anywhere; the destination must stay inside a writable root of the session sandbox policy. Destination rules match fs_move; an existing destination fails unless overwrite is true, which sends it to the Recycle Bin first. The source is never modified.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Path to copy: relative to the working directory, or any absolute path readable by this process.' },
          destination: { type: 'string', description: 'New path, or an existing directory that receives the copy.' },
          overwrite: { type: 'boolean', description: 'Replace an existing destination by sending it to the Recycle Bin first. Defaults to false.' },
        },
        required: ['path', 'destination'],
      },
      output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const overwrite = requireBoolean(args, 'overwrite')
        const scope = await context(exec)
        const source = await resolveSource(args.path, scope, { mutate: false })
        const destination = await resolveDestination(args.destination, source.absolute, scope)
        const scan = await scanTree(source.absolute, exec.signal, scope)
        if (scan.kind === 'directory' && isInside(source.absolute, destination.absolute)) {
          fail('cannot copy a directory into itself')
        }
        let replaced = null
        if (destination.exists) {
          if (!overwrite) fail(`destination already exists: ${destination.absolute} (pass overwrite: true to replace it; the old destination goes to the Recycle Bin)`)
          replaced = { target: destination.absolute, confirmed: await recycle(destination.absolute, exec.signal) }
        }
        try {
          if (scan.kind === 'directory') {
            await fsp.cp(source.absolute, destination.absolute, {
              recursive: true,
              force: false,
              errorOnExist: true,
              preserveTimestamps: true,
              verbatimSymlinks: true,
            })
          } else {
            await fsp.copyFile(source.absolute, destination.absolute, fsConstants.COPYFILE_EXCL)
          }
        } catch (error) {
          if (replaced !== null) fail(`${error.message}${replacedNote('destination', replaced)}`)
          throw error
        }
        exec.signal.throwIfAborted()
        const summary = `Copied ${scan.kind} (${formatCount(scan.entries)}, ${formatBytes(scan.bytes)}) from ${source.absolute} to ${destination.absolute}.${replaced === null ? '' : recycleNote('destination', replaced.target, replaced.confirmed)}`
        return finish(exec, scope.root, {
          tool: 'fs_copy', source: source.absolute, destination: destination.absolute,
          entries: scan.entries, bytes: scan.bytes, ok: true,
          ...(replaced === null ? {} : { overwrote: true, recycled: replaced.confirmed ?? null }),
        }, { summary, source: source.absolute, destination: destination.absolute, kind: scan.kind, entries: scan.entries, bytes: scan.bytes })
      },
    },
    {
      name: 'fs_delete',
      description:
        'Move a file or directory to the OS Recycle Bin instead of deleting it permanently. Permissions follow the session sandbox policy. Always refuses the working directory, a directory that contains it, drive roots and their direct children, operating-system files, the Recycle Bin store, the home directory, the audit directory, and trees above the entry or size limit. The result states when the OS removed an item without recording a Recycle Bin entry, so recovery is never assumed. Use this instead of rm/del/Remove-Item.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Path to delete: relative to the working directory, or absolute when the sandbox policy allows writing there.' },
        },
        required: ['path'],
      },
      output: { schema: OUTPUT_SCHEMA, render: (_args, value) => renderSummary(value) },
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const scope = await context(exec)
        const source = await resolveSource(args.path, scope)
        const scan = await scanTree(source.absolute, exec.signal, scope)
        if (scan.bytes > option.maxRecycleBytes) {
          fail(`refusing to recycle ${formatBytes(scan.bytes)} in one call (limit ${formatBytes(option.maxRecycleBytes)}); the OS Recycle Bin may silently delete oversized items permanently`)
        }
        const recycled = await recycle(source.absolute, exec.signal)
        const summary = recycled === false
          ? `Removed ${source.absolute} (${formatCount(scan.entries)}, ${formatBytes(scan.bytes)}), but no new Recycle Bin entry was observed: the OS may have deleted it permanently. Do not assume it can be restored.`
          : recycled === undefined
            ? `Moved ${scan.kind} to the Recycle Bin: ${source.absolute} (${formatCount(scan.entries)}, ${formatBytes(scan.bytes)}). The new Recycle Bin entry could not be verified; check the bin before assuming it can be restored.`
            : `Moved ${scan.kind} to the Recycle Bin: ${source.absolute} (${formatCount(scan.entries)}, ${formatBytes(scan.bytes)}). Recover it from the Recycle Bin if this was a mistake.`
        return finish(exec, scope.root, {
          tool: 'fs_delete', source: source.absolute, destination: null,
          entries: scan.entries, bytes: scan.bytes, recycled: recycled ?? null, ok: true,
        }, { summary, source: source.absolute, kind: scan.kind, entries: scan.entries, bytes: scan.bytes })
      },
    },
    {
      name: 'fs_list',
      description:
        'List one directory: every direct entry with its kind (file, directory, symlink) and byte size. Reads only, so the sandbox policy does not fence it. Use this instead of ls / dir / Get-ChildItem when you need to know what a path contains.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Directory to list: relative to the working directory, or absolute. Defaults to the working directory.' },
        },
      },
      output: { schema: LIST_OUTPUT, render: (_args, value) => renderSummary(value) },
      isConcurrencySafe: () => true,
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const scope = await context(exec)
        const input = typeof args.path === 'string' && args.path.trim() !== '' ? args.path : '.'
        const target = path.resolve(scope.root, input)
        let stat
        try {
          stat = await fsp.lstat(target)
        } catch {
          fail(`path does not exist: ${input}`)
        }
        if (!stat.isDirectory()) fail(`not a directory: ${target}`)
        const dirents = await fsp.readdir(target, { withFileTypes: true })
        const items = []
        for (const entry of dirents) {
          exec.signal.throwIfAborted()
          if (items.length >= option.maxEntries) fail(`refusing to list more than ${option.maxEntries} entries; list a subdirectory`)
          const kind = entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other'
          let size = 0
          if (kind === 'file') {
            try {
              size = (await fsp.lstat(path.join(target, entry.name))).size
            } catch {
              size = 0
            }
          }
          items.push({ name: entry.name, kind, size })
        }
        const summary = `${formatCount(items.length)} in ${target}.`
        return { summary, path: target, kind: 'directory', entries: items.length, items }
      },
    },
    {
      name: 'fs_stat',
      description:
        'Report one path: whether it is a file, directory, or symlink, the byte size for files, the direct-entry count for directories, and the last-modified time. Reads only. Use this instead of stat / Test-Path / Get-Item.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Path to inspect: relative to the working directory, or absolute.' },
        },
        required: ['path'],
      },
      output: { schema: STAT_OUTPUT, render: (_args, value) => renderSummary(value) },
      isConcurrencySafe: () => true,
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const scope = await context(exec)
        if (typeof args.path !== 'string' || args.path.trim() === '') fail('path must be a non-empty string')
        const target = path.resolve(scope.root, args.path)
        let stat
        try {
          stat = await fsp.lstat(target)
        } catch {
          fail(`path does not exist: ${args.path}`)
        }
        const kind = kindOf(stat)
        const value = { path: target, kind, size: stat.size, modified: stat.mtime.toISOString() }
        if (kind === 'directory') value.entries = (await fsp.readdir(target)).length
        const sizeNote = kind === 'directory' ? formatCount(value.entries) : formatBytes(stat.size)
        return { ...value, summary: `${kind}: ${target} (${sizeNote}, modified ${value.modified}).` }
      },
    },
    {
      name: 'fs_hash',
      description:
        'Compute a file digest by streaming the file: sha256 by default, sha1 and md5 on request. Refuses directories and symlinks. Reads only. Use this instead of Get-FileHash / certutil / sha256sum.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'File to hash: relative to the working directory, or absolute.' },
          algorithm: { type: 'string', enum: ['sha256', 'sha1', 'md5'], description: 'Digest algorithm; defaults to sha256.' },
        },
        required: ['path'],
      },
      output: { schema: HASH_OUTPUT, render: (_args, value) => renderSummary(value) },
      isConcurrencySafe: () => true,
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const scope = await context(exec)
        if (typeof args.path !== 'string' || args.path.trim() === '') fail('path must be a non-empty string')
        const algorithm = args.algorithm ?? 'sha256'
        if (!['sha256', 'sha1', 'md5'].includes(algorithm)) fail(`unsupported algorithm: ${algorithm}; use sha256, sha1, or md5`)
        const target = path.resolve(scope.root, args.path)
        let stat
        try {
          stat = await fsp.lstat(target)
        } catch {
          fail(`path does not exist: ${args.path}`)
        }
        if (!stat.isFile()) fail(`hash requires a regular file: ${args.path}`)
        const { digest, bytes } = await hashFile(target, algorithm, exec.signal)
        return { summary: `${algorithm}: ${digest}  ${target} (${formatBytes(bytes)}).`, path: target, algorithm, digest, bytes }
      },
    },
    {
      name: 'fs_mkdir',
      description:
        'Create one directory. Permissions follow the session sandbox policy, and operating-system directories are refused. Use this instead of mkdir / New-Item -ItemType Directory.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Directory to create: relative to the working directory, or absolute when the sandbox policy allows writing there.' },
          recursive: { type: 'boolean', description: 'Create missing parent directories. Defaults to false.' },
        },
        required: ['path'],
      },
      output: { schema: MKDIR_OUTPUT, render: (_args, value) => renderSummary(value) },
      async execute(rawArgs, exec) {
        const args = requireObject(rawArgs)
        const recursive = requireBoolean(args, 'recursive')
        const scope = await context(exec)
        if (typeof args.path !== 'string' || args.path.trim() === '') fail('path must be a non-empty string')
        const target = path.resolve(scope.root, args.path)
        if (samePath(target, scope.root)) fail(`directory already exists: ${target}`)
        if (await realpathIfPresent(target) !== undefined) fail(`directory already exists: ${target}`)
        assertNotSystemPath(target)
        await assertPolicyWritable(scope, target)
        try {
          await fsp.mkdir(target, { recursive })
        } catch (error) {
          if (error?.code === 'EEXIST') fail(`directory already exists: ${target}`)
          if (error?.code === 'ENOENT') fail(`parent directory does not exist: ${path.dirname(target)} (pass recursive: true)`)
          throw error
        }
        return { summary: `Created directory: ${target}.`, path: target, kind: 'directory' }
      },
    },
  ]

  for (const tool of tools) {
    ctx.tools.register(tool)
  }

  if (option.blockShellFileOps) {
    ctx.tools.guard((exec) => {
      const toolName = String(exec.name).toLowerCase()
      if (!option.shellTools.includes(toolName)) return undefined
      const args = exec.arguments
      if (args === null || typeof args !== 'object') return undefined
      const command = typeof args.command === 'string' ? args.command : undefined
      if (command === undefined) return undefined
      const catastrophic = detectCatastrophicDelete(command)
      if (catastrophic !== undefined) {
        return {
          reason:
            `Blocked a catastrophic delete shape (${catastrophic}). A recursive delete whose target is a drive root, a separator, or an unverified variable can erase a whole volume; this is the shape that emptied a drive in the field. `
            + 'Delete specific paths with fs_delete (Recycle Bin, auditable) and verify the absolute path first. This guard is not configurable away.',
          info: { name: 'FsOperatorGuard', code: 'FS_CATASTROPHIC_DELETE' },
        }
      }
      const api = detectApiFileOp(command)
      if (api !== undefined) {
        return {
          reason:
            `Blocked ${api} issued through a shell tool. File changes must go through fs_move, fs_rename, fs_copy, and fs_delete, which follow the session sandbox policy, send deletions to the Recycle Bin, and keep an audit trail. `
            + 'If a tool refuses a path, stop and report it instead of reaching for another API.',
        }
      }
      const hit = detectShellFileOp(command)
      if (hit === undefined) return undefined
      return {
        reason:
          `Blocked shell file operation "${hit}". File changes must go through fs_move, fs_rename, fs_copy, and fs_delete, which send deletions to the Recycle Bin and keep an audit trail. `
          + 'Use those tools instead of the shell. If this exact command is genuinely required, ask the user to set blockShellFileOps: false in the fs-operator plugin configuration.',
      }
    })
  }
}
