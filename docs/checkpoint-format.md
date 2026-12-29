# Checkpoint Format

On-disk format for incremental checkpoints. Schema is `CheckpointManifest` / `FileEntry` from `src/types.ts:28-51` (**contract implemented**); the writer/reader/verifier are **planned** (no checkpoint code in `src/` yet) — this document specifies them. Prior-art contrasts are noted where the format deliberately differs.

## Layout

```
.agentresilience/
  checkpoints/
    <checkpointId>/
      manifest.json            # CheckpointManifest (below)
      blobs/
        <sha256>               # raw file bytes, named by content hash
```

`<checkpointId>` is a caller/implementation-generated unique id (UUID recommended; format-agnostic here). One directory per checkpoint; lineage is by manifest `parentId`, not by directory nesting. The manager appends a `CHECKPOINT` journal record (`checkpointId`, `taskId`, `sessionId`) when a checkpoint completes — the journal binds the checkpoint into history; the manifest makes its contents verifiable (ADR-0001).

## Manifest schema

`CheckpointManifest` (`src/types.ts:40-51`):

| Field | Type | Meaning |
|---|---|---|
| `id` | string | This checkpoint's id (matches directory name) |
| `parentId` | string \| null | Previous checkpoint in lineage; `null` for the first |
| `createdAt` | string (ISO 8601) | Capture time |
| `taskId` / `sessionId` | string | Owning task / capturing session |
| `note` | string | Free-text handoff note (human-readable recovery context) |
| `head` | string \| null | Git HEAD sha at capture (`null` if unborn/unresolvable) |
| `branch` | string \| null | Branch at capture (`null` when detached) |
| `journalSeq` | number | Journal position (`lastSeq()`) at capture — restore replays/validates ops up to this seq |
| `files` | `FileEntry[]` | Everything that differs from `head`'s tree (or everything captured, per writer policy — see Capture rules) |

`FileEntry` (`src/types.ts:30-38`):

| Field | Type | Meaning |
|---|---|---|
| `path` | string | Repo-relative, forward slashes always |
| `status` | `modified\|added\|deleted\|untracked\|renamed` | vs git HEAD (porcelain `-z` semantics, `src/git.ts:74-122`) |
| `from` | string? | Rename source path (only for `renamed`) |
| `sha256` | string? | Content hash of the blob; **absent for deletions** |
| `mode` | number? | Permission bits |
| `size` | number? | Byte length of blob |
| `linkTarget` | string? | Symlink target when the entry is a symlink — **symlinks are never followed**, no blob is stored |

Example manifest:

```json
{
  "id": "9b1c2f74-…",
  "parentId": "41aa07e0-…",
  "createdAt": "2026-12-30T10:15:00.000Z",
  "taskId": "task-123", "sessionId": "sess-7",
  "note": "parser rewrite pass 1; tests pending",
  "head": "abc123…", "branch": "feat/parser",
  "journalSeq": 412,
  "files": [
    { "path": "src/parser.ts", "status": "modified", "sha256": "e3b0c4…", "mode": 420, "size": 18123 },
    { "path": "docs/old.md", "status": "deleted" },
    { "path": "link-to-config", "status": "untracked", "linkTarget": "../shared/config", "mode": 414 }
  ]
}
```

## Capture rules (writer specification)

1. Enumerate changes with `git status --porcelain=v1 -z --untracked-files=all` (`statusEntries`, `src/git.ts:109-122`) — captures modified/added/deleted/untracked/renamed relative to `head`. Untracked files outside git's view (honoured `.gitignore` unless the caller expands scope) are a stated limitation: ignored build output is not checkpointed.
2. For each entry: `lstat` the path. Symlink → record `linkTarget` (readlink, never target content), no blob. Regular file → stream-hash SHA-256, write bytes to `blobs/<sha256>` (skip write if that blob already exists *in this checkpoint* — intra-checkpoint dedup). Deleted → no `sha256`, no blob.
3. Record `mode` from `lstat`. Reject paths escaping the repo root; normalise to forward slashes.
4. Write blobs first, fsync each; then write `manifest.json` atomically (temp file in same dir + rename + fsync file/dir); then append the `CHECKPOINT` record to the journal. Order matters: a crash mid-capture leaves an orphan directory/blob set (harmless, GC-able) but **no journal record**, so no half-checkpoint is ever considered complete. This mirrors the intent-before-effect discipline of the journal.
5. `parentId` = previous completed checkpoint for the task (tracked via journal `CHECKPOINT` records), `journalSeq` = `Journal.lastSeq()` at the moment the manifest is sealed.

Deliberate differences from prior art: no monolithic patch BLOB (worktree-ledger `continuity/store.py` — all-or-nothing, no per-file diagnosis, no dedup); no by-path file copies (Hyperion-Delta `pure-manifest-strategy.ts:247-249` — same bytes re-copied per checkpoint, no content hash); not dependent on git refs/objects remaining reachable (rewind — elegant, but couples restore to harness-managed refs).

## Lineage

`parentId` forms a linked list per task/session chain. It supports: "restore to checkpoint X, then continue" (new checkpoints parent to X), drift computation (last checkpoint = head of chain via journal), and future branch/merge experiments. v1 does **not** implement checkpoint branching/merging semantics — lineage is metadata + restore targeting, following Hyperion-Delta's honest framing of its DAG as attempt metadata, not history (cf. `LIMITATIONS.md` §1), except ours is durable on disk.

## Integrity verification

Before any restore, and again after writing files:

1. **Manifest ↔ blobs:** for every `FileEntry` with `sha256`: blob `blobs/<sha256>` exists, its byte length equals `size` (if present), and `sha256(blob) === sha256`. Missing/corrupt blob → that path listed in `RecoveryReport.hashMismatches`, restore of that checkpoint refused (or partial-restore only with explicit caller opt-in — v1 default: refuse).
2. **Manifest ↔ journal:** `journalSeq` ≤ journal `lastSeq()` after chain verification; a `CHECKPOINT` record for this `id` exists. A manifest with no journal record is an orphan from a crashed capture — never a restore target.
3. **Post-restore:** every restored regular file is re-hashed and compared to `sha256` (+ `mode` where the platform honours it); symlinks re-checked by `linkTarget`; deletions confirmed absent. Mismatches → `verified:false`, named in `hashMismatches`, `stateRestored` stays false.
4. **Deleted/renamed handling:** `deleted` entries delete the path on in-place restore (and are simply absent in worktree mode, since the worktree starts at `head`); `renamed` = remove `from`, write `path` from blob.

Restore modes map to `RecoveryReport.mode` (`src/types.ts:79`): `worktree` — `git worktree add` at manifest `head` (`src/git.ts:124-131` already provides the primitive), then apply blobs/links/deletions; `in-place` — apply directly to the live tree. Neither mode merges post-checkpoint human edits in v1; drift is reported first.

## Limitations (stated, not hidden)

- Cross-checkpoint blob dedup and GC/pruning are **planned**; until then, identical content in different checkpoints is stored once per checkpoint directory.
- No delta encoding/compression; large binary files cost their full size per checkpoint containing them.
- Files matched by `.gitignore` are excluded by default (build artefacts/JVM caches etc. are assumed re-derivable); callers needing them must relax ignores explicitly.
- Submodules, sparse-checkout edge cases, and executable-bit fidelity on filesystems without modes (some Windows setups) are best-effort via `mode` — recorded when available, not guaranteed.
- Manifests are plain JSON: integrity comes from blob hashes + the journal hash chain, not from signing manifests.
