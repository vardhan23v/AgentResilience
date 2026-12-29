# ADR-0001: Journal is authoritative; SQLite is a rebuildable index

- Status: Accepted (journal implemented; SQLite index planned)
- Date: 2026-12-30
- Deciders: AgentResilience architecture (Agent 1)
- Supersedes: none. Informs: `src/journal.ts`, ARCHITECTURE.md, recovery-protocol.md.

## Context

Recovery needs (a) a durable record of what was *intended*, what *happened*, and what was *acknowledged externally*, surviving SIGKILL/power loss; (b) fast queries ("pending ops", "last checkpoint", "drift"); (c) tamper/corruption evidence. The five audited prior-art clones pick different authorities, each with a visible failure mode:

- **SQLite-as-authority** (worktree-ledger `continuity/store.py:16-36`): task/checkpoint/evidence/operation rows, patch BLOBs inside the DB. Convenient queries, but the DB file *is* the history — corruption or a torn transaction takes the record with it, there is no hash chain over time, and capturing a checkpoint is a read-modify-write that a crash can leave half-applied (latest-pointer updated or not is the only signal).
- **Snapshot+WAL** (Nexus `action-ledger-wal.ts`): JSON snapshot every N events + append-only WAL with per-record checksums. Good bones, but checksums are not chained (`sha256(seq:payloadHash)`, `:150-156`), replay *swallows all corruption* (`:226-238`), and WALs over 5 MB are truncated to a 1 MB tail and wiped (`:189-235`) — history is explicitly expendable, which is unacceptable as the sole record of external effects.
- **In-memory primary + best-effort JSON journal** (Hyperion-Delta `checkpoint-store.ts:47-99`, `attempt-journal.ts:139-145`): fastest, but the durable copy is metadata-only and write failures are swallowed by design.
- **Journal + lagging state file + git refs** (rewind `runner.py:_sync_state_from_journal`): three authorities reconciled by convention; works, but "which wins?" is a permanent source of bugs (their answer: refs/journal over `state.json`).

## Decision

1. **The append-only JSONL journal is the sole source of truth** for operations, sessions, checkpoints, reconciliation, and recovery events. Format and durability are already implemented in `src/journal.ts`: one canonical-JSON record per line, `seq` + `prevHash` hash chain (SHA-256), single `writeSync` + `fsyncSync` before `append()` returns, directory fsync on creation, secret redaction on write. A record is not considered written until `append()` returns — callers must not perform the operation before INTENT returns.
2. **Corruption policy is asymmetric and explicit:** damage confined to the final line (torn tail from a crash mid-append) is reported via `tornTail` and loading stops at the last verified record; any earlier damage (unparseable line, seq gap, hash-chain break) is a hard `JournalCorruptionError` (`src/journal.ts:58-86`). We never silently skip bad records (contra Nexus) and never silently drop a torn tail (contra rewind's `_read_lenient`).
3. **SQLite, when added, is a derived, rebuildable index only.** It may cache projections (pending ops, checkpoint catalogue, drift snapshots) for query speed, but: it must be deletable/regeneratable at any time by replaying the journal from seq 1; no recovery decision may depend on index-only state; schema/content-addressing of blobs lives in checkpoint manifests, not the DB. If its contents disagree with the journal, the journal wins and the index is rebuilt.
4. **Checkpoint blobs are content-addressed and outside the journal/DB.** File bytes live at `.agentresilience/checkpoints/<id>/blobs/<sha256>`; `manifest.json` binds paths→hashes/modes and pins `head`, `parentId` lineage, and `journalSeq` at capture (checkpoint-format.md). The journal records *that* a checkpoint exists (`CHECKPOINT` + `checkpointId`); the manifest makes its contents verifiable. (Chosen over worktree-ledger's BLOB-in-SQLite and Hyperion's by-path copies: per-file hash verification, and checkpoint data survives index loss.)
5. **Recovery never auto-retries class-C operations, regardless of what any index says.** IN_DOUBT derivation is computed from journal records (`pendingOps()`, `src/journal.ts:144-170`); reconciliation requires a caller/operator-asserted `RECONCILE` outcome. No code path in recovery sends, pushes, publishes, or writes externally on the user's behalf.

## Consequences

Positive: one authority to audit; crash behaviour is fully determined by "what got fsynced"; index corruption/loss is operationally boring; tampering with history breaks the hash chain loudly; checkpoint restore can be verified byte-for-byte against the manifest without trusting any DB.

Costs/risks (accepted): JSONL replay is O(n) — index rebuild cost grows with journal size (mitigation: the planned SQLite index for steady-state queries; journal compaction/pruning is future work and must itself be journalled). Hash-chaining makes retroactive edits impossible by design — corrections are new records (e.g. `RECONCILE`), which is the point. Single-writer assumption: concurrent appenders to one journal are unsupported in v1 (single host/process model; a lockfile is planned for crash detection, not for multi-writer safety).

## Alternatives considered

- **SQLite authoritative (worktree-ledger style):** rejected — DB becomes a single point of silent-or-total loss; no append-only tamper evidence; patch BLOBs bloat and couple checkpoint format to DB pages.
- **WAL + snapshot as authority (Nexus style):** rejected as authority (kept only as the *index* pattern): unchained checksums, error-swallowing replay, and deliberate WAL truncation discard exactly the evidence class-C reconciliation needs.
- **Git objects/refs as checkpoint+history store (rewind style):** rejected for v1 — elegant for tracked files, but couples recovery to git object reachability/refs hygiene and offers no place for op intents/acks; we still use git for `head` pinning and worktree restore.
- **Journal-only, no SQLite ever:** viable fallback; SQLite index is planned for query ergonomics. If it never lands, the journal + manifest scan remains correct, just slower.

## Verification

- Journal invariants are unit-testable from `src/journal.ts` alone (chain verification, torn tail at last line only, fsync-before-return contract, IN_DOUBT derivation).
- Once the index exists: delete `index.sqlite`, rebuild by replay, assert identical `pendingOps()`/checkpoint catalogue vs pre-deletion; corrupt the index and assert recovery still follows the journal.
- Crash tests (planned, modelled on rewind's SIGKILL harness *concept*, written independently): kill -9 between INTENT fsync and RESULT for classes A/B/C; assert A replayable, B compensatable-by-caller, C IN_DOUBT and untouched until `RECONCILE`.
