/**
 * `openrecall sync` — bidirectional mirroring between a memory directory and
 * one namespace.
 *
 * `push` and `pull` are one-directional by design: push uploads what a
 * directory holds, pull downloads what a namespace holds. Agents that read
 * memory FILES rather than call MCP tools (Claude Code and OpenClaude memory
 * directories) change both sides at different times, and neither command can
 * reconcile that. This module does, and it is on the roadmap as
 * "Memory-directory sync" (ROADMAP.md#agent-integrations).
 *
 * The round trip is planned from the hashes view alone: deterministic
 * encryption means a locally computed ciphertext hash is the SAME hash the
 * server reports, so unchanged entries cost no transfer in either direction.
 * The pair's own state file adds the third comparison that hashes alone cannot
 * make: whether each side changed since the last sync. Without that baseline a
 * clock-skewed local mtime could overwrite newer remote content even though the
 * local bytes never changed.
 *
 * Conflict policy, deliberately conservative:
 *   - one side changed        → that side wins
 *   - both changed, timestamps say which is newer → the newer side wins
 *   - both changed, no timestamps (old server)    → NOTHING is written for
 *     that key; the report names it and the operator re-runs with
 *     `--prefer local` or `--prefer remote`. Guessing here is how a month of
 *     memory edits gets silently discarded, and the guesser never finds out.
 *   - a remote deletion is reported rather than applied automatically, because
 *     removing local files is destructive; `--prefer remote` removes them.
 *
 * Deletions are opt-in (`--prune`) and state-guarded: a remote entry is only
 * pruned when a PREVIOUS sync of this same (directory, namespace) pair saw a
 * local file for it AND the remote hash is still the one that sync recorded.
 * Without that guard, pruning would delete every entry a colleague or another
 * agent saved remotely — a mirror that destroys the very concurrency it exists
 * to serve.
 */

import { randomUUID } from 'node:crypto'
import { constants, type Dirent, watch as fsWatch, unwatchFile, watchFile } from 'node:fs'
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { OpenRecallClient } from '../../client/index.ts'
import { flattenServerText } from '../../client/index.ts'
import { sha256Hex } from '../hash.ts'
import { withLockFile } from './local.ts'
import { LOCAL_URL, type Settings } from './settings.ts'

/** Only markdown files mirror, matching what `push` uploads and agents keep. */
const MEMORY_EXTENSION = '.md'

/** Default quiet period that coalesces a burst of filesystem events. */
const WATCH_DEBOUNCE_MS = 500

/** Poll cadence when directory watching is unavailable or requested. */
const POLL_FALLBACK_SEC = 5

// ─── Walking a memory directory ──────────────────────────────────────────

export type MemoryFile = { key: string; path: string }

/** A directory walk plus whether it saw the whole tree. */
export type MemoryListing = { files: MemoryFile[]; complete: boolean; links: Set<string> }

/**
 * Every `.md` file under `dir`, at any depth, with `/`-separated entry keys.
 *
 * `complete` is false when the recursive listing failed. That distinction is
 * load-bearing for `--prune`: a missing root and an empty directory both
 * produce no files, but only the empty directory proves local files were
 * deleted.
 *
 * No depth cap. `push`'s walker used to stop at three path segments while
 * `pull` happily wrote files at any depth an entry key named, so a directory
 * synced down and pushed back silently DROPPED its deeper files — the
 * asymmetry a mirror cannot have. Entry keys the server accepts are what
 * decides depth, not a walker's constant.
 *
 * Symlinks are deliberately not memory files. A link inside the mirror can
 * point anywhere on disk, so following one would upload or re-encrypt content
 * the caller never named as part of this directory. The walk therefore checks
 * each entry with `readdir`'s own type information (which does not follow
 * links) and never descends into a symlinked directory.
 */
export async function listMemoryFiles(dir: string): Promise<MemoryListing> {
  const files: MemoryFile[] = []
  const links = new Set<string>()
  let complete = true
  const pending: { path: string; prefix: string }[] = [{ path: dir, prefix: '' }]

  while (pending.length > 0) {
    const current = pending.pop() as { path: string; prefix: string }
    let entries: Dirent[]
    try {
      entries = await readdir(current.path, { withFileTypes: true })
    } catch {
      // A missing root and an unreadable subdirectory both mean the walk did
      // not see the whole tree.
      complete = false
      continue
    }
    for (const entry of entries) {
      const key = current.prefix === '' ? entry.name : `${current.prefix}/${entry.name}`
      const path = join(current.path, entry.name)
      if (entry.isSymbolicLink()) {
        links.add(key)
        continue
      }
      if (entry.isDirectory() && /^\.openrecall-sync-recovery-[0-9a-f]{64}$/.test(entry.name))
        throw new Error(`Unfinished sync: inspect ${path} before retrying`)
      if (entry.isDirectory()) {
        pending.push({ path, prefix: key })
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(MEMORY_EXTENSION)) continue
      files.push({ key, path })
    }
  }

  return {
    links,
    files: files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    complete,
  }
}

/** A memory file's text and the mtime observed before it was read. */
export type MemoryFileContents = { content: string; mtimeMs: number; mode: number }

/** An Error carrying a filesystem-style code callers can branch on. */
function readError(message: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code })
}

/**
 * The device/inode identity of an opened file, compared with `bigint` stats.
 *
 * Numeric `dev`/`ino` values can exceed JavaScript's safe integer range on
 * some filesystems, where two different files could compare equal. Both sides
 * of every identity check therefore come from `{ bigint: true }` stats. The
 * mtime used for conflict ordering stays the plain stat's `mtimeMs`: dividing
 * `mtimeNs` back down loses the last bit of double precision (e.g.
 * `1794939965106` becomes `1794939965105.9998`), which would make the same
 * file's timestamp compare unequal to the one `stat()` reports elsewhere.
 */
type FileIdentity = { dev: bigint; ino: bigint }

/**
 * Require `path` to still name the descriptor opened as `opened`, inside
 * `rootReal`.
 *
 * `O_NOFOLLOW` protects only the final component, so a parent directory can be
 * swapped for a symlink after the open. Re-resolving the whole path closes that
 * gap: `EOUTSIDE` when it left the mirror, `ECHANGED` when it stayed inside but
 * now names a different file, `ENOENT` when it vanished. Callers must run this
 * before reading from or writing to the descriptor.
 */
async function verifyOpenedPath(
  rootReal: string,
  path: string,
  opened: FileIdentity,
): Promise<void> {
  const resolved = await realpath(path).catch(() => null)
  if (resolved === null) throw readError(`${path} vanished while opening`, 'ENOENT')
  if (!isInside(rootReal, resolved))
    throw readError(`${path} resolves outside ${rootReal}`, 'EOUTSIDE')

  const resolvedInfo = await stat(resolved, { bigint: true }).catch(() => null)
  if (resolvedInfo === null || resolvedInfo.dev !== opened.dev || resolvedInfo.ino !== opened.ino) {
    throw readError(`${path} changed while opening`, 'ECHANGED')
  }
}

/**
 * Read one memory file without leaving the mirror.
 *
 * The listing rejects symlinks, but a path can be replaced between that
 * `lstat` and this read. Two checks cover the two ways a replacement can
 * escape: `O_NOFOLLOW` refuses a link in the final component, and after the
 * open the path is resolved again and required to stay inside `root` with the
 * same device/inode as the opened descriptor. That second check catches a
 * parent directory swapped for a symlink, which `O_NOFOLLOW` alone cannot see.
 * The descriptor is never read when either check fails.
 *
 * Failures use filesystem-style codes: `ENOENT` when the path vanished,
 * `EOUTSIDE` when it resolved outside the mirror, and `ECHANGED` when the
 * path no longer names the opened file. `ENOTREG` means it is not a regular
 * file. Callers treat each as an inconsistent snapshot rather than content to
 * mirror.
 */
export async function readMemoryFile(root: string, path: string): Promise<MemoryFileContents> {
  const rootReal = await realpath(root).catch(() => null)
  if (rootReal === null) throw readError(`cannot resolve ${root}`, 'ENOENT')

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const identity = await handle.stat({ bigint: true })
    const info = await handle.stat()
    if (!info.isFile()) throw readError(`${path} is not a regular file`, 'ENOTREG')

    // Identity uses bigint stats; mtime uses the plain stat above so it matches
    // the `mtimeMs` every other comparison in this module sees exactly.
    await verifyOpenedPath(rootReal, path, identity)

    const content = await handle.readFile('utf8')
    const after = await handle.stat({ bigint: true })
    if (
      after.mtimeNs !== identity.mtimeNs ||
      after.ctimeNs !== identity.ctimeNs ||
      after.size !== identity.size
    )
      throw readError('local file changed while reading', 'ECHANGED')
    await verifyOpenedPath(rootReal, path, after)
    return { content, mtimeMs: info.mtimeMs, mode: info.mode }
  } finally {
    await handle.close()
  }
}

/** Every `.md` file under `dir`, at any depth, with `/`-separated entry keys. */
export async function walkMemoryFiles(dir: string): Promise<MemoryFile[]> {
  return (await listMemoryFiles(dir)).files
}

/**
 * Where an entry key lands on disk, or null when following it would leave
 * `root`.
 *
 * Keys are validated before they reach the server, so a stored key cannot
 * contain `..` — but a download turns a key back into a filesystem path, and
 * the guard belongs at the boundary where that happens, not in the assumption
 * that every writer validated. A refused key is skipped and reported, never
 * written somewhere the caller did not name.
 */
export function safeJoin(root: string, key: string): string | null {
  const segments = key.split('/')
  if (segments.some(s => s === '' || s === '.' || s === '..')) return null
  const dest = resolve(root, ...segments)
  if (dest === root || !isInside(root, dest)) return null
  return dest
}

/** Recheck a planned local deletion without following a link or creating a directory. */
async function stillMissing(root: string, key: string): Promise<boolean> {
  if (!safeJoin(root, key) || !(await stat(root).catch(() => null))?.isDirectory()) return false
  let path = root
  for (const segment of key.split('/')) {
    path = join(path, segment)
    const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null
      throw err
    })
    if (info === null) return true
    if (!info.isDirectory()) return false
  }
  return false
}

/** True when `path` is `root` itself or below it. */
function isInside(root: string, path: string): boolean {
  if (path === root) return true
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/**
 * Resolve a key beneath `root` without letting an existing symlink component
 * point the operation outside the mirror.
 *
 * Parent directories are created one segment at a time and re-resolved when a
 * symlink is met, so `mkdir` never follows a symlink out of the root. The
 * final component is treated according to the operation: writes refuse a
 * symlink, while removals may unlink the link itself without touching its
 * target.
 */
async function canonicalTarget(
  root: string,
  key: string,
  allowFinalSymlink: boolean,
): Promise<string | null> {
  const dest = safeJoin(root, key)
  if (dest === null) return null
  await mkdir(root, { recursive: true })
  const rootReal = await realpath(root).catch(() => null)
  if (rootReal === null) return null

  const segments = key.split('/')
  let current = rootReal
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] as string
    const next = join(current, segment)
    const info = await lstat(next).then(
      value => value,
      (err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      },
    )
    const last = i === segments.length - 1
    if (last) {
      if (info?.isSymbolicLink() && !allowFinalSymlink) return null
      if (info !== null && !info.isSymbolicLink() && !info.isFile()) return null
      return next
    }
    if (info === null) {
      await mkdir(next)
      current = next
      continue
    }
    if (info.isSymbolicLink()) {
      const real = await realpath(next).catch(() => null)
      if (real === null || !isInside(rootReal, real)) return null
      const target = await stat(real).catch(() => null)
      if (!target?.isDirectory()) return null
      current = real
      continue
    }
    if (!info.isDirectory()) return null
    current = next
  }
  return null
}

/** Move the current pathname aside before validating it. Publishing and
 * restoring both use an exclusive link, so neither can replace a newer edit.
 * A competing creation or a crash leaves the displaced note recoverable. */
const RECOVERY_PREFIX = '.openrecall-sync-recovery-'
function recoveryDir(path: string): string {
  return join(dirname(path), RECOVERY_PREFIX + sha256Hex(basename(path)))
}

async function withCapturedNote(
  root: string,
  path: string,
  expected: Pick<MemoryFileContents, 'content' | 'mtimeMs'>,
  apply: (mode: number) => Promise<void>,
): Promise<void> {
  const dir = recoveryDir(path)
  const backup = join(dir, basename(path))
  if (!isInside(root, await realpath(dirname(path)))) throw readError('directory moved', 'EOUTSIDE')
  await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'EEXIST') throw new Error(`Unfinished sync: inspect ${dir} before retrying`)
    throw err
  })
  let holding = false
  let applied = false
  try {
    await rename(path, backup)
    holding = true
    const prior = await readMemoryFile(root, backup)
    if (prior.content !== expected.content || prior.mtimeMs !== expected.mtimeMs)
      throw readError('local file changed before publication', 'ECHANGED')
    await apply(prior.mode)
    applied = true
    // An editor can still write to the displaced inode through an open descriptor.
    const final = await readMemoryFile(root, backup)
    if (final.content !== prior.content || final.mtimeMs !== prior.mtimeMs)
      throw readError('displaced note changed during publication', 'ECHANGED')
    // Only the private name is ever removed, never the public pathname.
    await rm(backup)
    holding = false
  } catch (err) {
    if (applied)
      throw new Error(
        `Sync stopped. The displaced note is at ${backup}; inspect it and ${path} before retrying.`,
        { cause: err },
      )
    if (holding) {
      try {
        await link(backup, path)
      } catch (restoreError) {
        throw new AggregateError(
          [err, restoreError],
          `Sync stopped. The displaced note is at ${backup}; inspect it and ${path} before retrying.`,
        )
      }
      await rm(backup)
      holding = false
    }
    throw err
  } finally {
    if (!holding) await rmdir(dir)
  }
}

/** Stage complete bytes privately before publishing a download in the same directory. */
async function writeDownloadedFile(
  root: string,
  path: string,
  plaintext: string,
  mtimeMs: number | null,
  expected?: Pick<MemoryFileContents, 'content' | 'mtimeMs'>,
): Promise<void> {
  const parent = dirname(path)
  const staged = join(parent, `.openrecall-${randomUUID()}.tmp`)
  const handle = await open(staged, 'wx', 0o600)
  try {
    const identity = await handle.stat({ bigint: true })
    // Verify the parent even if the staged name vanished in a directory swap.
    if (!isInside(root, await realpath(parent)))
      throw readError('download directory moved', 'EOUTSIDE')
    await verifyOpenedPath(root, staged, identity)
    await handle.writeFile(plaintext, 'utf8')
    if (mtimeMs !== null) {
      const when = new Date(mtimeMs)
      await handle.utimes(when, when)
    }
    const publish = async (mode?: number) => {
      if (mode !== undefined) await handle.chmod(mode & 0o777)
      await verifyOpenedPath(root, staged, identity)
      await link(staged, path).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST')
          throw readError('local file appeared during download', 'ECHANGED')
        throw err
      })
    }
    if (expected) await withCapturedNote(root, path, expected, publish)
    else await publish()
  } finally {
    await handle.close()
    if (isInside(root, await realpath(parent).catch(() => ''))) {
      await rm(staged, { force: true })
    }
  }
}

// ─── Planning (pure) ─────────────────────────────────────────────────────

/** A local file's deterministic ciphertext hash and its write time. */
export type LocalEntry = { hash: string; mtimeMs: number }

/** A server entry's ciphertext hash and the write time it reported, if any. */
export type RemoteEntry = { hash: string; updatedAt?: string }

/** What the previous sync of this pair recorded for each key. */
export type SyncBaselines = Record<string, string | null>

/** Why a local file is being uploaded. */
export type UploadReason = 'remote-missing' | 'local-newer' | 'prefer-local'

/** Why a remote entry is being downloaded. */
export type DownloadReason = 'local-missing' | 'remote-newer' | 'prefer-remote'

/** One planned operation for a key; `runSync` executes these in kind order. */
export type SyncAction =
  | { kind: 'upload'; key: string; reason: UploadReason }
  | { kind: 'download'; key: string; reason: DownloadReason; remoteAt: number | null }
  | { kind: 'unchanged'; key: string }
  | { kind: 'unresolved'; key: string }
  | { kind: 'prune'; key: string }
  | { kind: 'remove-local'; key: string }
  | { kind: 'remote-deleted'; key: string }

/** The full set of actions a sync plans from one metadata read. */
export type SyncPlan = { actions: SyncAction[] }

/**
 * Decide, per key, what a sync owes to do. Pure: no clock, no filesystem, no
 * network — every time value is supplied by the caller, which is what makes
 * conflict ordering testable rather than a race with `Date.now()`.
 *
 * `baselines` is the last-synced ciphertext hash per key. A side whose current
 * hash still matches it is unchanged, even when its local mtime is later than
 * the other side's write time. `null` means a legacy state entry knew the key
 * but not its hash, so neither side can be proven unchanged.
 *
 * A local key with a baseline but no remote entry is a remote deletion. It is
 * reported rather than silently re-uploaded; `--prefer local` restores it and
 * `--prefer remote` removes the local file.
 *
 * `prune` allows a remote-only key to be deleted only when its baseline hash
 * still matches the current remote hash. A newer remote write is downloaded,
 * never deleted.
 */
export function planSync(input: {
  local: Record<string, LocalEntry>
  remote: Record<string, RemoteEntry>
  prefer?: 'local' | 'remote'
  baselines?: SyncBaselines
  prune?: boolean
}): SyncPlan {
  const baselines = input.baselines ?? {}
  const keys = new Set([...Object.keys(input.local), ...Object.keys(input.remote)])
  const actions: SyncAction[] = []

  /** The key's baseline, or undefined when this pair never recorded it. */
  const baselineOf = (key: string): string | null | undefined =>
    Object.hasOwn(baselines, key) ? baselines[key] : undefined
  /** Whether the pair has ever recorded this key. */
  const known = (key: string): boolean => Object.hasOwn(baselines, key)
  /** A null or missing baseline cannot prove that a side is unchanged. */
  const changed = (hash: string, baseline: string | null | undefined): boolean =>
    baseline === undefined || baseline === null || hash !== baseline

  for (const key of keys) {
    // Own properties only: a key like `constructor` must miss, never resolve
    // to something off the prototype.
    const l = Object.hasOwn(input.local, key) ? input.local[key] : undefined
    const r = Object.hasOwn(input.remote, key) ? input.remote[key] : undefined
    const baseline = baselineOf(key)

    if (l && r) {
      if (l.hash === r.hash) {
        actions.push({ kind: 'unchanged', key })
        continue
      }
      const localChanged = changed(l.hash, baseline)
      const remoteChanged = changed(r.hash, baseline)
      if (localChanged && remoteChanged) {
        if (input.prefer === 'local') {
          actions.push({ kind: 'upload', key, reason: 'prefer-local' })
          continue
        }
        if (input.prefer === 'remote') {
          actions.push({ kind: 'download', key, reason: 'prefer-remote', remoteAt: remoteTime(r) })
          continue
        }
        const remoteAt = remoteTime(r)
        if (remoteAt === null) {
          // Both sides changed and the server said nothing about when. Refuse
          // to guess; the report tells the operator which keys need a decision.
          actions.push({ kind: 'unresolved', key })
          continue
        }
        // Strictly newer wins; a tie goes to local, because an equal timestamp
        // with different content is a clock story, and the working copy is the
        // one a human can see.
        actions.push(
          remoteAt > l.mtimeMs
            ? { kind: 'download', key, reason: 'remote-newer', remoteAt }
            : { kind: 'upload', key, reason: 'local-newer' },
        )
        continue
      }
      // One side changed and the other provably did not. The changed side wins
      // regardless of the two write times: a later mtime on unchanged bytes is
      // clock skew, not evidence about content.
      if (localChanged) {
        actions.push({ kind: 'upload', key, reason: 'local-newer' })
        continue
      }
      if (remoteChanged) {
        actions.push({
          kind: 'download',
          key,
          reason: 'remote-newer',
          remoteAt: remoteTime(r),
        })
        continue
      }
      // Different hashes that both equal the baseline mean the state file is
      // inconsistent. Refuse to pick a side.
      actions.push({ kind: 'unresolved', key })
      continue
    }

    if (l) {
      if (known(key)) {
        if (input.prefer === 'local') {
          actions.push({ kind: 'upload', key, reason: 'prefer-local' })
        } else if (input.prefer === 'remote') {
          actions.push({ kind: 'remove-local', key })
        } else {
          actions.push({ kind: 'remote-deleted', key })
        }
      } else {
        actions.push({ kind: 'upload', key, reason: 'remote-missing' })
      }
      continue
    }

    if (r) {
      const canPrune =
        input.prune === true &&
        input.prefer !== 'remote' &&
        known(key) &&
        typeof baseline === 'string' &&
        baseline === r.hash
      const reason: DownloadReason =
        typeof baseline === 'string' && baseline !== r.hash ? 'remote-newer' : 'local-missing'
      actions.push(
        canPrune
          ? { kind: 'prune', key }
          : { kind: 'download', key, reason, remoteAt: remoteTime(r) },
      )
    }
  }

  return { actions }
}

/** The entry's write time as ms-since-epoch, or null when nothing says. */
function remoteTime(r: RemoteEntry): number | null {
  if (typeof r.updatedAt !== 'string') return null
  const ms = Date.parse(r.updatedAt)
  return Number.isFinite(ms) ? ms : null
}

// ─── Prune state ─────────────────────────────────────────────────────────

/** The on-disk state: per (directory, namespace) pair, per-key baselines. */
type SyncStateFile = { version: 2; pairs: Record<string, SyncBaselines> }

/** A state file with no pairs; used when the file is absent or unusable. */
const emptyState = (): SyncStateFile => ({ version: 2, pairs: {} })

/** Narrow parsed JSON to a plain object, excluding arrays and null. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A baseline belongs to one store and account, even if the home and namespace are reused. */
export function syncStatePath(s: Pick<Settings, 'home' | 'url' | 'apiKey' | 'dataDir'>): string {
  const identity =
    s.url === LOCAL_URL ? [LOCAL_URL, resolve(s.dataDir)] : [new URL(s.url).href, s.apiKey ?? null]
  return join(s.home, 'sync', sha256Hex(JSON.stringify(identity)), 'state.json')
}

/** The state key for one (directory, namespace) pair. */
export function syncStateKey(dir: string, namespace: string): string {
  return sha256Hex(`${namespace}\n${resolve(dir)}`)
}

/**
 * Read the pair state, discarding anything that is not the shape this module
 * writes.
 *
 * Version 1 stored only key names (`string[]`). Those become baselines of
 * `null`: the pair still knows the key was local, but cannot prove either side
 * unchanged or that a remote hash is safe to prune. A damaged or foreign file
 * prunes nothing, which is the only safe fallback.
 */
async function readSyncState(path: string): Promise<SyncStateFile> {
  const text = await readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw err
  })
  if (text === null) return emptyState()
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed) || (parsed.version !== 1 && parsed.version !== 2)) {
      // Invalid version – treat as absent state, do not silently override.
      return emptyState()
    }
    if (!isRecord(parsed.pairs)) {
      // Missing pairs field – treat as absent state.
      return emptyState()
    }

    const pairs: Record<string, SyncBaselines> = {}
    for (const [stateKey, raw] of Object.entries(parsed.pairs)) {
      if (Array.isArray(raw)) {
        // Legacy v1 pair state: known-local keys, hash unknown.
        if (!raw.every(k => typeof k === 'string')) return emptyState()
        const baselines: SyncBaselines = {}
        for (const key of raw) baselines[key] = null
        pairs[stateKey] = baselines
        continue
      }
      if (!isRecord(raw)) return emptyState()
      const baselines: SyncBaselines = {}
      for (const [key, hash] of Object.entries(raw)) {
        if (typeof hash === 'string' || hash === null) baselines[key] = hash
      }
      pairs[stateKey] = baselines
    }
    return { version: 2, pairs }
  } catch {
    // A damaged JSON document contributes no evidence for pruning.
    return emptyState()
  }
}

/**
 * Persist the pair state with owner-only permissions.
 *
 * The complete JSON goes to a temporary file in the target's own directory
 * first, then replaces the target with `rename`. A concurrent reader therefore
 * sees either the previous complete file or the new complete file, never a
 * truncated write that `readSyncState` would mistake for an empty state.
 */
async function writeSyncState(path: string, state: SyncStateFile): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, `.${randomUUID()}.sync-state.tmp`)
  try {
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    })
    await rename(temp, path)
  } catch (err) {
    await rm(temp, { force: true })
    throw err
  }
}

/**
 * Merge one pair's baselines into the newest state file under a cross-process
 * lock.
 *
 * The state read that produces the merged file happens only after the lock is
 * held. Two concurrent syncs of different directories therefore update
 * different pairs without either one writing a stale whole-file snapshot over
 * the other's baseline. The lock is only held for this short local transaction,
 * not across the network work of a sync.
 */
async function updateSyncState(
  path: string,
  stateKey: string,
  update: (pair: SyncBaselines) => SyncBaselines,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await withLockFile(`${path}.lock`, async () => {
    const state = await readSyncState(path)
    state.pairs[stateKey] = update(state.pairs[stateKey] ?? {})
    await writeSyncState(path, state)
  })
}

// ─── Running a sync ──────────────────────────────────────────────────────

export type SyncOptions = {
  namespace: string
  /** Force conflict resolution to one side, overriding recency. */
  prefer?: 'local' | 'remote'
  /** Delete remote entries whose local file this pair previously synced. */
  prune?: boolean
  /** Plan and report without writing files, entries or state. */
  dryRun?: boolean
  /** Where the prune state lives; omit to neither read nor write it. */
  statePath?: string
}

/** Why a planned download wrote nothing: gone, unsafe, or locally edited. */
export type DownloadSkipReason = 'vanished' | 'unsafe_key' | 'local-changed'

/** Everything one sync moved, refused, skipped, or left for the operator. */
export type SyncReport = {
  namespace: string
  dryRun: boolean
  uploaded: { key: string; reason: UploadReason }[]
  downloaded: { key: string; reason: DownloadReason }[]
  unchanged: string[]
  unresolved: string[]
  pruned: string[]
  pruneSkipped: string[]
  /** Remote deletions surfaced when no preference was given. */
  remoteDeleted: string[]
  /** Local files removed because `--prefer remote` won a remote deletion. */
  removedLocal: string[]
  /** Keys the store refused, verbatim from its response. */
  skipped: { key: string; reason: string }[]
  /** Downloads that were planned but not written. */
  downloadSkipped: { key: string; reason: DownloadSkipReason }[]
}

/**
 * Sync `dir` with `opts.namespace` once and report exactly what moved.
 *
 * Ordering: downloads, then uploads, then prunes, then local removals. A prune
 * is after uploads so its "nothing local has this key anymore" decision is made
 * against the local set this sync started with, not one an in-flight download
 * was about to change.
 */
export async function runSync(
  dir: string,
  client: OpenRecallClient,
  opts: SyncOptions,
): Promise<SyncReport> {
  const root = await realpath(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return resolve(dir)
    throw err
  })
  const ns = opts.namespace
  const stateKey = syncStateKey(root, ns)

  // A dry run writes nothing, so it neither needs the pair lock nor blocks a
  // real sync. Without a state file there are no baselines for two runs to
  // overwrite, and the file writes keep their own rechecks.
  if (!opts.statePath || opts.dryRun) return syncOnce(root, ns, client, opts, stateKey)

  // Serialize the whole run for one (directory, namespace) pair. Locking only
  // the state update still lets an older run snapshot the baselines, wait while
  // a newer run syncs an edit and records it, then write its stale snapshot
  // over the newer baseline. A later one-sided edit would then look two-sided
  // and could lose to clock skew. The heartbeat keeps a slow network sync from
  // looking abandoned while another process waits.
  const statePath = opts.statePath
  await mkdir(dirname(statePath), { recursive: true, mode: 0o700 })
  return withLockFile(
    `${statePath}.${stateKey}.sync-lock`,
    () => syncOnce(root, ns, client, opts, stateKey),
    120_000, // Allow long transfers, but report a stranded lock if an unrelated PID was reused.
  )
}

async function syncOnce(
  root: string,
  ns: string,
  client: OpenRecallClient,
  opts: SyncOptions,
  stateKey: string,
): Promise<SyncReport> {
  // Read local files once: content for hashing and uploading, mtime for
  // conflict ordering. A failed listing still yields the files it found, but
  // `complete` tells pruning not to treat the absence as local deletions.
  const listing = await listMemoryFiles(root)
  let complete = listing.complete
  const local: Record<string, LocalEntry> = {}
  const contents: Record<string, string> = {}
  for (const f of listing.files) {
    // Open without following a symlink and take the mtime from that same
    // descriptor before reading. A link substituted after the walk therefore
    // cannot turn this read into an upload from outside the mirror, and a
    // later edit still changes the mtime the download guard compares.
    let read: MemoryFileContents
    try {
      read = await readMemoryFile(root, f.path)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (
        code === 'ENOENT' ||
        code === 'ELOOP' ||
        code === 'ENOTREG' ||
        code === 'EOUTSIDE' ||
        code === 'ECHANGED'
      ) {
        // The path changed into something this mirror does not carry after the
        // walk. Do not upload it, and do not let --prune treat it as deleted.
        complete = false
        continue
      }
      throw err
    }
    contents[f.key] = read.content
    local[f.key] = {
      hash: client.ciphertextHashOf(ns, f.key, read.content),
      mtimeMs: read.mtimeMs,
    }
  }

  // Bind writes to this plan's checksums, independently of other client reads.
  const meta = await client.metadata(ns, { observe: false })
  const remote: Record<string, RemoteEntry> = {}
  const skippedLinks: string[] = []
  for (const [key, hash] of Object.entries(meta.entryChecksums)) {
    // The local walker only sees `.md` files, so a namespace may also hold
    // MCP-saved keys like `prefs`. Sync never plans, downloads, or prunes those:
    // treating a key it cannot see locally as a local deletion would delete a
    // remote-only entry on the next --prune run.
    if (!key.endsWith(MEMORY_EXTENSION)) continue
    // A skipped link or its descendants are outside this mirror. Dropping
    // them from the plan and the next baseline prevents a later false prune.
    let prefix = key
    while (!listing.links.has(prefix) && prefix.includes('/')) {
      prefix = prefix.slice(0, prefix.lastIndexOf('/'))
    }
    if (listing.links.has(prefix)) {
      skippedLinks.push(key)
      continue
    }
    remote[key] = { hash, updatedAt: meta.entryUpdatedAt[key] }
  }

  const state = opts.statePath ? await readSyncState(opts.statePath) : undefined
  const baselines = state?.pairs[stateKey]
  const plan = planSync({
    local,
    remote,
    ...(opts.prefer ? { prefer: opts.prefer } : {}),
    ...(baselines ? { baselines } : {}),
    prune: opts.prune === true && complete,
  })

  const report: SyncReport = {
    namespace: ns,
    dryRun: opts.dryRun === true,
    uploaded: [],
    downloaded: [],
    unchanged: [],
    unresolved: [],
    pruned: [],
    pruneSkipped: [],
    remoteDeleted: [],
    removedLocal: [],
    skipped: [],
    downloadSkipped: skippedLinks.map(key => ({ key, reason: 'unsafe_key' })),
  }
  for (const a of plan.actions) {
    if (a.kind === 'unchanged') report.unchanged.push(a.key)
    if (a.kind === 'unresolved') report.unresolved.push(a.key)
  }
  if (opts.dryRun) {
    for (const a of plan.actions) {
      if (a.kind === 'upload') report.uploaded.push({ key: a.key, reason: a.reason })
      if (a.kind === 'download') report.downloaded.push({ key: a.key, reason: a.reason })
      if (a.kind === 'prune') report.pruned.push(a.key)
      if (a.kind === 'remove-local') report.removedLocal.push(a.key)
      if (a.kind === 'remote-deleted') report.remoteDeleted.push(a.key)
    }
    return report
  }

  // ── Downloads ──
  const downloads = plan.actions.filter(
    (a): a is Extract<SyncAction, { kind: 'download' }> => a.kind === 'download',
  )
  let completed = false
  let transferError: unknown
  /** Ciphertext hash of the body actually written, not the metadata snapshot. */
  const downloadedHashes = new Map<string, string>()
  try {
    const batch =
      downloads.length > 0 && meta.supports.includes('entries-view')
        ? await client.entries(
            ns,
            downloads.map(a => a.key),
            { observe: false },
          )
        : undefined
    for (const a of downloads) {
      let plaintext: string | undefined
      if (batch) {
        if (batch.statuses[a.key] === 'unreadable')
          throw new Error(`remote entry unreadable: ${flattenServerText(a.key, 300)}`)
        plaintext = batch.entries[a.key]
      } else {
        plaintext = await client.entry(ns, a.key).then(
          v => v,
          // The entry vanished between the metadata read and this fetch — a
          // concurrent delete, which the next sync will see. Not an error.
          (err: unknown) => {
            const code = (err as { code?: string })?.code
            if (code === 'entry_not_found' || code === 'empty') return undefined
            throw err
          },
        )
      }
      if (plaintext === undefined) {
        report.downloadSkipped.push({ key: a.key, reason: 'vanished' })
        continue
      }

      const dest = await canonicalTarget(root, a.key, false)
      if (dest === null) {
        report.downloadSkipped.push({ key: a.key, reason: 'unsafe_key' })
        continue
      }

      // The plan used the local mtime from the start of this sync. If the file
      // changed while the remote fetch was in flight, writing would silently
      // discard the edit, so skip it and surface the key instead.
      const planned = Object.hasOwn(local, a.key) ? local[a.key] : undefined
      const current = await stat(dest).catch(() => null)
      const unchanged = planned
        ? current !== null && current.mtimeMs === planned.mtimeMs
        : current === null
      if (!unchanged) {
        report.downloadSkipped.push({ key: a.key, reason: 'local-changed' })
        continue
      }

      try {
        // Adopting the remote write time happens inside this call, through the
        // verified descriptor, so the NEXT conflict comparison has real evidence
        // rather than "whenever this sync downloaded it" — and a path swapped
        // after the write cannot have its mtime changed by mistake.
        const hash = batch?.hashes[a.key] ?? client.ciphertextHashOf(ns, a.key, plaintext)
        const stamp = batch?.updatedAt[a.key]
        // The legacy single-entry response carries no per-entry write time.
        const bodyTime = stamp ? Date.parse(stamp) : null
        await writeDownloadedFile(
          root,
          dest,
          plaintext,
          bodyTime,
          planned && { content: contents[a.key] as string, mtimeMs: planned.mtimeMs },
        )
        downloadedHashes.set(a.key, hash)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        // A symlink, non-regular file, or redirected parent appeared between
        // canonicalTarget and the open.
        if (code === 'ELOOP' || code === 'ENOTREG' || code === 'EOUTSIDE') {
          report.downloadSkipped.push({ key: a.key, reason: 'unsafe_key' })
          continue
        }
        // The destination changed after the mtime guard: a concurrent local edit
        // (or removal) must not be overwritten.
        if (code === 'ECHANGED' || code === 'ENOENT') {
          report.downloadSkipped.push({ key: a.key, reason: 'local-changed' })
          continue
        }
        throw err
      }

      report.downloaded.push({ key: a.key, reason: a.reason })
    }

    // ── Uploads ──
    const uploads = plan.actions.filter(
      (a): a is Extract<SyncAction, { kind: 'upload' }> => a.kind === 'upload',
    )
    if (uploads.length > 0) {
      const toWrite: Record<string, string> = {}
      for (const a of uploads) toWrite[a.key] = contents[a.key] as string
      const base = Object.fromEntries(uploads.map(({ key }) => [key, remote[key]?.hash ?? null]))
      const pushed = await client.push(ns, toWrite, { base })
      for (const a of uploads) {
        // A key the store refused is listed in `skipped` by its own response,
        // and `uploaded`/`unchanged` cannot be trusted to name it: only the
        // refusal list says a key was NOT stored.
        if ((pushed.skipped ?? []).some(s => s.key === a.key)) continue
        report.uploaded.push({ key: a.key, reason: a.reason })
      }
      report.skipped.push(...(pushed.skipped ?? []))
    }

    // ── Prunes ──
    for (const a of plan.actions) {
      if (a.kind !== 'prune') continue
      if (!(await stillMissing(root, a.key))) {
        report.pruneSkipped.push(a.key)
        continue
      }
      if ((await client.delete(ns, a.key, { base: remote[a.key]!.hash })).deleted)
        report.pruned.push(a.key)
    }

    // ── Local removals (--prefer remote on a remote deletion) ──
    for (const a of plan.actions) {
      if (a.kind !== 'remove-local') continue
      // Verify the remote deletion before the final local check: the network
      // request can outlast an editor save.
      const fresh = await client.metadata(ns, { observe: false })
      if (Object.hasOwn(fresh.entryChecksums, a.key)) {
        report.remoteDeleted.push(a.key)
        continue
      }
      const dest = await canonicalTarget(root, a.key, true)
      if (dest === null) {
        // The key is unsafe to touch; leave the file and keep reporting the
        // deletion instead of claiming it was applied.
        report.remoteDeleted.push(a.key)
        continue
      }
      // The removal decision used the snapshot from the start of the sync. Check
      // immediately before unlinking: an edit that landed while the sync was
      // fetching must not be deleted. readMemoryFile also verifies the path
      // and descriptor identity before returning the current bytes.
      const planned = local[a.key]!
      try {
        await withCapturedNote(
          root,
          dest,
          { content: contents[a.key]!, mtimeMs: planned.mtimeMs },
          async () => {},
        )
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (code !== 'ENOENT') {
          if (!['ELOOP', 'ENOTREG', 'EOUTSIDE', 'ECHANGED'].includes(code ?? '')) throw err
          report.remoteDeleted.push(a.key)
          continue
        }
        // Already absent. Never unlink a pathname that could be recreated.
      }
      report.removedLocal.push(a.key)
    }

    // ── Remote deletions surfaced, not applied ──
    for (const a of plan.actions) {
      if (a.kind === 'remote-deleted') report.remoteDeleted.push(a.key)
    }

    completed = true
  } catch (err) {
    transferError = err
    throw err
  } finally {
    if (opts.statePath)
      await updateSyncState(opts.statePath, stateKey, oldPair => {
        const next = { ...oldPair }
        // A failed or partial listing cannot prove an unseen pair disappeared.
        if (completed && complete) {
          for (const key of Object.keys(oldPair)) {
            if (!Object.hasOwn(local, key) && !Object.hasOwn(remote, key)) delete next[key]
          }
        }
        for (const key of skippedLinks) delete next[key]
        for (const key of report.unchanged) next[key] = local[key]!.hash
        for (const { key } of report.uploaded) next[key] = local[key]!.hash
        for (const [key, hash] of downloadedHashes) next[key] = hash
        for (const key of report.pruned) delete next[key]
        for (const key of report.removedLocal) delete next[key]
        return next
      }).catch((stateError: unknown) => {
        if (!completed)
          throw new AggregateError(
            [transferError, stateError],
            `Sync failed (${String(transferError)}); recording completed transfers also failed (${String(stateError)})`,
          )
        throw stateError
      })
  }

  return report
}

// ─── Reporting ───────────────────────────────────────────────────────────

const UPLOAD_REASONS: Record<string, string> = {
  'remote-missing': 'new',
  'local-newer': 'local newer',
  'prefer-local': 'preferred local',
}
const DOWNLOAD_REASONS: Record<string, string> = {
  'local-missing': 'new',
  'remote-newer': 'remote newer',
  'prefer-remote': 'preferred remote',
}

/** Lines a sync prints, split so stdout stays pipeable and warnings go to stderr. */
export type SyncReportLines = { out: string[]; err: string[] }

/**
 * Format a sync report without writing to the console.
 *
 * Kept separate from the CLI so the labels are testable: download skips say
 * "not downloaded", while store refusals say "not stored". An operator reading
 * "not stored (vanished)" would look for an upload problem that never happened.
 */
export function formatSyncReport(r: SyncReport, dir: string): SyncReportLines {
  const out: string[] = []
  const err: string[] = []
  const summary = [
    `${r.uploaded.length} uploaded`,
    `${r.downloaded.length} downloaded`,
    `${r.unchanged.length} unchanged`,
  ]
  if (r.pruned.length) summary.push(`${r.pruned.length} pruned`)
  if (r.removedLocal.length) summary.push(`${r.removedLocal.length} removed locally`)
  out.push(`${r.dryRun ? 'dry run — ' : ''}sync ${r.namespace} ↔ ${dir}: ${summary.join(', ')}`)
  for (const u of r.uploaded)
    out.push(`  ↑ ${flattenServerText(u.key, 300)} (${UPLOAD_REASONS[u.reason] ?? u.reason})`)
  for (const d of r.downloaded)
    out.push(`  ↓ ${flattenServerText(d.key, 300)} (${DOWNLOAD_REASONS[d.reason] ?? d.reason})`)
  for (const p of r.pruned)
    out.push(`  ✗ ${flattenServerText(p, 300)} pruned (deleted from the namespace)`)
  for (const p of r.removedLocal)
    out.push(`  ✗ ${flattenServerText(p, 300)} removed locally (deleted remotely)`)

  for (const key of r.unresolved)
    err.push(
      `  ! ${flattenServerText(key, 300)} changed on both sides and the server reported no ` +
        'write times — nothing was written for it. Re-run with --prefer local or --prefer remote.',
    )
  for (const key of r.remoteDeleted)
    err.push(
      `  ! ${flattenServerText(key, 300)} was deleted remotely since the last sync; the local ` +
        'file was kept. Re-run with --prefer remote to remove it, or --prefer local to restore it.',
    )
  for (const key of r.pruneSkipped)
    err.push(`  ! ${flattenServerText(key, 300)} kept remotely (local path changed during sync)`)
  for (const x of r.downloadSkipped)
    err.push(
      `  ✗ ${flattenServerText(x.key, 300)} not downloaded ` +
        `(${flattenServerText(x.reason, 80)})`,
    )
  for (const x of r.skipped)
    err.push(`  ✗ ${flattenServerText(x.key, 300)} not stored (${flattenServerText(x.reason, 80)})`)
  return { out, err }
}

// ─── Watching for changes ────────────────────────────────────────────────

/**
 * Coalesce bursts of events into one run.
 *
 * A save in an editor is not one event — it is create, several writes, maybe
 * a rename — and a sync per event would plan from half-written files. Every
 * event pushes the run back by `ms`; only a gap that long actually fires.
 */
export function makeDebouncer(ms: number, fn: () => void): { schedule(): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    /** Push the pending run back by another quiet period. */
    schedule() {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        fn()
      }, ms)
    },
    /** Drop a pending run without calling `fn`. */
    cancel() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}

/** A running watch; `close` stops events and cancels any pending run. */
export type WatchHandle = { close(): void }

/**
 * Call `onChange` (debounced) when a `.md` file under `dir` changes.
 *
 * `intervalSec` polls instead of watching, for platforms where recursive
 * watching is unavailable or a caller prefers a fixed cadence. When watching
 * is requested but the platform refuses it, polling at
 * {@link POLL_FALLBACK_SEC} takes over rather than the watch silently dying —
 * a sync that looks alive and never runs is worse than one that polls.
 *
 * Watching reports LOCAL filesystem events only; a remote-only change is not
 * seen until something local happens or a poll runs. An `FSWatcher` can also
 * emit `error` AFTER setup, which would otherwise throw out of the event loop.
 * That path closes the watcher and falls back to the same poll cadence.
 */
export function watchDirectory(
  dir: string,
  onChange: () => void,
  opts: { debounceMs?: number; intervalSec?: number } = {},
): WatchHandle {
  const debouncer = makeDebouncer(opts.debounceMs ?? WATCH_DEBOUNCE_MS, onChange)
  const stoppers: (() => void)[] = [() => debouncer.cancel()]
  let polling = false

  /** Fall back to a fixed poll only once, however many failures ask for it. */
  const pollEvery = (sec: number) => {
    if (polling) return
    polling = true
    const id = setInterval(onChange, sec * 1000)
    stoppers.push(() => clearInterval(id))
  }

  if (opts.intervalSec !== undefined) {
    pollEvery(opts.intervalSec)
  } else {
    try {
      const watcher = fsWatch(dir, { recursive: true }, (_event, filename) => {
        // Filter to memory files when the platform names one; a null filename
        // is "something changed", which schedules a cheap no-op check.
        const name = typeof filename === 'string' ? filename : null
        if (name !== null && !name.endsWith(MEMORY_EXTENSION)) return
        debouncer.schedule()
      })
      // Native watches follow an inode. Poll the directory identity so a
      // replacement wakes the CLI and it installs a watch on the new root.
      const observeRoot = (
        current: import('node:fs').BigIntStats,
        previous: import('node:fs').BigIntStats,
      ) => {
        if (current.dev !== previous.dev || current.ino !== previous.ino) onChange()
      }
      watchFile(dir, { bigint: true, interval: POLL_FALLBACK_SEC * 1000 }, observeRoot)
      stoppers.push(() => unwatchFile(dir, observeRoot))
      watcher.on('error', () => {
        watcher.close()
        pollEvery(POLL_FALLBACK_SEC)
      })
      stoppers.push(() => watcher.close())
    } catch {
      pollEvery(POLL_FALLBACK_SEC)
    }
  }

  return {
    /** Stop watching and cancel any run the debouncer has pending. */
    close() {
      for (const stop of stoppers) stop()
    },
  }
}
