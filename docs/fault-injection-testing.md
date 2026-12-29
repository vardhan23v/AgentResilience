# Fault-injection testing

Status note (honest): as of this writing there is no `test/` directory in the
repo. Agent5 owns `test/`, so every "planned coverage" cell below names the
file Agent5 is expected to create for that fault; nothing here claims those
tests exist or have passed. Injection recipes are how a test *could* simulate
the fault; expected behavior is what the contracts in `src/types.ts`,
`src/journal.ts`, and `src/recovery.ts` promise. Checkpoint/security-side
behavior (blob capture atomicity, lock staleness) is Agent2/Agent4 territory
and is flagged as such where it matters.

## Invariants under test

- Journal intent is durable (fsynced) before an op executes; a crash therefore
  always leaves enough evidence to classify the op.
- Class-C ops are **never auto-retried**. An uncertain class-C op stays
  `in-doubt` until a human/tool reconciles it via `reconcileOp`
  (confirmed / not-executed / in-doubt).
- Restoring files never proves the original task completed:
  `RecoveryReport.taskComplete` is `"unknown"` on both restore paths.
- `restoreInPlace` refuses to run unless `authorized === true`, holds the
  `recovery` lock for the whole restore, and quarantines every overwritten or
  deleted current file before touching it.
- `restoreToWorktree` refuses a non-empty target and never writes through a
  symlink (link targets are validated as non-empty/NUL-free and recreated as
  links; file parents containing a symlink component are refused).
- A checkpoint never silently beats newer developer edits: `analyzeConsistency`
  reports drift, and the default restore path targets a fresh worktree.

## Fault matrix

| # | Fault point | Injection recipe (for Agent5) | Expected behavior | Planned coverage (Agent5) |
|---|---|---|---|---|
| 1 | Kill before intent | SIGKILL a fixture process after it decides to act but before `beginOp` returns | No INTENT record exists; the op is simply absent from `pendingOps()`. Nothing to reconcile; the task itself is unknown to the journal. | `test/fault-injection.test.ts`; `test/journal.test.ts` |
| 2 | Kill after intent, before effect | SIGKILL after `beginOp` returns, before executing the op | INTENT present, no RESULT. Class A/B: `pending`. Class C without ACK: `in-doubt` (external effect is unknowable). `analyzeConsistency` verdict `in-doubt` for class C. | `test/fault-injection.test.ts`; `test/journal.test.ts` (pendingOps) |
| 3 | Kill during file write | SIGKILL mid-write of a class-A file edit (or write a truncated file directly) | Journal may show EFFECT/RESULT depending on timing, but the file bytes are torn. `analyzeConsistency` reports `modified-since-checkpoint` (sha256 mismatch vs manifest); it does not trust RESULT alone. | `test/fault-injection.test.ts`; `test/recovery.test.ts` (drift) |
| 4 | Kill after write, before RESULT | SIGKILL after the file is fully written, before `recordResult` | Op is still pending (no RESULT), file hashes match the checkpoint if it was captured, so no drift — but the op is left for the caller to settle explicitly. Recovery does not infer completion from file state. | `test/fault-injection.test.ts`; `test/journal.test.ts` |
| 5 | Kill during checkpoint capture | SIGKILL a capture mid-way; or delete/corrupt one blob after capture | Depends on Agent2 capture atomicity (manifest written last / blobs content-addressed). Recovery-side guarantee: `verifyCheckpoint` + re-hashing restored files vs manifest surface the damage as `verified: false` and `hashMismatches` instead of a silent bad restore. Blob-missing is an apply failure, reported per file. | `test/checkpoint.test.ts` (capture atomicity, Agent2); `test/recovery.test.ts` (missing blob) |
| 6 | Kill during recovery | SIGKILL during `restoreToWorktree` apply loop; separately during `restoreInPlace` after some files replaced | Worktree: partial `intoDir` remains, no RECOVERY record was appended yet (it is appended after verification), and re-running refuses the now non-empty dir until a human removes it. In-place: preflight runs before any mutation, originals were quarantined first, and the lock is left for Agent4 stale-lock detection on the next run; `analyzeConsistency` shows the resulting drift. Partial success is visible, never claimed as verified. | `test/fault-injection.test.ts`; `test/recovery.test.ts` |
| 7 | Concurrent edits | Edit a checkpointed file (and add an untracked file) while recovery/analysis runs; run two recoveries at once | Analysis reports `modified-since-checkpoint` / `new` — newer edits win by default because restore-to-worktree is the non-destructive path. In-place recovery is serialized by the `recovery` lock (`acquireLock`, Agent4); the second caller gets lock contention/stale handling from Agent4, not a double restore. Note: parent-dir symlink checks are not a TOCTOU defense against an active concurrent attacker. | `test/recovery.test.ts` (drift); `test/fault-injection.test.ts` (concurrent writers); `test/security.test.ts` (lock, Agent4) |
| 8 | Corrupt journal, mid-file | Flip a byte / break the hash chain in a middle line of `journal.jsonl` | `Journal.load()` throws `JournalCorruptionError` with that seq. `analyzeConsistency` catches it: verdict `corrupt`, `journal.corruptAtSeq` set (records before the break remain). `restoreToWorktree`, `restoreInPlace`, and `reconcileOp` refuse to proceed on a corrupt journal rather than appending to a broken chain. | `test/journal.test.ts`; `test/recovery.test.ts` (corrupt verdict) |
| 9 | Corrupt journal, torn tail | Truncate the last line mid-record (crash during append) | `load()` reports `tornTail: true` with all complete prior records intact; verdict is not `corrupt` for this alone. Known integration risk: `journal.append` (shared code, not edited by Agent3) writes at EOF, so appending a RECOVERY/RECONCILE record onto an untruncated torn line would glue records together — whoever owns truncation (journal owner/orchestrator) must handle it before recovery appends. Flagged for integration, not papered over in `recovery.ts`. | `test/journal.test.ts` (tornTail); `test/fault-injection.test.ts` (append-after-torn-tail, pending journal-owner fix) |
| 10 | Class-C uncertain outcome | Record INTENT for a class-C op (e.g. push/deploy), never ACK/RESULT — the classic "did it actually happen?" | Op is `in-doubt` in `pendingOps()`/`analyzeConsistency().inDoubt`, and its id appears in `RecoveryReport.inDoubtOps` after either restore. Nothing replays it. A human/tool calls `reconcileOp(journal, opId, taskId, sessionId, outcome)`; reconciling a class A/B op or an already-settled op throws. | `test/fault-injection.test.ts`; `test/recovery.test.ts` (reconcileOp guards) |

## Recovery API notes for test authors

- All three recovery entry points except `reconcileOp` are `async`
  (`analyzeConsistency`, `restoreToWorktree`, `restoreInPlace`) because they
  await cross-module helpers that may be sync or async; `await` them in tests.
- `analyzeConsistency` "new" detection compares `git statusEntries` against
  the last manifest only — there is intentionally no full worktree scan, so
  ignored/untracked-by-git paths are a documented blind spot, not a failure.
- `restoreInPlace` reads each blob fully via `atomicWriteFile` (Agent4 API as
  planned); very large blobs are a memory consideration tests may want to note.
- Symlink targets in a manifest are recreated verbatim (only empty/NUL
  targets are rejected): repo-relative-path validation does not apply to link
  targets, which may legitimately be absolute or contain `..`.
- `verifyCheckpoint`'s exact return shape is Agent2's to finalize;
  `recovery.ts` tolerates boolean, void, and `{ok, mismatches[]}`-style
  results, and always additionally re-hashes restored files against the
  manifest itself, so store verification and worktree verification are
  independent checks.
