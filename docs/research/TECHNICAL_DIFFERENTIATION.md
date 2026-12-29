# Technical Differentiation

Claim discipline: "different" below means *different from the five audited clones as evidenced in their code* (COMPETITOR_AUDIT.md), not different from the whole world. Where a competitor is stronger, we say so. Status tags match FEATURE_GAP_ANALYSIS.md: **implemented** = in `src/` today, **planned** = specified only.

## 1. Hash-chained journal as the single authority

- rewind: JSONL + fsync, but `seq` only (`journal.py:62-77`) — history can be edited undetectably; authority is split journal/`state.json`/git refs.
- Nexus: WAL with per-record `sha256(seq:payloadHash)` (`action-ledger-wal.ts:150-156`) — no `prevHash`, so recomputing checksums after tampering passes; replay swallows all errors (`:226-238`); WAL is truncated/wiped over 5 MB (`:189-235`).
- Hyperion-Delta: "journal" is the last-written JSON snapshot, best-effort, no fsync (`attempt-journal.ts:111-186`).
- worktree-ledger: SQLite rows (no chain); crystallize: Markdown + advisory annotations.

**Us (implemented):** every record carries `prevHash` + `hash = sha256(canonical(record))` over sorted-key canonical JSON (`src/journal.ts:16-25,100-112`); `load()` verifies seq contiguity and chain linkage and throws `JournalCorruptionError` on any mid-file break (`:77-82`). Single `writeSync`+`fsyncSync` per record, dir fsynced on creation (`:91-109`), secrets redacted on write (`:27-40,122,131`). Planned SQLite is a rebuildable index, never an authority (ADR-0001) — losing it is a rebuild, losing the journal is detectable corruption, never silent divergence.

## 2. Explicit torn-tail semantics

rewind drops a torn last line silently (`journal.py:54-59`); Nexus ignores *all* bad lines. **Us (implemented):** torn final line or missing trailing newline → `tornTail=true`, loading stops at the last good record, and `load()` still validates everything before it (`journal.ts:66-85`). Mid-file corruption is a hard error, not a skip. This distinction — *crash-shaped damage (tail) vs tamper/disk-rot-shaped damage (middle)* — is the core of our `ConsistencyReport.journal` (`tornTail`, `corruptAtSeq`, `types.ts:69`).

## 3. Caller-declared effect classes; never-auto-retry-C as a recovery invariant

rewind has the class-C protocol but welded to a localhost fixture (`outbox.py:32-36`); worktree-ledger's settle loop is loopback-only (`publish.py:16-23`); Nexus guesses retry-safety from method-name prefixes (`action-ledger.ts:170-200`) — a false "idempotent" verdict duplicates a real-world effect.

**Us (implemented core, planned adapters):** `OpClass` is declared per-operation by the caller before execution (`types.ts:1-4`, `beginOp` `journal.ts:118-125`), idempotency keys are caller-supplied and stored on the INTENT, and `pendingOps()` derives `in-doubt` = class C + no ACK + no RESULT/RECONCILE (`journal.ts:144-170`). Recovery *policy* (recovery-protocol.md) forbids auto-retry of C outright — reconciliation is a read-only, caller/operator-asserted `RECONCILE` record. We ship no transport: HTTP/DB/git reconcilers are planned caller adapters, which is more general than rewind/ledger's fixture servers and safer than Nexus's prefix heuristic.

## 4. Content-addressed checkpoint blobs + lineage

- worktree-ledger: monolithic binary patch BLOB per checkpoint (`store.py:22-26`), no dedup, tied to one base commit.
- Hyperion-Delta pure-manifest: copies files *by path* per checkpoint (`pure-manifest-strategy.ts:247-249`); link/tmpfs variants trade durability for speed and admit it (`LIMITATIONS.md` §1–2).
- rewind: git objects are content-addressed, but reachable only through its harness/refs and merge-on-resume model.

**Us (planned):** `CheckpointManifest` (`types.ts:40-51`) pins `parentId` lineage, git `head`/`branch`, and `journalSeq` at capture; each `FileEntry` carries `sha256`, `mode`, `size`, symlink `linkTarget` *never followed* (`types.ts:30-38`); bytes live at `checkpoints/<id>/blobs/<sha256>` (checkpoint-format.md). Verification = re-hash blobs and post-restore files against the manifest — Hyperion verifies only that backups are *readable* (`pure-manifest-strategy.ts:252-289`), worktree-ledger hashes the whole patch (all-or-nothing, no per-file diagnosis). Cross-checkpoint blob dedup/GC is planned; until then we state plainly that identical blobs across checkpoints are duplicated.

## 5. Restore that doesn't merge silently, and verification that doesn't lie

rewind merges agent intent into the live tree and calls the result `RESUMED*` (`restore.py:130-316`) — convenient, but it can overwrite/conceal external edits and conflates file state with task success. worktree-ledger always restores into a fresh worktree and re-checks one fingerprint (`store.py:214-224`), presenting pre-crash evidence as current proof.

**Us (planned):** two explicit modes — detached worktree restore, or in-place — with drift *reported* (`ConsistencyReport.drift`, `types.ts:70`), never three-way-merged over in v1. `RecoveryReport` separates `verified`/`hashMismatches` (bytes match manifest), `stateRestored` (journal+tree consistent), and `taskComplete` defaulting to `"unknown"` until the caller's own checks re-run post-restore (`types.ts:81-84`). No competitor separates all three; worktree-ledger's evidence table is the nearest prior art and we deliberately re-execute rather than inherit its evidence.

## 6. Crash *suspicion* as a verdict, not a boolean

Everyone else either requires explicit resume (rewind) or "journal exists" (Hyperion). **Us (planned):** open session + pending ops + torn tail + drift combine into `verdict: consistent|drifted|in-doubt|corrupt` (`types.ts:74`), so a healthy-but-killed session, a drifted tree, and real corruption are three different user-facing answers. Until the planned lock/heartbeat lands we label this *suspected* crash — a still-running agent looks identical to a dead one, and the docs (recovery-protocol.md) say so.

## Where competitors are ahead of us (honest list)

- **rewind** has working SIGKILL crash tests (`tests/test_kill9.py`, `killtest.py`) and a real three-way merge; we have neither yet (crash-test harness planned alongside recovery).
- **worktree-ledger** has ownership fencing (owner/recovery tokens, generation) and prepared-worktree takeover — multi-agent/multi-machine safety we explicitly don't claim in v1 (single-host, single-process assumption).
- **Hyperion-Delta** is faster on the hot path (tmpfs/link strategies, hot buffer) and far more battle-tested around *rollback*; we optimise for durability/integrity, accepting slower capture.
- **Nexus** has a much richer action state machine and ecosystem; we borrow only the "uncertain ⇒ non-retryable" principle, implemented via explicit classes instead of name heuristics.
- **agent-crystallize** has the best human-readable handoff format; our `note` field is a nod, not a rival, in v1.

## One-sentence positioning

AgentResilience is the only one of the five that is simultaneously: hash-chained-journal-authoritative, torn-tail-explicit, class-aware with never-auto-retry-C, content-addressed-checkpointed, and verification-honest (state ≠ task) — accepting, in exchange, that the checkpoint/recovery/index layers are still **planned, not shipped**, while the journal core that makes them trustworthy is implemented.
