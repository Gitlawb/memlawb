# Sync a Markdown directory

Use `openrecall sync <directory>` to reconcile local Markdown files with a
namespace. Entry keys follow relative paths, including nested directories.
Start with a preview, then use the same command without `--dry-run` to apply it.

```bash
openrecall sync ./memories --dry-run
openrecall sync ./memories
```

## How sync chooses a version

Sync compares ciphertext hashes to skip unchanged notes. It records the last
synced hash for each key. When only one side changed, that side wins. When
both changed, sync compares the local file time with the remote entry's write
time. If the server lacks that timestamp, sync reports the conflict for you to
resolve with `--prefer local` or `--prefer remote`.

## File handling and recovery

Only regular `.md` files whose bytes live inside the directory are mirrored.
Symlinked files and symlinked directories are skipped, so a link cannot pull
content from elsewhere on disk into the namespace.

If an editor saves a new file while sync is replacing an existing note, sync
keeps the editor's file at its original path. If sync reports an unfinished
operation, inspect the sibling `.openrecall-sync-recovery-…` directory named
in the error. Compare its saved note with the current file, keep the versions
you need, then move the recovery directory outside the mirror before retrying.
An interrupted sync can also leave this directory behind. Editors that keep a
writable file descriptor open can still modify the displaced file after sync's
final check. Close those writers before using sync to replace or remove a note.

## Deletions

With `--prune`, an entry is deleted only when a previous sync of
the same (directory, namespace) pair saw a local file for it AND the server's
current ciphertext hash still matches the hash that sync recorded. A remote
entry this directory has never seen, or one that changed remotely since the
last sync, is downloaded rather than deleted, so a mirror cannot destroy a
colleague's or another agent's concurrent writes. The guard lives in
`~/.openrecall/sync/<store-scope>/state.json` as the last-synced ciphertext hash per key.
Switching remote accounts, servers, or local data directories starts a separate sync history.

A deletion that happened remotely is reported rather than applied or silently
re-uploaded: the local file is kept and the report names it. Re-run with
`--prefer remote` to remove those local files, or `--prefer local` to restore
them to the namespace.

## Watching for changes

`--watch` re-runs the sync when the directory settles (debounced); on platforms
without recursive watching it falls back to polling. `--interval <sec>` only
takes effect together with `--watch`: `--watch --interval <sec>` polls at that
fixed cadence, while `--interval` on its own still performs one sync and exits.
A watcher only sees **local** filesystem events, so a change made on another
machine is not noticed until the next local edit; use `--watch --interval <sec>`
when the directory must also poll for remote changes.

```bash
openrecall sync ./memories --watch
openrecall sync ./memories --watch --interval 30
```

[Back to the README](./README.md#mirror-a-memory-directory)
