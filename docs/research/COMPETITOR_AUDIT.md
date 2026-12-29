# Competitor Audit

Scope: code actually cloned under `/tmp/ar-research/{rewind,worktree-ledger,agent-crystallize,Hyperion-Delta,Nexus}` (inspected 2026-12-30), not README claims alone. Line refs are to those clones. License verdicts are summarised here and detailed in [LICENSE_REVIEW.md](./LICENSE_REVIEW.md). **No code from worktree-ledger, rewind, or Nexus may be reused** (no licence / AGPL-3.0 respectively); Hyperion-Delta (MIT) and agent-crystallize (Apache-2.0) code is reusable only with their notices — AgentResilience currently reuses none of it (clean-room `src/`).

## 1. rewind (Python)

Evidence: `rewind/journal.py`, `rewind/runner.py`, `rewind/restore.py`, `rewind/outbox.py`, `rewind/effects.py`, `tests/{test_outbox,test_journal,test_effect_grades,test_kill9}.py` (8 test files).

- **Journal:** append-only JSONL, `seq`+`ts`, flush+`fsync` per record (`journal.py:62-77`); dir fsynced on creation (`:16-40`). **No hash chain** — a silently edited or reordered middle record is undetectable. Torn final line tolerated by `_read_lenient` (`:42-60`: last-line `JSONDecodeError` → `break`, **silently dropped, no flag surfaced**); earlier corruption re-raised.
- **Lifecycle:** `intent -> effect -> result -> checkpoint`, intent fsynced before any file touched (`runner.py:1-11,216-230`); checkpoint ref `refs/rewind/<task>/<step>` written before `CHECKPOINT` record (`:320-366`). `state.json` is a lagging mirror rebuilt from journal on resume (`_sync_state_from_journal`, `:521-541`) — ref is authority.
- **Class A/B/C (the strongest competitor design):** A = deterministic file step, idempotent replay (`runner.py:220-227`). B = `effects.execute_compensatable` — intent, apply, result; recovery must *compensate before retry* (`effects.py:10-62`). C = `outbox.OutboxClient.execute` — INTENT fsynced before POST, RESULT `kind=ack`, EFFECT `phase=acknowledged` (`outbox.py:68-116`); `crash_after_ack` SIGKILLs in the dangerous window (`:92-95`).
- **IN_DOUBT / reconciliation:** `unresolved_external_effects()` = class-C intents with no RESULT (`journal.py:103-108`); `recover_external_effects` does a **read-only GET lookup by idempotency key, never re-POSTs** (`outbox.py:127-198`, asserted in `tests/test_outbox.py:56-83`). Limit: **localhost-only fixture server** (`validate_local_url`, `outbox.py:32-36`; real external services, git push, DB writes are out of scope/unimplemented).
- **Restore:** three-way content matrix over immutable git trees (base / agent-intended / live), identity = git blob OID (`restore.py:130-316`); external/human wins true conflicts, agent version pinned to `refs/rewind/conflicts/...` (`:324-355`); terminal states `RESUMED|RESUMED_MERGED|BLOCKED_ON_CONFLICT|IN_DOUBT` (`:20-25`). This is a *merge-on-resume* model, not restore-to-checkpoint.
- **Crash testing:** real SIGKILL injection (`runner.py:451-465`, `killtest.py`, `tests/test_kill9.py`) — the most credible crash evidence in the set, but for its own scripted task harness only.

Weaknesses vs AgentResilience: no hash chain/tamper evidence; torn tail silent; no content-addressed blob store (depends entirely on git object store + refs); localhost-only class-C; Python demo harness, not an embeddable library for arbitrary agents.

## 2. worktree-ledger (Python)

Evidence: `continuity/store.py`, `continuity/workspace.py`, `continuity/publish.py`, `tests/test_continuity.py`. README itself: "The repository currently has no published license."

- **Authority:** a single **SQLite DB is the source of truth** (`store.py:16-36`): `task`, `checkpoint(patch BLOB, digest)`, `evidence(exit_code, output_hash)`, `operation(endpoint,payload,status,receipt)`. Tokens hashed (`owner_hash`/`recovery_hash`, `:39-40,89-97`); ownership fencing via generation counter + `BEGIN IMMEDIATE` (`:60-132,192-254`).
- **Checkpoint:** private temp git index over HEAD + selected files only, `--binary` patch stored as one BLOB; `digest = sha256(base + NUL + patch)` (`workspace.py:28-61`). Submodules explicitly rejected (`:50-51`).
- **Restore:** `git worktree add --detach` + `git apply` into a *new* worktree, fingerprint re-verified before ownership transfer; any failure force-removes the worktree (`store.py:214-238`, `workspace.py:64-73`). Prepared-worktree takeover also supported (`:206-213`). Strong worktree-restore story — but whole-patch, no incremental/content-addressed blobs, and restore target is always a fresh linked worktree.
- **Verification:** `evidence` rows bind `exit_code`+`output_hash` to a checkpoint digest; `inspect()` compares live `fingerprint` to the snapshot digest (`:168-190`). Publishing is gated on passing evidence for the current digest (`publish.py:62-84`). However takeover only re-checks the fingerprint, not that evidence still passes *now*.
- **External ops:** `operation` table reserves the row *before* send (`publish.py:78-84`); `settle()` GETs by operation id, retries the PUT **only if the provider proves absence** (`:87-114`, statuses `reserved|confirmed|unknown|absent`; uncertain → `unknown`, never blind retry). Limit: loopback HTTP fixture endpoint only (`endpoint_url`, `:16-23`); SQLite write lock serialises senders (author notes the race itself, `:88-89`).
- **No journal:** crash mid-`checkpoint()` between patch capture and INSERT loses that checkpoint; there is no append-only log, no torn-tail concept, no hash chain over history (SQLite `foreign_keys` only).

## 3. agent-crystallize (TypeScript)

Evidence: `src/index.ts` (2,772 lines, monolith), `src/lifecycle.ts`, `docs/crystal-format.md`, 3 test files. Apache-2.0 (`LICENSE`, `LICENSING.md`, `package.json:49`).

- **It is a context/memory tool, not a recovery engine.** Writes human-readable Markdown "crystals" to `.agent-crystals/checkpoints/<ts>-<slug>.md` with sections (Current Focus, Decisions, Findings, Tests And Verification, Open Loops, Resume Prompt) plus `manifest.json` separating valid from schema-invalid artifacts (`docs/crystal-format.md`).
- **Durability:** plain `writeFileSync` throughout `src/index.ts` (e.g. `:475,1127,1822`); **no `fsync` anywhere in `src/`** (grep: zero hits) and no atomic rename on the main artifact path (rename used only for a small state file, `:943-944`). A crash can leave a truncated/garbled crystal that nothing detects as torn — validity is schema-level, post hoc.
- **No file checkpointing/restore at all:** it records *that* files changed (`Artifacts Changed` section) but stores no blobs, patches, or content hashes of file contents (its `fingerprint()` in `lifecycle.ts` hashes a crystal file itself for annotation refs). No crash detection, no op journal, no classes A/B/C.
- **Lifecycle annotations** (`.agent-crystals/annotations/*.json`, hash-verified refs, spinlock file) are the closest thing to a log (`lifecycle.ts:14-97`) — advisory, invalid events silently become `issues` strings.

Value to us: the *idea* that recovery needs a human-readable resume prompt/notes (`note` on our manifest, `RecoveryReport.notes`) — implemented independently.

## 4. Hyperion-Delta (TypeScript)

Evidence: `src/internal/{pure-manifest-strategy,attempt-journal,checkpoint-store,reconciliation-engine,storage-factory,posix-link-strategy,ntfs-link-strategy,tmpfs-dirty-set-strategy,hot-dirty-buffer-strategy,rollback-engine}.ts`, `src/workspace.ts`, 26 test files. MIT (`LICENSE`, `package.json:5`).

- **Model:** in-process dirty-set rollback, not durable history. `CheckpointStore` is an in-memory `Map` (`checkpoint-store.ts:47-99`); `Checkpoint {id,parentId,branchId,agentId,baseline:StateManifest,dirty}` (`src/types.ts:100-113`). Baseline = git index entries + stat ledger (`:78-85`); reconcile diffs manifests and heuristically pairs renames by stat signature (`reconciliation-engine.ts:1-160`).
- **Storage strategies** (`storage-factory.ts`, `types.ts:3`): `tmpfs` (RAM, non-durable), `posix-link`/`ntfs-link` (hard-link backups, then re-materialise workspace file), `pure-manifest` (full file copies under `<namespace>/files/<path>`, `pure-manifest-strategy.ts:166-181,247-249` — note: **copies by path, not content-addressed; same content in N checkpoints = N copies**), optionally fronted by a bounded in-memory `HotDirtyBuffer`. Restore = temp file + atomic rename (`:191-206`).
- **Attempt journal:** per-checkpoint `journal.json` + `backups.json`, written via temp+rename (`attempt-journal.ts:111-186`) — but **best-effort**: `writeBestEffort` swallows all errors ("must not mask primary SDK behavior", `:139-145`), and there is **no `fsync` in `src/` at all**. Journal stores metadata only, no file contents, no hash chain; `recover()` reports `canRehydrate:false` with a reason when backups are volatile/missing (`:364-409`) — honest, but means a crash can silently degrade to metadata-only.
- **Explicit non-goals** (`LIMITATIONS.md` §1): no permanent history, no merging, no push, not a VCS; Git remains authority. Rollback rejects branch-merge conflicts rather than resolving them (`workspace.ts:549-579`).
- No external-effect/op classes, no IN_DOUBT semantics, no crash detection beyond "journal file exists on next start".

MIT means its *code* is legally reusable with notice; we nevertheless implement our own content-addressed blob store because Hyperion's path-copy/link strategies do not meet our integrity story (see TECHNICAL_DIFFERENTIATION.md).

## 5. Nexus (TypeScript monorepo, AGPL-3.0)

Evidence: `apps/runner/src/agent-task/action-ledger.ts`, `action-ledger-wal.ts`, `package.json:5` `"AGPL-3.0-only"`, root `LICENSE` (AGPLv3 full text), 241 test files repo-wide (the WAL/ledger itself has thin direct coverage).

- **Action ledger + WAL:** every agent action gets a `DurableActionLedgerEntry` with idempotency key, status machine `PLANNED→PREPARED→STARTED→EXECUTED→OBSERVED→VERIFYING→VERIFIED→COMMITTED` plus `UNKNOWN|RETRY_UNSAFE|ROLLED_BACK` terminal-ish states (`action-ledger-wal.ts:6-47`). WAL append: monotonic per-task `sequence`, `sha256(seq:payloadHash)` checksum, `writeSync`+`fsyncSync` (`:135-172`); snapshot JSON every N events, WAL replayed on top (`action-ledger.ts:loadTaskLedger`).
- **Recovery semantics are genuinely good:** uncertain actions become `UNKNOWN` with `safeToRetry=false`; non-idempotent re-execution of a `RETRY_UNSAFE` entry is refused (`action-ledger.ts:435,560-564,792-798`); idempotency is *guessed from method-name prefixes* (`isMethodIdempotent`, `:170-200`) — a heuristic we must not copy, since misclassification causes duplicate external effects.
- **WAL weaknesses (code-visible):** checksum covers `seq:payloadHash` only — **no `prevHash` chain**, so rewriting history with recomputed checksums is undetectable; `replay()` **swallows every parse/checksum error** (`catch { // Ignore corrupted or partially written trailing line }`, `:226-238`) — corruption anywhere, not just the tail, is silently skipped; WALs >5 MB are truncated to a 1 MB tail and then **wiped** (`:189-235,243-256`), i.e. history is explicitly expendable; snapshot load failure only logs a warning (`action-ledger.ts`).
- Scope is a full execution bridge (desktop, MCP, computer-use, Cloudflare relay) — the ledger is one subsystem, Windows/DPAPI-centric, and there is no git-checkpoint/blob story comparable to ours.
- **AGPL-3.0-only: code reuse is incompatible with AgentResilience's MIT licence.** Concepts may inform a clean-room design; no snippets, structure, or identifiers may be copied. See LICENSE_REVIEW.md.

## Cross-cutting summary

| Capability | rewind | worktree-ledger | crystallize | Hyperion-Delta | Nexus | AgentResilience |
|---|---|---|---|---|---|---|
| Durable op journal | ✅ fsync JSONL | ❌ (SQLite rows) | ❌ markdown | ⚠️ best-effort JSON, no fsync | ✅ fsync WAL | ✅ fsync, hash-chained (`src/journal.ts`, implemented) |
| Tamper/corruption evidence | ❌ seq only | ❌ SQLite | ❌ | ❌ | ⚠️ per-record checksum, no chain, errors swallowed | ✅ `prevHash` chain; mid-file corruption = hard error |
| Torn-tail handling | ⚠️ silent drop | n/a | ❌ undetected | ⚠️ JSON parse fail → skip | ⚠️ any bad line skipped | ✅ explicit `tornTail` flag, never silent |
| Class A/B/C + never-retry-C | ✅ (localhost fixture) | ⚠️ external ops only | ❌ | ❌ | ⚠️ UNKNOWN/RETRY_UNSAFE, prefix heuristic | ✅ classes on every INTENT; policy in recovery-protocol.md |
| Checkpoint content | git trees/refs | binary patch BLOB | none | path copies / links / tmpfs | none (actions only) | content-addressed sha256 blobs (planned) |
| Worktree restore | merge-on-resume in place | ✅ fresh worktree + verify | ❌ | in-place rollback | ❌ | ✅ worktree or in-place modes (planned) |
| State-restored vs task-complete | merged into one status | evidence rows, not re-run | prose only | ❌ | VERIFIED distinct, but tangled | ✅ separate fields in `RecoveryReport` |
| Licence allows MIT reuse | ❌ none | ❌ none | ✅ Apache-2.0 | ✅ MIT | ❌ AGPL-3.0 | — |

