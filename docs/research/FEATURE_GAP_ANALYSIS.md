# Feature Gap Analysis

Question: what does a coding agent actually need to survive a crash, that none of the five audited clones fully provides? Each gap below cites the competitor code that falls short, then states AgentResilience's answer and its *current* status. Honesty rule: **implemented** = verified in `src/journal.ts` / `src/git.ts` / `src/types.ts` in this repo today; **planned** = specified in ARCHITECTURE.md / recovery-protocol.md / checkpoint-format.md but not yet implemented — do not market planned as shipped.

## Gap 1 — Crash detection

- rewind: resume is explicit (`Runner.resume`, `runner.py:121-154`); a *dead* previous run is only inferred from unresolved intents. `state.json` lag is repaired from the journal, but nothing distinguishes "previous process killed" from "previous process still running".
- Hyperion-Delta: crash recovery = "a `journal.json` exists under sessionRoot" (`attempt-journal.ts:188-265`); journals are best-effort writes (`:139-145`), so absence proves nothing.
- worktree-ledger: ownership tokens + generation detect *stale owners*, not crashes (`store.py:74-111`).
- Nexus: `loadAllLedgers()` replays everything at startup (`action-ledger.ts`); no liveness/heartbeat concept.
- crystallize: none.

**AgentResilience (planned):** a session with `SESSION_START` and no `SESSION_END` is *suspected-crashed*, upgraded to evidence by (a) pending ops, (b) journal `tornTail`, (c) workspace drift vs last checkpoint — surfaced as `ConsistencyReport.verdict` (`consistent|drifted|in-doubt|corrupt`, `src/types.ts:65-75`). A still-running-process false positive is possible without a lock/heartbeat; a PID+host lockfile is **planned, not implemented**, and docs must keep calling detection "suspected" until it lands.

## Gap 2 — Torn-tail handling

- rewind `_read_lenient` (`journal.py:42-60`): torn last line silently dropped — the caller cannot tell a crash mid-append from a clean EOF, and the next append continues after the torn bytes.
- Nexus `replay()` (`action-ledger-wal.ts:226-238`): **every** line's errors are swallowed — mid-file corruption and a torn tail are indistinguishable, and both vanish.
- Hyperion-Delta / crystallize: whole-file JSON/Markdown; a torn write surfaces (if at all) as "invalid artifact", losing the entire file's record, not one line (`attempt-journal.ts:346-362` returns `undefined` on any parse error).

**AgentResilience (implemented):** `Journal.load()` (`src/journal.ts:58-86`) — a torn final line (or missing trailing newline) sets `tornTail=true` and stops; unparseable/seq-gap/hash-break anywhere else throws `JournalCorruptionError`. Records are SHA-256 hash-chained over a canonical encoding (`:16-25`), so a torn tail is *detectable and localised*. **Planned:** explicit truncate-and-report repair step before appending again (current `append()` does not truncate a torn tail — recovery code must handle it; see recovery-protocol.md).

## Gap 3 — External-operation reconciliation (class C)

- rewind: correct protocol (intent-before-POST, read-only lookup, never re-POST — `outbox.py:68-198`) but hard-wired to its own localhost fixture server (`validate_local_url`); no generic adapter contract for DB writes, `git push`, deploys, or third-party APIs.
- worktree-ledger: correct reserve-then-settle pattern (`publish.py:62-114`) but loopback-only (`:16-23`) and the authority is a SQLite row a crash can leave mid-transaction (`reserved` forever with no journal evidence of *when* intent became send).
- Nexus: `UNKNOWN`/`RETRY_UNSAFE` + `safeToRetry=false` (`action-ledger.ts:560-564,792-798`) is the right instinct, but retry-safety is guessed from method-name prefixes (`:170-200`) — a misclassified non-idempotent method gets retried.

**AgentResilience (implemented policy core + planned adapters):** every op carries an explicit `opClass` and optional `idempotencyKey` *declared by the caller* (`src/types.ts:1-4,15-17`; `Journal.beginOp`, `src/journal.ts:118-125` — intent fsynced before the caller may execute). `pendingOps()` marks class-C-without-ACK as `in-doubt` (`:144-170`). Reconciliation is a `RECONCILE` record with outcome `confirmed|not-executed|in-doubt` (`:137-139`) written from an **external lookup or operator assertion — recovery never auto-retries class C** (ADR-0001). **Planned/unimplemented:** concrete reconcilers (HTTP lookup by idempotency key, `git ls-remote`, DB probe) as caller-supplied adapters; there is deliberately no built-in transport in the journal layer. Known contract tension flagged in recovery-protocol.md: `pendingOps()` currently treats *any* `RECONCILE` as settled, including `outcome:"in-doubt"` — the recovery layer must surface those from raw records.

## Gap 4 — Worktree restore

- Hyperion-Delta: in-place rollback only, and *rejects* conflicting branch merges instead of resolving (`workspace.ts:549-579`); strategies are volatile/copy-based (path copies, hard links, tmpfs, in-memory hot buffer) — a machine crash can destroy the very backups needed for rollback (`LIMITATIONS.md` §1 admits no permanent history).
- worktree-ledger: excellent fresh-worktree restore (`workspace.py:64-73` + fingerprint check `store.py:221-224`) but monolithic patch BLOB — no incremental checkpoints, no dedup, restore is all-or-nothing against one base commit.
- rewind: restores by *merging* agent intent into the live tree (`restore.py:130-316`) — powerful, but it mutates the user's live worktree and its terminal states conflate "merged fine" with "task finished".

**AgentResilience (planned):** two explicit modes in `RecoveryReport.mode: "worktree" | "in-place"` (`src/types.ts:79`) — detached worktree restore against manifest `head`, or in-place restore of manifest files with per-file SHA-256 verification; drift since checkpoint is reported, never silently merged over (three-way merge with external edits is a **non-goal for v1**, unlike rewind). `src/git.ts` already provides `worktreeAdd` and porcelain `-z` status parsing (`:74-131`); checkpoint capture/restore itself is **not yet implemented**.

## Gap 5 — Verification: state-restoration ≠ task-completion

This is the gap every competitor blurs:

- rewind folds everything into one status (`RESUMED_MERGED` can mean "files merged" — `runner.py:468-488`) and calls the run finished when steps are checkpointed.
- worktree-ledger stores real evidence (`exit_code`, `output_hash` per checkpoint, `store.py:27-31`) but takeover only re-verifies the fingerprint; evidence from *before* the crash is presented as if it verifies the *restored* tree (`:168-190,239-254`).
- Nexus has a distinct `VERIFIED` state (`action-ledger-wal.ts:32-47`) — closest — but verification there is of an action's observation, not a re-run against restored workspace state.
- crystallize records test claims as prose sections; nothing re-executes or hashes them.
- Hyperion-Delta verifies backup *readability* (`pure-manifest-strategy.ts:252-289`), not that restored content matches what was captured (no content hash at all).

**AgentResilience (types implemented, engine planned):** `RecoveryReport` keeps three separate axes — `verified`/`hashMismatches` (bytes on disk match manifest SHA-256s), `stateRestored` (journal + workspace now consistent with the checkpoint), and `taskComplete: "unknown"|"verified"|"failed"` with the explicit comment *"restoration != task completion"* (`src/types.ts:81-84`). Default after any crash recovery is `taskComplete:"unknown"`; only re-running the task's own verification (tests/evidence supplied by the caller, modelled on worktree-ledger's evidence rows but re-executed post-restore) may set `"verified"`. This engine is **planned, not implemented**.

## Gap 6 — Durable, incremental, content-addressed checkpoints

- rewind: git object store (content-addressed already, via git) but only reachable through its refs/harness; no standalone blob store for untracked files outside its snapshot path.
- worktree-ledger: one BLOB patch per checkpoint, re-sent in full on export (`store.py:149-154`); no dedup across checkpoints.
- Hyperion-Delta `pure-manifest`: file *copies by path* (`pure-manifest-strategy.ts:247-249`) — identical content re-copied every checkpoint; link strategies avoid copies but are platform-fragile and non-durable (tmpfs).
- crystallize/Nexus: no workspace checkpointing.

**AgentResilience (planned):** blobs keyed by SHA-256 under `.agentresilience/checkpoints/<id>/blobs/<sha256>` with `manifest.json` per checkpoint (checkpoint-format.md) — dedup *within* a checkpoint by construction; cross-checkpoint dedup/GC is **planned**, and until then identical blobs across checkpoints are duplicated (stated limitation, not hidden).

## Gap 7 — Single authoritative, tamper-evident history

- worktree-ledger: SQLite is authority (fine until the DB is the thing that corrupts; no hash chain, patch BLOBs bloat the DB).
- Nexus: snapshot JSON + WAL, WAL expendable >5 MB, checksums unchained and errors swallowed.
- Hyperion-Delta: in-memory store is primary; on-disk journal is best-effort metadata.
- rewind: journal + `state.json` + git refs, three partially-redundant authorities reconciled by convention (`_sync_state_from_journal`).

**AgentResilience (implemented journal; planned index):** the hash-chained JSONL journal is the *only* authority; SQLite, when it lands, is a rebuildable index derived by replay (ADR-0001). Losing/corrupting the index must be a non-event; corrupting the journal mid-file must be a loud `corrupt` verdict.

## Status summary

| Item | Status |
|---|---|
| Hash-chained fsynced journal, torn-tail flag, corruption error, secret redaction (`src/journal.ts`) | **Implemented** (read-verified) |
| Class A/B/C types, `PendingOp` IN_DOUBT derivation, `RECONCILE` record | **Implemented** (with the `in-doubt` reconcile tension noted above) |
| Git status parsing, worktree add (`src/git.ts`) | **Implemented** (read-verified) |
| Checkpoint capture + blob store + manifest write | Planned — specified, not implemented |
| SQLite index + rebuild-from-journal | Planned — ADR-0001 decision, no code yet |
| Crash detection (`check`/verdict), lockfile/heartbeat | Planned |
| Restore (worktree / in-place), post-restore verification engine | Planned |
| Class-C reconcilers for real services (HTTP/DB/git) | Planned — caller-adapter contract only |
| Three-way merge of external edits (rewind-style) | Non-goal v1 |
| GC/pruning of checkpoints and blobs | Planned |
