# Security Policy

## Scope and trust boundary — read this first

AgentResilience is a **local-first, single-user** tool. It runs with the
permissions of the user who launched it, on that user's machine, against
that user's repositories and store directory.

**AgentResilience is not a sandbox.** It does not protect against malicious
code in a repository being executed: if an agent (or a build script, hook,
or test) runs untrusted repo code as the user, that code already has the
user's full authority — it can read the store, forge journal entries, and
bypass every guard in `src/security.ts`. No path check changes that.

What the guards *do* defend is **untrusted data at rest being turned into
filesystem writes during restore**:

- checkpoint manifests (which may come from a cloned repo, a shared backup,
  a synced folder, or a tampered store), and
- symlink targets recorded in those manifests,

being used to write files outside the repository, overwrite system files,
or restore dangerous file modes — when the user runs an otherwise legitimate
recovery operation.

Anyone with write access to the store directory or the ability to run
processes as the user is **inside** the trust boundary. Protection against
that adversary (signed journals, MACs with a protected key, OS permission
separation) is explicitly out of scope; see "Residual risks" below.

## Threat model

| # | Threat | Vector |
|---|--------|--------|
| T1 | Checkpoint poisoning via crafted manifest | A manifest lists absolute paths, `../` traversal, backslash/Windows-drive paths, NULs, or duplicate entries (same blob restored twice / one entry shadowing another). Restoring it writes or clobbers files outside the repo. |
| T2 | Path traversal on restore | Repo-relative paths that escape the repo root when joined (`a/../../etc/...`, `C:\...`, `\\share\...`), including separators the host OS would interpret differently than a naive `/`-split. |
| T3 | Symlink escape | A path segment (or the final file) inside the repo is a symlink to outside; writing "through" it lands outside the repo. Checkpoint-recorded symlinks (`linkTarget`) that point outside the repo are recreated as escape hatches for later operations. |
| T4 | Dangerous file modes from a manifest | A crafted manifest records a setuid/setgid/sticky mode; restoring it plants a privileged executable. |
| T5 | Secret leakage into journal/blobs | Operation intents/receipts containing tokens, keys, or passwords are persisted to the journal (and file contents to blobs) in plaintext. |
| T6 | Concurrent recovery races | Two recovery processes (or a recovery racing a checkpoint) restore/write simultaneously, interleaving renames and corrupting state. Stale lockfiles from crashed holders must not wedge recovery forever. |
| T7 | Corrupted or torn journal/store files | Crash mid-write tears a file; later corruption or tampering goes unnoticed and recovery acts on false history. |
| T8 | Partial-write / temp-file attacks | A crash or racing process observes a half-written destination file; predictable temp names in a shared directory enable symlink pre-planting. |

## Mitigations (mapped to `src/security.ts`)

| Threat | Mitigation | Function |
|--------|-----------|----------|
| T1, T2 | Every manifest path must be a non-empty, NUL-free, *relative* path with no `..` segment (POSIX and Windows absolutes, drive-relative `C:foo`, and UNC `\\share` rejected; `\` treated as a separator). Normalized forward-slash form is returned. | `assertSafeRelPath` |
| T1 | Duplicate (post-normalization) manifest paths throw, so `a/b` and `a//b` cannot both restore. Rename sources (`from`) are validated the same way when present. | `verifyManifestPaths` |
| T2, T3 | Destination resolved inside the repo root and checked segment-by-segment with `lstat`: any symlink segment (including broken links and the final component) whose target resolves outside the repo throws. Existing-prefix realpath resolution handles symlinked repo roots (e.g. macOS `/tmp` → `/private/tmp`). | `assertInsideRepo` |
| T3 | A checkpoint symlink is recreated only if its target resolves inside the repo: relative targets resolved against the link's directory, absolute targets only accepted inside the repo. Fail-closed when containment cannot be proven. | `isSafeSymlinkTarget` |
| T4 | Permission bits restored through the atomic writer are masked to `0o777`; setuid/setgid/sticky bits can never be restored from a manifest. | `atomicWriteFile` |
| T5 | Journal intents/receipts are passed through `redactSecrets`, and secret-keyed values through `redactValue`, before append (`src/journal.ts`). See residual risks: this is heuristic, and blob contents are stored verbatim by design. | `src/journal.ts` (existing) |
| T6 | Exclusive lockfile created with `openSync(..., "wx")` containing `{pid, ts, hostname}`. A live same-host holder blocks acquisition (`LockHeldError`); a dead-pid, other-host, or unreadably-old holder is reclaimed with one unlink+retry. Release unlinks only if the lockfile content is still the holder's own. | `acquireLock`, `withLock`, `LockHeldError` |
| T7 | Hash-chained journal: corruption anywhere but a torn final line is a hard error; a torn tail is reported, never silently dropped (`src/journal.ts`). Atomic writes (below) prevent torn destination files. | `src/journal.ts`, `atomicWriteFile` |
| T8 | Writes go to a random `.tmp-<pid>-<rand>` file in the destination directory (`wx`, unpredictable), are fsynced, then renamed over the destination, then the directory is fsynced. Temp files are cleaned up on error; a crash leaves either the old or the new complete file, never a mixture. | `atomicWriteFile` |

All filesystem operations use `node:fs`/`node:path` directly. There are no
shell-outs anywhere in `src/security.ts`.

### Required composition in restore code

The primitives are only safe when composed in this order per file:

1. `verifyManifestPaths(manifest.files)` once, before restoring anything.
2. `const dest = assertInsideRepo(repoRoot, entry.path)` per entry.
3. Symlink entries: recreate the link only if
   `isSafeSymlinkTarget(entry.path, entry.linkTarget, repoRoot)` — never
   follow it to write file contents.
4. Regular files: `atomicWriteFile(dest, bytes, entry.mode)` — the rename
   replaces a final-component symlink rather than following it, and the
   mode is masked to `0o777`.
5. Hold `acquireLock(storeDir, "recovery")` (or `withLock`) for the whole
   recovery so two recoveries cannot interleave.

## Residual risks and non-goals

Stated plainly, so nobody over-trusts this layer:

- **Not a sandbox.** Malicious repo code execution, a malicious agent, or
  another process running as the same user can bypass everything here.
- **TOCTOU races remain.** Between `assertInsideRepo` and the write, a
  same-user attacker (or a racing `git checkout`/editor) could swap a
  directory segment for a symlink. Mitigated partly by `atomicWriteFile`'s
  rename (final-component safe), but intermediate-segment swaps are not
  fully preventable with path-based APIs. Do not run recovery concurrently
  with untrusted writers.
- **Broken-symlink chains** whose ultimate target does not exist are
  checked lexically against their resolved prefix; writes through them
  fail or (via rename) replace the link, but exotic chains are a known
  gap.
- **The journal hash chain detects, but does not prevent, tampering** by
  anyone with store write access: there is no signing key, so a tamperer
  can rewrite the whole chain. It protects against corruption and
  accidental/torn writes, not against a store-writing adversary.
- **Redaction is heuristic.** `redactSecrets`/`redactValue` catch
  `key=value`-shaped and secret-keyed values in journal text. Bare tokens
  in free text, and secrets inside captured file contents (blobs store
  file bytes verbatim, by design), are **not** redacted. Keep the store
  directory private to the user (e.g. mode `0700`) and treat it as
  sensitive as the repo itself.
- **The lock is advisory.** It only excludes cooperating AgentResilience
  processes on one host. PID reuse can make a dead holder look alive
  (fail-closed: recovery waits rather than races). Lockfiles on network
  filesystems are unreliable; the same-host check limits, but does not
  eliminate, cross-host weirdness.
- **Path checks are host-OS checks.** On POSIX, a Windows absolute target
  (`C:\...`) in a symlink is rejected as unprovable rather than resolved;
  cross-platform checkpoints therefore cannot recreate absolute Windows
  symlink targets on POSIX hosts. That is intentional fail-closed behavior.

## Reporting a vulnerability

Please report security issues **privately to the maintainers** — do not
open a public issue with proof-of-concept exploit details, and do not
commit PoCs to the repo.

Include: affected version/commit, platform, the threat (T1–T8 above or
other), a minimal reproduction (crafted manifest / symlink layout /
lockfile state), and the expected vs. actual behavior. Reports that only
demonstrate attacks by code already executing as the user are outside the
trust boundary described above and will be closed as such — but reports
showing untrusted *data* (manifests, symlink targets, journals) escaping
the repo during a legitimate restore are exactly what we want to hear
about.

The maintainers should publish a dedicated security contact address here;
until one exists, use the repository owner's private contact channel.

## Supported scope

Security fixes are applied to the latest release and `main`. Older
versions do not receive backports. Given the local-first, single-user
trust boundary, there is no supported configuration in which multiple
untrusted users share a store directory or conflict with each other
through it.
