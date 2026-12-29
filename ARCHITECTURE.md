# AgentResilience Architecture

Fault-tolerant recovery for AI coding agents: a durable, hash-chained journal of intent/effect/ack records; content-addressed checkpoints of the git worktree; crash suspicion and drift reporting; and recovery that restores *state* without ever auto-retrying irreversible external effects. Design rationale vs the audited prior art is in `docs/research/`; the authoritative-history decision is ADR-0001.

Status legend: **[implemented]** = present in `src/` and read-verified; **[planned]** = specified here/in linked docs, not yet code. Do not cite planned parts as shipped.

## Principles

1. **Journal is truth.** Append-only JSONL, hash-chained, fsynced per record. Everything else (SQLite index, manifests on disk are content but their *provenance* is journalled) is derived or verifiable against it. → ADR-0001.
2. **Intent before effect.** For every operation the caller records INTENT (fsync) *before* touching files or the network. A crash therefore always leaves a discoverable in-doubt intent, never a silent side effect. **[implemented]** `Journal.beginOp` (`src/journal.ts:118-125`).
3. **Class C is never auto-retried.** Uncertain ⇒ `IN_DOUBT` ⇒ read-only reconciliation by caller/operator assertion. → `docs/recovery-protocol.md`.
4. **Restoration ≠ completion.** Restoring bytes is verified against hashes; whether the *task* is complete is a separate verdict, default `"unknown"`.
5. **Corruption is loud, torn tails are labelled.** Mid-journal damage is a hard error; tail damage is flagged, never silently dropped.
6. **No silent merge, no silent overwrite.** External (human) edits made after a checkpoint are reported as drift, not merged over (three-way merge is a non-goal for v1).

## Store layout (`.agentresilience/`, git-ignored)

```
.agentresilience/
  journal.jsonl                     # authority [implemented format]
  store.sqlite                      # rebuildable SQLite projection [implemented]
  checkpoints/
    <checkpointId>/
      manifest.json                 # CheckpointManifest [implemented writer]
      blobs/<sha256>                # content-addressed file bytes [implemented]
```

See `docs/checkpoint-format.md` for the manifest schema and integrity rules.

## Components

| Component | Responsibility | Status |
|---|---|---|
| `src/types.ts` | Shared contracts: `JournalRecord`, `OpClass` A/B/C, `CheckpointManifest`/`FileEntry`, `PendingOp`, `ConsistencyReport`, `RecoveryReport` | **[implemented]** (88 lines) |
| `src/journal.ts` | Append-only hash-chained JSONL: canonical SHA-256 chaining (`prevHash`), single-write+fsync append, torn-tail detection, `JournalCorruptionError` on mid-file damage, secret redaction, op lifecycle (`beginOp`/`recordEffect`/`recordAck`/`recordResult`/`reconcile`), `pendingOps()` IN_DOUBT derivation | **[implemented]** |
| `src/git.ts` | Git plumbing: repo root/HEAD/branch, `status --porcelain=v1 -z` parsing (incl. renames), `worktreeAdd` | **[implemented]** |
| Checkpoint capture | Walk `statusEntries`, hash regular files, preserve symlink metadata, write content-addressed blobs + atomic `manifest.json`, append `CHECKPOINT` record with `journalSeq` + `parentId` lineage | **[implemented]** (`src/checkpoint.ts`) |
| SQLite index | Rebuildable projection of sessions, operations and checkpoints, synchronized from the journal in a transaction; deletable and rebuildable | **[implemented]** (`src/store.ts`, file `store.sqlite`) |
| `status` / consistency | Load and verify journal, compare live tree with the latest checkpoint, classify pending and in-doubt operations → `ConsistencyReport` | **[implemented]** (`analyzeConsistency` in `src/recovery.ts`, CLI `status`) |
| Recovery | Restore to a separate destination or in place with explicit authorization; preflight paths/blobs, quarantine overwritten files, verify restored hashes, and report class-C in-doubt operations without retrying them | **[implemented]** (`src/recovery.ts`) |
| Reconciler adapters | Built-in provider-specific read-only lookups (HTTP-by-idempotency-key, `git ls-remote`, DB probe) | **[planned]**. Manual/operator `op reconcile` recording is implemented in the journal and CLI; automatic external lookup adapters are not. |
| Recovery lock | Exclusive lock around recovery operations, with stale-lock handling | **[implemented]** (`src/security.ts`) |\n| Session heartbeat | Distinguish dead from still-running sessions for definitive crash detection | **[planned]** — until then crash detection is "suspected" |
| CLI (`ares`, per `package.json` bin) | `init`, `checkpoint`, `status`, `journal verify/tail`, `recover`, `verify`, `op begin/ack/complete/reconcile`, `checkpoints list/prune` | **[implemented]** (`src/cli.ts`) |

## Data flow

**Executing an operation**
```
caller ──beginOp(INTENT, class, idemKey)─▶ journal [fsync] ─▶ caller performs effect
      ──recordEffect / recordAck(externalId, receipt)─▶ journal [fsync]
      ──recordResult(outcome)─▶ journal [fsync]
```
Class A (local reversible) may be replayed idempotently; class B (compensatable) must be compensated before retry; class C (external/irreversible) must carry ACK from the external system or it becomes IN_DOUBT. Full semantics: `docs/recovery-protocol.md`.

**Checkpoint**
```
statusEntries() ─▶ for each file: lstat (symlink → linkTarget, no follow) / sha256 ─▶ blobs/<sha256>
manifest.json {id,parentId,head,branch,journalSeq,files[],…} ─▶ journal CHECKPOINT
```

**Crash + recovery**
```
Journal.load() ─▶ chain verify; tornTail? corrupt?
  ├─ corrupt (mid-file) ─▶ STOP: verdict=corrupt, no restore from unverified history
  └─ ok ─▶ pendingOps() ─▶ check: drift vs last manifest + verdict
        ─▶ restore(checkpointId) ─▶ worktree|in-place ─▶ re-hash ─▶ RecoveryReport
             (stateRestored / taskComplete="unknown" / inDoubtOps=[…])
        ─▶ operator/caller reconcile(class-C) ─▶ RECONCILE(outcome) appended
```

## Key types (contract highlights)

- `JournalRecord` — `seq`, `opId`, `taskId`, `sessionId`, `kind` (`INTENT|EFFECT|ACK|RESULT|RECONCILE|CHECKPOINT|SESSION_*|RECOVERY`), optional `opClass`/`idempotencyKey`/`externalId`/`receipt`/`checkpointId`/`inputDigest`, `prevHash`/`hash`. (`src/types.ts:9-26`)
- `CheckpointManifest` — `id`, `parentId` (lineage), `head`, `branch`, `journalSeq`, `files[]`. (`src/types.ts:40-51`)
- `PendingOp.status` — `pending|in-doubt|reconciled`; derived, never stored authoritatively. (`src/types.ts:53-63`)
- `ConsistencyReport.verdict` — `consistent|drifted|in-doubt|corrupt`. (`src/types.ts:74`)
- `RecoveryReport` — `verified`, `hashMismatches`, `stateRestored`, `taskComplete` kept separate. (`src/types.ts:77-88`)

## Non-goals (v1)

Three-way merging of post-crash external edits (rewind-style); replacing git history/refs as the checkpoint store; multi-host/multi-owner fencing (worktree-ledger-style tokens); built-in network transports for reconciliation; GUIs/dashboards; automatic retry of anything class C — ever.

## Assumptions & limits

- Single host, local filesystem with working `fsync` semantics; node ≥22.5 (`package.json` engines).
- Crash detection without a session heartbeat is *suspicion*, not proof. The recovery lock prevents concurrent recovery mutations; it does not establish that an agent process has died.
- Blob GC / cross-checkpoint dedup planned; before that, duplicate content across checkpoints costs duplicate disk.
- Journal records store intents/receipts (redacted), never file contents or full external payloads.
