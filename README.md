# AgentResilience

Crash recovery for AI coding agents: a durable intent journal, incremental checkpoints, and transaction-aware recovery — so a killed agent doesn't mean a corrupted repo or a blindly retried irreversible operation.

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=for-the-badge&logo=node.js&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite%20(node%3Asqlite)-003B57?style=for-the-badge&logo=sqlite&logoColor=white)
![Git plumbing](https://img.shields.io/badge/Git%20plumbing-F05032?style=for-the-badge&logo=git&logoColor=white)
![License MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Platform](https://img.shields.io/badge/platform-macOS%20%2F%20Linux-blue)

Zero runtime dependencies — Node.js standard library only (`node:fs`, `node:crypto`, `node:sqlite`, `node:child_process`).

## Quickstart

```bash
git clone https://github.com/vardhan23v/AgentResilience.git
cd AgentResilience
npm install
npm run build
node dist/cli.js init        # or: npm link  →  then use the `ares` bin directly
```

`init` creates the store under `.agentresilience/`, appends a fsynced `SESSION_START` journal record, syncs the SQLite index, and prints your `taskId` / `sessionId` (also saved to `.agentresilience/session.json` for later commands).

### Demo flow

```bash
# 1. Checkpoint before risky work (prints the checkpoint id)
node dist/cli.js checkpoint --note "before risky refactor"

# 2. ... agent edits files, or gets SIGKILLed mid-edit ...

# 3. Inspect drift, pending and in-doubt operations (exit 0 = report, even when drifted)
node dist/cli.js status

# 4. Verify hashes for a checkpoint (optionally also run a check command in the repo)
node dist/cli.js verify --checkpoint <id>
node dist/cli.js verify --checkpoint <id> --cmd "npm test"

# 5. Restore non-destructively into a separate directory…
node dist/cli.js recover --checkpoint <id> --into ../recover-demo

# …or in place, only with explicit --force (refused with exit 3 otherwise)
node dist/cli.js recover --checkpoint <id> --in-place --force
```

Every command prints one pretty-JSON document to stdout (`--json` is implicit); errors go to stderr as JSON with a non-zero exit code. Run `node dist/cli.js help` for full usage.

## Commands

| Command | Purpose |
|---|---|
| `init [--repo <path>]` | Create store + journal, start a session (`task-<rand>` / `sess-<rand>`), persist `.agentresilience/session.json`, sync the SQLite store |
| `checkpoint --note "..."` | Capture a manifest: file hashes, git HEAD/branch, journal position |
| `status [--repo <path>]` | Consistency report — journal health, drift vs last checkpoint, pending / in-doubt ops (exit 2 if corrupt) |
| `journal verify` | Report record count, `tornTail`, corrupt seq |
| `journal tail [-n N]` | Last N journal records (default 10) |
| `recover --checkpoint <id> --into <dir>` | Non-destructive restore into a separate directory |
| `recover --checkpoint <id> --in-place [--files a,b] --force` | In-place restore; **refuses without `--force` (exit 3)** |
| `verify --checkpoint <id> [--cmd "<command>"]` | Verify checkpoint hashes; optionally run a check command (see shell warning below) |
| `op begin --class A\|B\|C --intent "..." --key <idempotency-key>` | Journal INTENT **before** executing (A local · B compensatable · C external/irreversible) |
| `op ack --op <id> --external-id <id> [--receipt "..."]` | Record the durable external ack for a class C op |
| `op complete --op <id> [--outcome "..."]` | Record a RESULT for a finished op |
| `op reconcile --op <id> --outcome confirmed\|not-executed\|in-doubt` | Human assertion after uncertainty — never an automatic retry |
| `checkpoints list` | List checkpoint manifests |
| `checkpoints prune --keep <N>` | Keep the newest N checkpoints |

Session resolution everywhere: `--task` / `--session` flags > `.agentresilience/session.json` > ephemeral generated ids (flagged as `sessionHandoff` in the output; only `init` persists). If an op's original task/session is in the journal, `op ack|complete|reconcile` reuse those ids.

> ⚠️ `verify --cmd` runs the given string through a shell in the repo root. Only pass commands you trust. Hash verification alone never sets `taskComplete: "verified"` — restoration ≠ task completion.

## Recovery guarantees

- **Journal-first.** Every record is a single-line append followed by `fsync` *before* the operation it describes is allowed to proceed. Class C intents are journaled before any external effect.
- **Torn tails are reported, never hidden.** A crash mid-append surfaces as `tornTail: true`. Corruption anywhere else in the hash chain is a hard error — earlier records are authoritative.
- **Checkpoints are content-addressed.** Manifests record per-file SHA-256 hashes, modes, symlink targets, git HEAD and branch, and the journal sequence at capture.
- **Drift is detected, not papered over.** `status` diffs the working tree against the last checkpoint and reports modified / missing / new files.
- **Class C ops are never auto-retried.** An op with INTENT but no ACK/RESULT is `in-doubt`; it stays visible in `status` until a human (or a verifying tool) reconciles it via `op reconcile`. Blind retry can duplicate irreversible effects (double charge, double deploy, double push).
- **In-place recovery is opt-in.** `recover --in-place` requires `--force`; without it the CLI refuses (exit 3) and touches nothing.
- **Secrets are redacted.** Journaled intents/receipts and `--cmd` output are scrubbed before being written or printed.

See [CONTRIBUTING.md → Architecture](CONTRIBUTING.md#architecture) for how the pieces fit together.

## Why it's different

Checkpoint-and-rollback tools restore files; AgentResilience additionally journals *intent before external effects* and reconciles uncertain irreversible operations instead of blind-retrying them — recovery, not just snapshots.

## Status

**v0.1 — foundational milestone.** The journal, checkpoint, recovery, and CLI surface works end-to-end, but this is early infrastructure, not a hardened release. Honest roadmap:

- [ ] Crash-path test hardening (real `SIGKILL` injection modes)
- [ ] Windows support (currently macOS/Linux)
- [ ] Richer reconciliation tooling (provider receipt lookups)
- [ ] Packaging / registry publish

Treat guarantees above as the design contract being hardened toward 1.0, and verify with `status` / `journal verify` before trusting a recovery on important work.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
