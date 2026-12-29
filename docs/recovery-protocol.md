# Recovery Protocol

Semantics for classes A/B/C, IN_DOUBT, reconciliation, and what recovery does and does not guarantee. Types are from `src/types.ts`; journal mechanics from `src/journal.ts` (implemented). Recovery/check/reconcile *engines* are **planned** — this document is their specification; nothing here should be read as shipped behaviour beyond the journal core.

## Operation classes

Every operation is journalled as INTENT *before* it executes (`Journal.beginOp`, fsync before return — `src/journal.ts:118-125`). The caller declares the class; there is no heuristic guessing (contra Nexus's method-name-prefix idempotency detection).

| Class | Meaning (`src/types.ts:1-4`) | Examples | On crash with INTENT but no RESULT |
|---|---|---|---|
| **A** | Local, reversible | file edit, build artifact | **May replay idempotently** by the caller if it has an `idempotencyKey`/`inputDigest` and its effect is deterministic/re-derivable from the checkpoint. Recovery restores checkpoint state first; the caller decides replay. |
| **B** | Compensatable | staged changes, config edits, workspace mods | **Compensate before any retry.** The compensation action is caller-supplied (the journal records intent/outcome only); recovery surfaces the pending B op and must not proceed as if it never happened. (Protocol shape follows the class-B concept in prior art, e.g. rewind's `effects.py` — implemented independently; no code reused, that repo has no licence.) |
| **C** | External / irreversible | DB write, `git push`, publish, deploy, external API call | **IN_DOUBT. Never auto-retried. Not by recovery, not by the index, not ever.** Requires reconciliation (below) before the operation may be considered settled. |

Lifecycle records: `INTENT → (EFFECT) → (ACK for C) → RESULT`, or `→ RECONCILE(outcome)` after uncertainty (`src/types.ts:5-7`, `src/journal.ts:126-139`). `ACK` carries the external system's durable receipt (`externalId`, redacted `receipt`); for class C, no ACK = no evidence the outside world agreed.

## IN_DOUBT rules

Derived state, computed by `pendingOps()` (`src/journal.ts:144-170`), never stored authoritatively:

1. An op is **pending** if it has an INTENT and no RESULT and no RECONCILE.
2. A pending **class-C op without an ACK is `in-doubt`** (`status:"in-doubt"`): the effect may or may not have happened externally. This is precisely the crash window "request sent, ack/result not yet fsynced" — the dangerous case.
3. Pending A/B ops remain `status:"pending"` (handled per class table above); only C is escalated to in-doubt by absence of ACK.
4. A RESULT settles an op. A RECONCILE with outcome `confirmed` or `not-executed` settles it as reconciled. A RECONCILE with outcome `in-doubt` records that reconciliation was *attempted and inconclusive* — the op **remains in-doubt** and must stay visible to the operator.

> **Known contract tension (must handle in the recovery layer):** current `pendingOps()` treats *any* RECONCILE as settled (`src/journal.ts:156-164`), including `outcome:"in-doubt"`. Until that is tightened, recovery/check code must additionally scan raw records for `RECONCILE(in-doubt)` and re-surface those ops as `inDoubtOps` — never let an inconclusive reconciliation silently clear an external effect. Flagged here so it isn't lost; fixing `pendingOps()` semantics is preferable when the recovery layer lands.

## Reconciliation (class C)

Reconciliation answers one question with an external source of truth: *did operation X (idempotencyKey K) actually take effect?*

- **Who:** the caller or an operator, via a caller-supplied read-only lookup keyed by `idempotencyKey`/`externalId` (planned adapters: HTTP GET-by-key against the service, `git ls-remote` for a push ref, a DB probe by external id). AgentResilience ships **no built-in transport** in v1.
- **How:** `Journal.reconcile(opId, …, outcome)` appends `RECONCILE` with `outcome ∈ {confirmed, not-executed, in-doubt}` (`src/journal.ts:137-139`). The lookup itself must be read-only; reconciliation code must never send the original effect as part of "checking".
- **Effects:** `confirmed` → settled; proceed from checkpoint state, do not re-execute. `not-executed` → settled as never-applied; the caller may now deliberately re-issue *as a new, conscious decision* (new INTENT). `in-doubt` → still in-doubt; escalate to a human; recovery reports it in `RecoveryReport.inDoubtOps` and in `ConsistencyReport.inDoubt`.
- **If the external service is unreachable:** outcome stays in-doubt. Unreachability is not evidence of non-execution.

## Crash detection (suspected, planned engine)

A session is *suspected* crashed when `SESSION_START` has no matching `SESSION_END` and any of: pending ops exist, journal reports `tornTail`, or the live tree drifts from the last checkpoint manifest. `ConsistencyReport.verdict` (`src/types.ts:74`):

- `consistent` — journal verifies, no pending/in-doubt ops, no drift.
- `drifted` — journal verifies, but files differ from last checkpoint (`drift[]`: modified-since-checkpoint | missing | new).
- `in-doubt` — at least one in-doubt (class-C-unacked or inconclusively reconciled) op.
- `corrupt` — journal fails verification before the tail (see below); recovery is refused.

Limits, stated plainly: without the planned PID/host lockfile+heartbeat, a *still-running* session is indistinguishable from a crashed one; detection is a heuristic verdict for the operator, and recovery must re-check for a live owner before restoring in place. Frozen priors: rewind requires explicit resume; Hyperion-Delta infers from a best-effort journal file's existence. We do neither silently.

## Torn tail & corruption during recovery

- **Torn tail** (implemented in `Journal.load`, `src/journal.ts:66-85`): final line unparseable or missing trailing newline → `tornTail=true`, load stops at last good record. This is the expected signature of a crash mid-append. Recovery reports it; **before appending again, the torn tail must be truncated/repaired explicitly** (current `append()` does not truncate — appending after torn bytes would corrupt the next record's line). Repair = truncate file to end of last verified record, fsync file+dir, then append a `RECOVERY` record noting the repair. **[Repair step: planned]**
- **Mid-journal corruption:** unparseable line, seq gap, or hash-chain break at any non-final record → `JournalCorruptionError`, verdict `corrupt`, **no restore against unverified history**. Earlier records are authoritative; a break invalidates trust in everything after it. Recovery must not "skip and continue" (the Nexus WAL replay behaviour we reject).

## Recovery procedure (specified; engine planned)

1. Load + verify journal (chain, seq). On `corrupt` → stop, report, offer export/forensics only.
2. Handle torn tail per above; append `RECOVERY` (session/task/checkpoint chosen).
3. Compute pending/in-doubt ops. Surface all in-doubt C ops to the operator *before* restoring files.
4. Select target checkpoint (default: last completed; verify its manifest + blob hashes — checkpoint-format.md). If verification fails → stop, report `hashMismatches`, do not write.
5. Restore per `RecoveryReport.mode` (`worktree`: detached worktree at manifest `head` + blobs applied; `in-place`: write manifest files into the live tree). Drifted human edits are reported, not merged (v1 non-goal).
6. Re-hash restored files; set `verified`, `stateRestored` accordingly. `taskComplete` stays `"unknown"` until the caller's own verification re-runs and passes (see Verification).
7. Operator/caller reconciles each in-doubt C op (above). Only then may work resume.

## Verification semantics

Three independent axes (`src/types.ts:81-84`), never collapsed into one status:

- `verified` / `hashMismatches[]` — restored bytes match manifest SHA-256s. (Hash equality proves *state*, nothing about the task.)
- `stateRestored` — journal verifies and the tree is consistent with the chosen checkpoint.
- `taskComplete: unknown|verified|failed` — whether the *task's goal* is met. Default after crash recovery: **`"unknown"`**, even when restore is perfect. Only re-executing the task's own checks (tests/build/evidence supplied by the caller against the restored tree) may set `"verified"`/`"failed"`. Pre-crash evidence must not be inherited as proof — it may be shown as history, labelled as such.

## Guarantees

- INTENT fsynced before execution ⇒ any executed op has a durable record (given the caller uses `beginOp` and honours the ordering; the journal cannot police callers who skip it).
- Class-C ops are never auto-retried by recovery; uncertain C ops are always surfaced as in-doubt until an external/operator outcome settles them.
- Journal tampering/reordering and mid-file corruption are detected (hash chain + seq) and refuse recovery.
- Checkpoint restore is byte-verified against the manifest before `stateRestored` can be true.
- Torn tails are detected and reported, never silently dropped or silently appended over.

## Non-guarantees (explicit)

- No guarantee that a class-C operation *didn't* happen — IN_DOUBT means unknown, and remains unknown until reconciliation.
- No transactional atomicity across journal + filesystem + external systems (no 2PC); a crash can leave file effects without RESULT (class A/B handling exists for this).
- No detection of a crash that occurs *before* INTENT is fsynced for an op the caller executed without journaling — garbage in, no record.
- No merging of human edits made after the checkpoint; no recovery from a `corrupt` journal; no multi-host/multi-writer safety in v1.
- `fsync` guarantees assume a filesystem/hardware that honours it; `taskComplete` is never inferred from `stateRestored`.
