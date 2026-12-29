# Agent integrations

How coding agents (Claude Code, OpenCode, Codex, Cursor) connect to the
AgentResilience journal + checkpoint core — and, just as importantly, what
each adapter does **not** claim.

## Architecture

```
host agent ──real events only──▶ vendor adapter ──▶ GenericAdapter ──▶ Journal (append-only, fsynced)
                                      │                                   ▲
                                      └─ onCheckpointRequest (optional) ──┘  host captures checkpoint itself
```

- `integrations/generic/adapter.ts` — provider-independent core.
  `AgentAdapter` = `{ name, supported, sessionStart, beforeTool, afterTool, sessionEnd }`.
  It wraps a `Journal` and only translates events it actually receives:
  `sessionStart`/`sessionEnd` append `SESSION_START`/`SESSION_END` records,
  `beforeTool` calls `Journal.beginOp`, `afterTool` calls `recordResult`
  (plus `recordAck` only when the caller supplies a real `externalId`).
  - It never fabricates events, results, acks, or checkpointIds. An
    `afterTool` with no matching pending op returns `null` and journals nothing.
  - Checkpoint *capture* is not in the adapter layer. `requestCheckpoint(ctx)`
    invokes the optional `onCheckpointRequest` host hook and returns whether
    a hook existed; it writes no `CHECKPOINT` record itself, because no
    checkpoint was captured by the adapter.
  - Raw tool inputs/commands are never journaled. Adapters store an
    `inputDigest` (SHA-256 of the input) instead; Bash command text is used
    for classification only.
  - Op-class heuristics (conservative, documented limits):
    shell tools → `B`, or `C` when the command matches push/deploy/publish/
    destroy keywords (`DANGEROUS_COMMAND`); edit-ish tools → `A`; unknown
    tools → `B`. The word "deploy" anywhere in a command — even `echo deploy` —
    classifies `C`. False positives err toward `C` (op surfaces as in-doubt),
    never toward silence.
  - Pre/Post correlation: `toolUseId` when available, otherwise a
    tool+digest key, otherwise (fresh process, loaded journal) the most
    recent matching `Journal.pendingOps()` entry for the session.
  - Graceful degradation: `poll()` returns `{ supported: false, reason }`.
    Filesystem polling is **not** implemented in the adapters: a watcher can
    see files change but cannot attribute tool events, so adapters report
    that honestly instead of inventing events.

- Vendor adapters are thin subclasses/configs of `GenericAdapter` plus a
  payload mapper. They contain no network or LLM calls.

## Compatibility matrix

Status vocabulary: `implemented` = mapping code exists and is unit-exercised
against synthetic payloads · `partial` = some documented surfaces mapped,
coverage incomplete · `fallback-only` = no usable event API, manual path only ·
`untested` = no live run against the real host yet. **No vendor adapter below
is live-verified.** "Live-verified: no" applies to every row until the
verification tasks at the bottom are executed on the user's machines.

| Agent | Integration surface | Status | Live-verified |
|---|---|---|---|
| Generic (any host that calls the methods) | In-process library calls | implemented | n/a (library) |
| Claude Code | `settings.json` hooks: `SessionStart`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SessionEnd` | implemented | **no — untested live** |
| OpenCode | Plugin API hooks (`event`, `tool.execute.before/after`) | untested | **no — experimental** |
| Codex | CLI `notify` + hooks where the installed version supports them | partial | **no — untested live** |
| Cursor | No stable public tool-lifecycle hook API relied upon | fallback-only | **no** (absence itself unverified per-version) |

Per-agent reality:

- **Claude Code** (`integrations/claude-code/adapter.ts`): hooks pass a JSON
  payload on stdin to a command configured in `~/.claude/settings.json`
  (or project `.claude/settings.json`). `claudeHookToJournal(journal, payload)`
  is the pure mapping entry point: `SessionStart`→`SESSION_START`,
  `PreToolUse`→`beginOp` (Edit/Write/MultiEdit/NotebookEdit→A; Bash→B, or C on
  push/deploy-class keywords; read-only tools Read/Grep/Glob/LS/NotebookRead/
  WebFetch/WebSearch are skipped — no op begun), `PostToolUse`→`recordResult`
  (outcome `completed`; `PostToolUseFailure`→`failed`), `SessionEnd`→
  `SESSION_END`. `Stop` is a turn boundary and is ignored. Limits: Claude
  payloads carry no task id, so `taskId` falls back to the session id unless a
  wrapper injects `task_id`/`taskId`; Bash classification sees only the command
  string; hooks run as separate processes, so the correlation map only helps
  in-process and cross-process calls rely on the `pendingOps()` fallback
  (which requires the wrapper to `Journal.load()` first — see the known
  journal-reload blocker below).
- **OpenCode** (`integrations/opencode/adapter.ts`): experimental. Maps plugin
  events `session.created`→start, `session.deleted`→end,
  `tool.execute.before`→begin-op, `tool.execute.after`→result;
  `session.idle` is ignored. Field names (`sessionID`, `callID`, `tool`) follow
  the documented plugin-input shape as understood at writing time and are
  **not confirmed against a live OpenCode**. Because no verified args shape is
  assumed, shell tools classify `B` only — the `C` keyword check is unavailable
  until the live test confirms where the command appears. OpenCode payloads
  have no task concept; `taskId` falls back to session id.
- **Codex** (`integrations/codex/adapter.ts`): partial. `notify` payloads and
  hook-style payloads (`SessionStart`/`PreToolUse`/`PostToolUse`) are mapped
  with the same semantics as Claude Code. `agent-turn-complete` is a turn
  boundary, not a session end, and journals nothing. Which of these surfaces
  exist varies by Codex version; none is claimed verified.
- **Cursor** (`integrations/cursor/adapter.ts`): fallback-only stub.
  `supported === false`; `poll()` returns `{ supported: false, reason }` with
  polling/manual instructions. The inherited methods stay usable when a human
  drives them manually. The claim "no stable public hook API" is unverified
  against any specific installed Cursor version and must be rechecked.

## Fallback that always works: manual checkpointing

Regardless of agent (including Cursor, and any agent with no adapter at all):

1. Capture a checkpoint before the session/step (`Journal.recordCheckpoint`
   once a checkpointId exists from the checkpoint module, or the `ares` CLI
   checkpoint command once that module lands — `package.json` declares the
   `ares` bin, but the CLI itself is outside this adapter layer).
2. Do the work in whatever agent you like.
3. Capture another checkpoint; diff the two. The manifest diff lists exactly
   which files changed, so drift is attributable at file level even with zero
   agent hooks.
4. Check `Journal.pendingOps()`: class-C ops without an ack show as in-doubt
   and must be reconciled by a human/tool asserting the outcome — never
   auto-retried, never assumed.

This path needs no hooks, no plugin, and no vendor cooperation. It detects
*what* changed; it cannot attribute per-tool events, and the adapters never
pretend otherwise.

## Wiring each adapter (5 steps each)

### Generic
1. `const j = new Journal(storeDir); j.load();`
2. `const a = new GenericAdapter(j, { name: "my-host", hooks? })`.
3. On host session start: `a.sessionStart({ sessionId, taskId, agentName, cwd })`.
4. Around each tool call: `beforeTool` → run tool → `afterTool` (pass a real
   `externalId` only for durable class-C acknowledgements).
5. On host session end: `a.sessionEnd(ctx)`; optionally
   `a.requestCheckpoint(ctx)` before risky steps if your host implements the hook.

### Claude Code
1. Write a small hook script: read stdin, parse JSON, `j.load()`, call
   `claudeHookToJournal(j, payload)`, print the JSON Claude expects, exit 0.
2. Register it in `settings.json` for `SessionStart`, `PreToolUse`,
   `PostToolUse`, `PostToolUseFailure`, `SessionEnd`.
3. (Optional) inject `task_id` into the payload in your script for real task ids.
4. Run one real session: read-only tool, one edit, one Bash command.
5. Inspect the journal: `SESSION_START`, INTENTs for edit/Bash only,
   RESULTs after each PostToolUse, `pendingOps()` empty at the end.

### OpenCode
1. Write a plugin module that constructs `OpenCodeAdapter` over a loaded `Journal`.
2. Forward the plugin's `event` hook and `tool.execute.before/after` hook
   arguments to `handlePluginEvent(raw)`.
3. Run one real session end-to-end (create session, run a bash tool, run an edit).
4. Log the raw payloads the plugin actually receives; fix field extraction
   (`sessionID`/`callID`/`tool`, and where Bash args/command live) to match reality.
5. Assert journal order/kinds and that a plugin load failure cannot break OpenCode.

### Codex
1. Decide which surface your Codex version actually has: `notify` config
   and/or hooks config (check `codex --version` + its docs for that version).
2. Point `notify` (or each hook) at a script like Claude's: parse payload,
   `j.load()`, call `codexNotifyToJournal(j, payload)` / `handleHookPayload`.
3. Fire each payload type once (`agent-turn-complete`, session start, one tool).
4. Assert: turn-complete journals nothing; hook payloads journal as documented.
5. If your version has neither surface, drop to manual checkpointing (above).

### Cursor
1. Check your Cursor version's docs/settings for any hook or extension event API.
2. If none exists (expected): accept fallback-only; do not wire fake events.
3. Capture a checkpoint before the session (manual CLI/Journal path).
4. Work in Cursor; capture another checkpoint after.
5. Diff checkpoints / verify consistency; reconcile any class-C action taken
   inside Cursor manually. (`CursorAdapter.poll()` prints these instructions.)

## What a live integration test must prove (per agent)

- **Claude Code:** hook script fires on all five events in a real session with
  the documented payload fields (`hook_event_name`, `tool_name`, `tool_input`,
  `tool_use_id`); journal shows `SESSION_START` → INTENTs → RESULTs in order;
  read-only tools begin no op; Bash with push/deploy keywords → class C and
  stays in-doubt until ack/reconcile (no ack is ever synthesized); a crash
  between PreToolUse and PostToolUse leaves a discoverable pending op;
  cross-process correlation works (separate hook invocations); no raw command
  or secret appears in the journal (digest only); hook stdout/exit code never
  breaks the Claude session.
- **OpenCode:** plugin loads on the installed version; `event` hook really
  delivers `session.created`/`session.deleted`; `tool.execute.before/after`
  inputs really carry the asserted fields (record the actual shape, adjust the
  mapper, then enable Bash→C detection from the real args location); INTENT is
  fsynced before the tool executes (journal seq vs tool side-effect ordering);
  plugin errors do not break OpenCode sessions.
- **Codex:** on the installed version, `notify` and/or hooks demonstrably fire
  with the asserted payload fields; `agent-turn-complete` produces no journal
  record; session/tool payloads map as documented; if a surface is absent in
  that version, the adapter's status for it is downgraded in this doc.
- **Cursor:** current-version docs/settings checked for any tool-lifecycle
  hook/extension API — either a real API is found (then re-scope the adapter
  and re-test like Claude) or its absence is confirmed for that version;
  fallback flow proven: checkpoint→Cursor edits→checkpoint detects all changes.
- **Generic:** in-process unit test over a temp journal: session start/end
  records, begin/result pairing, orphan afterTool returns null and writes
  nothing, `requestCheckpoint` without a hook returns false and writes no
  `CHECKPOINT`, `poll()` reports `supported: false` honestly.

## Known blocker (found while verifying these adapters)

Reloading a journal that contains `beginOp` records currently throws
`JournalCorruptionError: hash mismatch` from `src/journal.ts`: `beginOp`
writes keys with `undefined` values (`idempotencyKey`/`inputDigest`) into the
hashed record, JSON persistence drops them, and the recomputed hash differs
after `load()`. This is a `src/journal.ts` bug (fix belongs in
`canonical()`/`recordHash()` — e.g. skip undefined-valued keys), **not**
worked around in the adapters. Until it is fixed, cross-process hook scripts
that `load()` an existing journal containing INTENTs will fail; in-process use
is unaffected. This blocks Claude Code/Codex live tests above.

## Open verification tasks

1. Fix the journal reload hash bug in `src/journal.ts`; add a reload-after-beginOp test.
2. Claude Code: live-test the hook script per the checklist above; publish the
   script + `settings.json` fragment as a tested example.
3. OpenCode: live-test plugin payload shapes; fix mapper field names; enable
   Bash→C from the real args shape; re-classify status from `untested`.
4. Codex: establish, per installed version, whether `notify`, hooks, or both
   fire; record versions tested here; downgrade/upgrade status accordingly.
5. Cursor: re-check the installed version for any event API; record the
   version(s) checked; keep fallback-only until a real API is proven.
6. Wire `onCheckpointRequest` to the checkpoint-capture module once it lands,
   and re-run the Generic checklist including a real captured checkpointId.
7. Add `test/` suites for the Generic + Claude mappings (synthetic payloads)
   to the repo test script; adapters currently ship without in-repo tests.
