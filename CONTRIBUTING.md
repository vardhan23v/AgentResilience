# Contributing

## Dev setup

Prerequisites: **Node.js >= 22.5** (required for the built-in `node:sqlite`) and npm.

```bash
npm install        # devDeps only: typescript + @types/node
npm run build      # tsc → dist/
npm run typecheck  # tsc --noEmit
npm test           # build + node --test test/
node dist/cli.js help
```

The published bin is `ares` → `dist/cli.js` (see `package.json`).

## Architecture

| File | Role |
|---|---|
| `src/types.ts` | Shared contracts — journal records, checkpoint manifests, consistency/recovery reports. **Change these first; everything else follows.** |
| `src/journal.ts` | Append-only, hash-chained JSONL journal. One line per record, `writeSync` + `fsyncSync` before `append()` returns. Torn final line ⇒ `tornTail` (reported, never silently dropped); mid-journal corruption ⇒ `JournalCorruptionError`. Also owns op lifecycle (`beginOp` / `recordAck` / `recordResult` / `reconcile`) and secret redaction. |
| `src/checkpoint.ts` | Capture/list/load/verify/prune checkpoints; owns the store directory layout and per-file SHA-256 manifests. |
| `src/recovery.ts` | `analyzeConsistency` (drift + journal health + pending/in-doubt ops), `restoreToWorktree`, `restoreInPlace`. |
| `src/git.ts` | Git plumbing only (repo root discovery, HEAD, branch) — no shelling out to porcelain commands. |
| `src/store.ts` | SQLite index (`node:sqlite`) over the journal. **Derived state**: the journal is the source of truth; the store can always be rebuilt by syncing from it. |
| `src/security.ts` | Secret redaction helpers for anything that might be journaled or printed. |
| `src/cli.ts` | Manual argv parsing; always one pretty-JSON document on stdout, errors as JSON on stderr. Exit codes: `0` ok · `1` error · `2` status-corrupt · `3` in-place recovery refused without `--force`. |

Data lives under `<repoRoot>/.agentresilience/` (`session.json` + store dir), never in the repo's tracked files.

## Design rules

1. **No runtime dependencies without justification.** Zero runtime deps is a feature: Node stdlib only (`node:fs`, `node:crypto`, `node:sqlite`, `node:child_process`). A new dependency needs a written justification in the PR and should be scrutinized — "a few lines" is not a reason.
2. **Journal-first.** Record intent (fsynced) *before* the effect, especially for class C. If it isn't in the journal, it didn't happen — recovery trusts the journal over memory, the store, and the working tree.
3. **Never auto-retry class C.** Class C = external/irreversible (DB write, push, publish, deploy, external API). An INTENT with no ACK is `in-doubt`, not "try again". Reconciliation is an explicit human/tool assertion (`op reconcile`); uncertainty must surface, not be papered over.
4. **Restoration ≠ task completion.** Recovery reports carry `stateRestored` and `taskComplete` separately. Verified state is not proof the original task finished.
5. **Redact secrets.** Anything journaled or printed (intents, receipts, `--cmd` output, errors) goes through redaction. Never log tokens, keys, or credentials.
6. **Refuse destructive defaults.** In-place recovery requires explicit `--force` (CLI exit 3). Prefer non-destructive paths (`--into`) everywhere else.

## Tests

```bash
npm test   # npm run build && node --test test/
```

Crash paths must be tested with **real processes and real `SIGKILL`**, not just mocks: spawn a child that begins an op / appends to the journal, kill it mid-flight, then assert that `load()`/`status` report the torn tail or in-doubt op correctly and that recovery behaves. A mocked fsync proves nothing about durability.

Cover at least: torn tail, mid-journal corruption (hard error with seq), class C INTENT without ACK ⇒ in-doubt, checkpoint verify after tampering, and in-place recovery refusal without authorization.

## PR checklist

- [ ] `npm run build && npm run typecheck && npm test` pass
- [ ] New behavior has a test — crash paths use real `SIGKILL`, not mocks
- [ ] No new runtime dependency (or justification written in the PR)
- [ ] Journal-first preserved: intent fsynced before effect; no auto-retry of class C
- [ ] Contracts in `src/types.ts` updated first if shapes change; callers updated to match
- [ ] README / `ares help` usage updated for any CLI change
- [ ] Secrets still redacted on every new output path
