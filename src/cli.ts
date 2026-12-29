#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Journal, JournalCorruptionError, redactSecrets } from "./journal.js";
import * as checkpointMod from "./checkpoint.js";
import * as recoveryMod from "./recovery.js";
import * as gitMod from "./git.js";
import * as storeMod from "./store.js";
import type { OpClass } from "./types.js";

// Sibling modules are integrated by the orchestrator; namespace + `any` adapters below
// tolerate minor signature/name drift (e.g. git.repoRoot vs git.findRepoRoot) without
// breaking this CLI. Journal/types are the verified contracts and are imported strictly.
const ckpt: any = checkpointMod;
const recov: any = recoveryMod;
const git: any = gitMod;
const store: any = storeMod;

const CLASS_C_WARNING =
  "Warning: uncertain class C (external/irreversible) operations must NOT be blindly retried — " +
  "verify the external outcome first (receipt / provider query / human assertion). " +
  "Blind retry can duplicate irreversible effects. Ares never auto-retries class C ops.";

const USAGE = `ares — AgentResilience CLI (crash recovery for AI coding agents)

Usage: ares <command> [options]        # all commands print one pretty-JSON document to stdout (--json is implicit)
       ares help                       # this text

Commands:
  init [--repo <path>] [--task <id>] [--session <id>]
      Create the store, append SESSION_START (fsynced journal), persist
      .agentresilience/session.json {taskId, sessionId, repoRoot}, sync the SQLite store.
      Prints taskId/sessionId (generated task-<rand> / sess-<rand> unless flags given).

  checkpoint --note "..." [--task <id>] [--session <id>] [--repo <path>]
      Capture a checkpoint manifest (file hashes + git HEAD/branch + journal position).

  status [--repo <path>]
      Consistency report: journal health, drift vs last checkpoint, pending / in-doubt ops.
      Exit 0 even when drifted (it is a report); exit 2 when the journal is corrupt.

  journal verify
      Load the journal; report record count, tornTail, corrupt seq (null when healthy).
  journal tail [-n <N>]                  Last N journal records (default 10).

  recover --checkpoint <id> --into <dir>
      Restore a checkpoint into a separate directory (non-destructive).
  recover --checkpoint <id> --in-place [--files a,b] --force
      Restore into the working tree. WITHOUT --force this refuses (exit 3).

  verify --checkpoint <id> [--cmd "<command>"]
      Verify checkpoint file hashes. With --cmd, also run that command in the repo root
      and report its pass/fail separately. taskComplete is "verified" only when hashes
      pass AND (no --cmd, or --cmd passes); hash-only verification reports "unknown"
      (restored/verified state is NOT proof the original task completed).
      WARNING: --cmd runs through a shell (shell:true) — only pass commands you trust.

  op begin --class A|B|C --intent "..." --key <idempotency-key> [--task <id>] [--session <id>]
      Journal an INTENT before executing. A=local reversible, B=compensatable,
      C=external/irreversible. --key is required for class C.
  op ack --op <opId> --external-id <id> [--receipt "..."]
      Record the durable external ack for a class C operation.
  op complete --op <opId> [--outcome "..."]
      Record a RESULT for a finished operation.
  op reconcile --op <opId> --outcome confirmed|not-executed|in-doubt [--external-id <id>]
      Human/tool assertion after uncertainty. Uncertain class C ops must NOT be
      blindly retried (see warning in the JSON output).

  checkpoints list
  checkpoints prune --keep <N>

Session resolution: --task/--session flags > .agentresilience/session.json >
ephemeral generated ids (not persisted; noted as "sessionHandoff" in the output).
Only \`init\` generates-and-saves a persisted session.

Exit codes: 0 ok | 1 error (verify failures included) | 2 status: journal corrupt |
3 recover --in-place refused without --force
`;

// ---------------------------------------------------------------- errors / utils
class CliError extends Error {
  constructor(message: string, readonly exitCode = 1, readonly seq?: number) { super(message); }
}
function fail(message: string, exitCode = 1): never { throw new CliError(message, exitCode); }
function errMsg(e: unknown): string { return redactSecrets(e instanceof Error ? e.message : String(e)); }
function genId(prefix: string): string { return `${prefix}-${randomBytes(4).toString("hex")}`; }

// ---------------------------------------------------------------- arg parsing (manual)
const VALUE_FLAGS = new Set([
  "repo", "repo-root", "task", "task-id", "session", "session-id", "note",
  "checkpoint", "id", "into", "files", "cmd", "command", "class", "op-class",
  "intent", "key", "idempotency-key", "idem", "op", "op-id", "external-id",
  "receipt", "outcome", "keep", "n", "last",
]);
interface Parsed { pos: string[]; flags: Map<string, string | boolean> }
function parseArgs(argv: string[]): Parsed {
  const pos: string[] = []; const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else if (VALUE_FLAGS.has(a.slice(2))) {
        const v = argv[++i];
        if (v === undefined) fail(`missing value for ${a}`);
        flags.set(a.slice(2), v);
      } else flags.set(a.slice(2), true);
    } else if (a.startsWith("-") && a.length > 1) {
      if (a === "-h") flags.set("help", true);
      else if (a === "-n") {
        const v = argv[++i];
        if (v === undefined) fail("missing value for -n");
        flags.set("n", v);
      } else if (a.startsWith("-n") && a.length > 2) flags.set("n", a.slice(2));
      else fail(`unknown short flag: ${a}`);
    } else pos.push(a);
  }
  return { pos, flags };
}
function getFlag(p: Parsed, ...names: string[]): string | undefined {
  for (const n of names) {
    const v = p.flags.get(n);
    if (typeof v === "string") return v;
  }
  return undefined;
}
function hasFlag(p: Parsed, ...names: string[]): boolean { return names.some((n) => p.flags.has(n)); }
function requireFlag(p: Parsed, names: string[], label: string): string {
  const v = getFlag(p, ...names);
  if (!v) fail(`missing required ${label}`);
  return v!;
}
function parseNonNegInt(raw: string | undefined, dflt: number, label: string): number {
  if (raw === undefined) return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) fail(`${label} must be a non-negative integer, got "${raw}"`);
  return n!;
}

// ---------------------------------------------------------------- repo / store / session
function findGitRootWalk(dir: string): string | null {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const parent = path.dirname(d);
    if (parent === d) return null;
    d = parent;
  }
}
async function resolveRepoRoot(p: Parsed): Promise<string> {
  const explicit = getFlag(p, "repo", "repo-root") || undefined;
  if (explicit) {
    const resolved = path.resolve(explicit);
    let isDir = false;
    try { isDir = fs.statSync(resolved).isDirectory(); } catch { /* handled below */ }
    if (!isDir) fail(`--repo is not an existing directory: ${resolved}`);
    return resolved;
  }
  const cwd = process.cwd();
  const fn = git.findRepoRoot ?? git.repoRoot ?? git.getRepoRoot ?? git.resolveRepoRoot;
  if (typeof fn === "function") {
    try {
      const r = await fn(cwd);
      if (typeof r === "string" && r) return path.resolve(r);
    } catch { /* fall through to walk-up / cwd */ }
  }
  return findGitRootWalk(cwd) ?? cwd;
}
async function storeDirFor(repoRoot: string): Promise<string> {
  const fn = ckpt.storeDir ?? ckpt.storeDirectory ?? ckpt.getStoreDir;
  if (typeof fn === "function") {
    try {
      const r = await fn(repoRoot);
      if (typeof r === "string" && r) return path.resolve(r);
    } catch { /* fall through */ }
  }
  return path.join(repoRoot, ".agentresilience", "store");
}
function sessionFileFor(repoRoot: string): string {
  return path.join(repoRoot, ".agentresilience", "session.json");
}
function readSessionFile(repoRoot: string): { taskId?: string; sessionId?: string } | null {
  try {
    const v = JSON.parse(fs.readFileSync(sessionFileFor(repoRoot), "utf8")) as Record<string, unknown>;
    const s = (x: unknown) => (typeof x === "string" && x ? x : undefined);
    return { taskId: s(v.taskId), sessionId: s(v.sessionId) };
  } catch { return null; }
}
function persistSession(repoRoot: string, taskId: string, sessionId: string): string {
  const file = sessionFileFor(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ taskId, sessionId, repoRoot }, null, 2) + "\n");
  return file;
}
interface ResolvedSession { taskId: string; sessionId: string; ephemeral: boolean }
function resolveSession(p: Parsed, repoRoot: string): ResolvedSession {
  const file = readSessionFile(repoRoot);
  let taskId = getFlag(p, "task", "task-id") || file?.taskId;
  let sessionId = getFlag(p, "session", "session-id") || file?.sessionId;
  let ephemeral = false;
  if (!taskId) { taskId = genId("task"); ephemeral = true; }
  if (!sessionId) { sessionId = genId("sess"); ephemeral = true; }
  return { taskId: taskId!, sessionId: sessionId!, ephemeral };
}
function ephemeralHandoff(s: ResolvedSession, repoRoot: string): Record<string, unknown> | undefined {
  if (!s.ephemeral) return undefined;
  return {
    taskId: s.taskId, sessionId: s.sessionId, repoRoot, ephemeral: true,
    note: "No persisted session found; these ids are ephemeral and will not be reused by later commands. Run `ares init` to persist a session.",
  };
}
function resolveOpIdentity(p: Parsed, repoRoot: string, journal: Journal, opId: string): ResolvedSession {
  const rec = journal.records.find((r) => r.opId === opId && r.kind === "INTENT")
    ?? journal.records.find((r) => r.opId === opId);
  if (rec) return { taskId: rec.taskId, sessionId: rec.sessionId, ephemeral: false };
  return resolveSession(p, repoRoot);
}
async function openJournal(repoRoot: string): Promise<{ journal: Journal; storeDirPath: string }> {
  const dir = await storeDirFor(repoRoot);
  const journal = new Journal(dir);
  journal.load();
  return { journal, storeDirPath: dir };
}
async function syncStoreBestEffort(dir: string, repoRoot: string, journal: Journal): Promise<{ synced: boolean; error?: string }> {
  if (typeof store.openStore !== "function") return { synced: false, error: "store.openStore unavailable" };
  let handle: any; let opened = false;
  for (const arg of [dir, repoRoot]) {
    try { handle = await store.openStore(arg); opened = true; break; } catch { /* try next convention */ }
  }
  if (!opened) return { synced: false, error: "openStore failed" };
  try {
    if (typeof store.syncFromJournal === "function") await store.syncFromJournal(handle, journal);
    return { synced: true };
  } catch (e) {
    return { synced: false, error: errMsg(e) };
  } finally {
    try { if (typeof store.closeStore === "function") await store.closeStore(handle); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- sibling adapters
function manifestSummary(m: any): Record<string, unknown> {
  if (typeof m === "string") return { id: m };
  if (!m || typeof m !== "object") return { id: String(m) };
  return {
    id: m.id, parentId: m.parentId ?? null, createdAt: m.createdAt ?? null,
    taskId: m.taskId, sessionId: m.sessionId, note: m.note,
    head: m.head ?? null, branch: m.branch ?? null, journalSeq: m.journalSeq,
    fileCount: Array.isArray(m.files) ? m.files.length : undefined,
  };
}
function normalizeManifestList(res: any): any[] {
  if (Array.isArray(res)) return res;
  if (res && Array.isArray(res.checkpoints)) return res.checkpoints;
  if (res && Array.isArray(res.manifests)) return res.manifests;
  if (res && typeof res === "object" && "id" in res) return [res];
  return [];
}
async function captureCheckpoint(repoRoot: string, journal: Journal, opts: { taskId: string; sessionId: string; note: string }): Promise<any> {
  if (typeof ckpt.captureCheckpoint !== "function") fail("checkpoint.captureCheckpoint unavailable");
  return ckpt.captureCheckpoint(repoRoot, journal, opts);
}
async function listCheckpoints(repoRoot: string, journal: Journal): Promise<any[]> {
  if (typeof ckpt.listCheckpoints !== "function") fail("checkpoint.listCheckpoints unavailable");
  const res = ckpt.listCheckpoints.length >= 2
    ? await ckpt.listCheckpoints(repoRoot, journal)
    : await ckpt.listCheckpoints(repoRoot);
  return normalizeManifestList(res);
}
async function verifyCheckpointRaw(repoRoot: string, journal: Journal, id: string): Promise<any> {
  if (typeof ckpt.verifyCheckpoint !== "function") fail("checkpoint.verifyCheckpoint unavailable");
  return ckpt.verifyCheckpoint.length >= 3
    ? await ckpt.verifyCheckpoint(repoRoot, journal, id)
    : await ckpt.verifyCheckpoint(repoRoot, id);
}
async function pruneCheckpoints(repoRoot: string, journal: Journal, keep: number): Promise<any> {
  if (typeof ckpt.pruneCheckpoints !== "function") fail("checkpoint.pruneCheckpoints unavailable");
  return ckpt.pruneCheckpoints.length >= 3
    ? await ckpt.pruneCheckpoints(repoRoot, journal, keep)
    : await ckpt.pruneCheckpoints(repoRoot, keep);
}
function normalizeVerify(v: any): { ok: boolean; mismatches: string[] } {
  if (typeof v === "boolean") return { ok: v, mismatches: [] };
  if (v && typeof v === "object") {
    const raw = v.hashMismatches ?? v.mismatches ?? v.mismatchedFiles ?? v.mismatch ?? [];
    const mismatches: string[] = Array.isArray(raw) ? raw.map((x: any) => (typeof x === "string" ? x : JSON.stringify(x))) : [];
    const okRaw = v.ok ?? v.verified ?? v.valid ?? v.passed ?? v.hashesOk ?? v.stateRestored;
    return { ok: typeof okRaw === "boolean" ? okRaw : mismatches.length === 0, mismatches };
  }
  return { ok: v === undefined || v === null, mismatches: [] };
}
function tailText(s: string, max = 4000): string { return redactSecrets(s).slice(-max); }
// Only reached when the user explicitly passes --cmd. shell:true is required to run a
// free-form command string; documented risk in `ares help` / README. Never used otherwise.
function runVerifyCmd(cmd: string, cwd: string): Record<string, unknown> {
  const res = spawnSync(cmd, { cwd, shell: true, encoding: "utf8" });
  return {
    command: cmd,
    passed: res.status === 0 && !res.error,
    exitCode: res.status,
    signal: res.signal ?? null,
    error: res.error ? errMsg(res.error) : null,
    stdout: tailText(res.stdout ?? ""),
    stderr: tailText(res.stderr ?? ""),
  };
}

// ---------------------------------------------------------------- commands
type CmdResult = { data: Record<string, unknown>; exitCode?: number };

async function cmdInit(p: Parsed): Promise<CmdResult> {
  const repoRoot = await resolveRepoRoot(p);
  const session = resolveSession(p, repoRoot); // ephemeral placeholders replaced below if flags/file absent
  const { journal, storeDirPath } = await openJournal(repoRoot);
  journal.append({
    opId: genId("op"), taskId: session.taskId, sessionId: session.sessionId, kind: "SESSION_START",
  });
  const sessionFile = persistSession(repoRoot, session.taskId, session.sessionId);
  const storeSync = await syncStoreBestEffort(storeDirPath, repoRoot, journal);
  return {
    data: {
      command: "init", ok: true,
      taskId: session.taskId, sessionId: session.sessionId,
      repoRoot, storeDir: storeDirPath, sessionFile,
      journal: { file: journal.file, records: journal.records.length, lastSeq: journal.lastSeq(), tornTail: journal.tornTail },
      storeSynced: storeSync.synced, ...(storeSync.error ? { storeError: storeSync.error } : {}),
      sessionHandoff: { taskId: session.taskId, sessionId: session.sessionId, repoRoot, sessionFile, persisted: true },
    },
  };
}

async function cmdCheckpoint(p: Parsed): Promise<CmdResult> {
  const repoRoot = await resolveRepoRoot(p);
  const session = resolveSession(p, repoRoot);
  const { journal } = await openJournal(repoRoot);
  const note = getFlag(p, "note") ?? "";
  let manifest = await captureCheckpoint(repoRoot, journal, { taskId: session.taskId, sessionId: session.sessionId, note });
  if (!manifest || typeof manifest !== "object" || !("id" in manifest)) {
    const list = await listCheckpoints(repoRoot, journal);
    manifest = typeof manifest === "string" ? { id: manifest } : list[list.length - 1];
  }
  if (!manifest) fail("captureCheckpoint returned no manifest and no checkpoint could be listed afterwards");
  const summary = manifestSummary(manifest);
  const handoff = ephemeralHandoff(session, repoRoot);
  return {
    data: {
      command: "checkpoint", checkpointId: summary.id, id: summary.id,
      manifest: summary, fileCount: summary.fileCount, files: manifest.files ?? [],
      ...(handoff ? { sessionHandoff: handoff } : {}),
    },
  };
}

async function cmdStatus(p: Parsed): Promise<CmdResult> {
  const repoRoot = await resolveRepoRoot(p);
  const dir = await storeDirFor(repoRoot);
  const journal = new Journal(dir);
  try {
    journal.load();
  } catch (e) {
    if (e instanceof JournalCorruptionError) {
      return {
        exitCode: 2,
        data: {
          command: "status", repoRoot, storeDir: dir, verdict: "corrupt", error: errMsg(e),
          journal: { records: journal.records.length, tornTail: journal.tornTail, corruptAtSeq: e.seq },
        },
      };
    }
    throw e;
  }
  if (typeof recov.analyzeConsistency !== "function") fail("recovery.analyzeConsistency unavailable");
  const report = await recov.analyzeConsistency(repoRoot, journal);
  return { data: { command: "status", ...(report ?? {}) }, exitCode: report?.verdict === "corrupt" ? 2 : 0 };
}

async function cmdJournalVerify(p: Parsed): Promise<CmdResult> {
  const repoRoot = await resolveRepoRoot(p);
  const dir = await storeDirFor(repoRoot);
  const journal = new Journal(dir);
  try {
    journal.load();
  } catch (e) {
    if (e instanceof JournalCorruptionError) {
      return {
        exitCode: 1,
        data: {
          command: "journal verify", ok: false, valid: false, repoRoot, storeDir: dir,
          records: journal.records.length, lastSeq: journal.lastSeq(), tornTail: journal.tornTail,
          corruptAtSeq: e.seq, error: errMsg(e),
        },
      };
    }
    throw e;
  }
  return {
    data: {
      command: "journal verify", ok: true, valid: true, repoRoot, storeDir: dir,
      records: journal.records.length, lastSeq: journal.lastSeq(), tornTail: journal.tornTail,
      corruptAtSeq: null, lastHash: journal.records[journal.records.length - 1]?.hash ?? null,
    },
  };
}

async function cmdJournalTail(p: Parsed): Promise<CmdResult> {
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  const n = parseNonNegInt(getFlag(p, "n", "last"), 10, "-n");
  const records = n === 0 ? [] : journal.records.slice(-n);
  return { data: { command: "journal tail", count: records.length, requested: n, records } };
}

async function cmdRecover(p: Parsed): Promise<CmdResult> {
  const id = requireFlag(p, ["checkpoint", "id"], "--checkpoint <id>");
  const into = getFlag(p, "into") || undefined;
  const inPlace = hasFlag(p, "in-place");
  if (into && inPlace) fail("pass only one of --into <dir> or --in-place for recover");
  if (!into && !inPlace) fail("recover requires --into <dir> or --in-place");
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  let report: any;
  if (into) {
    if (typeof recov.restoreToWorktree !== "function") fail("recovery.restoreToWorktree unavailable");
    report = await recov.restoreToWorktree(repoRoot, journal, id, path.resolve(into));
  } else {
    if (!hasFlag(p, "force")) {
      throw new CliError(
        "refusing in-place recovery without --force: --in-place overwrites files in the working tree. " +
        "Re-run with --force to authorize, or use --into <dir> for a non-destructive restore.", 3);
    }
    if (typeof recov.restoreInPlace !== "function") fail("recovery.restoreInPlace unavailable");
    const filesRaw = getFlag(p, "files");
    const files = filesRaw ? filesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    report = await recov.restoreInPlace(repoRoot, journal, id, { files, authorized: true });
  }
  return { data: { command: "recover", ...(report ?? { checkpointId: id }) } };
}

async function cmdVerify(p: Parsed): Promise<CmdResult> {
  const id = requireFlag(p, ["checkpoint", "id"], "--checkpoint <id>");
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  const { ok: hashesOk, mismatches } = normalizeVerify(await verifyCheckpointRaw(repoRoot, journal, id));
  const cmdStr = getFlag(p, "cmd", "command");
  const commandResult = cmdStr !== undefined ? runVerifyCmd(cmdStr, repoRoot) : null;
  const cmdPassed = commandResult ? commandResult.passed === true : undefined;
  const ok = hashesOk && (cmdPassed === undefined || cmdPassed);
  const taskComplete = !ok ? "failed" : commandResult ? "verified" : "unknown";
  return {
    exitCode: ok ? 0 : 1,
    data: {
      command: "verify", checkpointId: id, id,
      ok, verified: hashesOk,
      hashes: { ok: hashesOk, verified: hashesOk, mismatches },
      hashMismatches: mismatches, mismatches,
      commandResult, stateRestored: false, taskComplete,
    },
  };
}

async function cmdOpBegin(p: Parsed): Promise<CmdResult> {
  const rawClass = (getFlag(p, "class", "op-class") ?? "").toUpperCase();
  if (rawClass !== "A" && rawClass !== "B" && rawClass !== "C") {
    fail("--class must be A, B, or C");
  }
  const opClass = rawClass as OpClass;
  const intent = requireFlag(p, ["intent"], "--intent \"...\"");
  const key = getFlag(p, "key", "idempotency-key", "idem") || undefined;
  if (opClass === "C" && !key) fail("--key <idempotency-key> is required for class C operations");
  const repoRoot = await resolveRepoRoot(p);
  const session = resolveSession(p, repoRoot);
  const { journal } = await openJournal(repoRoot);
  const record = journal.beginOp({ taskId: session.taskId, sessionId: session.sessionId, opClass, intent, idempotencyKey: key });
  const handoff = ephemeralHandoff(session, repoRoot);
  return {
    data: {
      command: "op begin", opId: record.opId, id: record.opId, opClass, record,
      ...(handoff ? { sessionHandoff: handoff } : {}),
    },
  };
}

async function cmdOpAck(p: Parsed): Promise<CmdResult> {
  const opId = requireFlag(p, ["op", "op-id"], "--op <id>");
  const externalId = requireFlag(p, ["external-id"], "--external-id <id>");
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  const ids = resolveOpIdentity(p, repoRoot, journal, opId);
  const record = journal.recordAck(opId, ids.taskId, ids.sessionId, externalId, getFlag(p, "receipt") || undefined);
  const handoff = ephemeralHandoff(ids, repoRoot);
  return { data: { command: "op ack", opId, externalId, record, ...(handoff ? { sessionHandoff: handoff } : {}) } };
}

async function cmdOpComplete(p: Parsed): Promise<CmdResult> {
  const opId = requireFlag(p, ["op", "op-id"], "--op <id>");
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  const ids = resolveOpIdentity(p, repoRoot, journal, opId);
  const record = journal.recordResult(opId, ids.taskId, ids.sessionId, getFlag(p, "outcome") || undefined);
  const handoff = ephemeralHandoff(ids, repoRoot);
  return { data: { command: "op complete", opId, record, ...(handoff ? { sessionHandoff: handoff } : {}) } };
}

async function cmdOpReconcile(p: Parsed): Promise<CmdResult> {
  const opId = requireFlag(p, ["op", "op-id"], "--op <id>");
  const outcome = requireFlag(p, ["outcome"], "--outcome confirmed|not-executed|in-doubt");
  if (outcome !== "confirmed" && outcome !== "not-executed" && outcome !== "in-doubt") {
    fail("--outcome must be confirmed, not-executed, or in-doubt");
  }
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  const ids = resolveOpIdentity(p, repoRoot, journal, opId);
  const record = journal.reconcile(opId, ids.taskId, ids.sessionId, outcome, getFlag(p, "external-id") || undefined);
  const handoff = ephemeralHandoff(ids, repoRoot);
  return {
    data: {
      command: "op reconcile", opId, outcome, warning: CLASS_C_WARNING, record,
      ...(handoff ? { sessionHandoff: handoff } : {}),
    },
  };
}

async function cmdCheckpointsList(p: Parsed): Promise<CmdResult> {
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  const items = await listCheckpoints(repoRoot, journal);
  return { data: { command: "checkpoints list", count: items.length, checkpoints: items.map(manifestSummary) } };
}

async function cmdCheckpointsPrune(p: Parsed): Promise<CmdResult> {
  const keep = parseNonNegInt(requireFlag(p, ["keep"], "--keep <N>"), 0, "--keep");
  const repoRoot = await resolveRepoRoot(p);
  const { journal } = await openJournal(repoRoot);
  const result = await pruneCheckpoints(repoRoot, journal, keep);
  let remaining: any[] | undefined; let remainingSummaries: Record<string, unknown>[] | undefined;
  try {
    const items = await listCheckpoints(repoRoot, journal);
    remaining = items; remainingSummaries = items.map(manifestSummary);
  } catch { /* prune result is authoritative; listing is best-effort here */ }
  const data: Record<string, unknown> = { command: "checkpoints prune", keep };
  if (typeof result === "number") data.removedCount = result;
  else if (Array.isArray(result)) { data.removed = result; data.removedCount = result.length; }
  else if (result !== undefined) data.result = result;
  if (remaining) data.remainingCount = remaining.length;
  if (remainingSummaries) data.checkpoints = remainingSummaries;
  return { data };
}

// ---------------------------------------------------------------- routing
async function run(p: Parsed): Promise<CmdResult> {
  const [cmd, sub] = p.pos;
  switch (cmd) {
    case "init": return cmdInit(p);
    case "checkpoint": return cmdCheckpoint(p);
    case "status": return cmdStatus(p);
    case "verify": return cmdVerify(p);
    case "recover": return cmdRecover(p);
    case "journal":
      if (sub === "verify") return cmdJournalVerify(p);
      if (sub === "tail") return cmdJournalTail(p);
      return fail("unknown journal subcommand (expected: verify | tail)");
    case "op":
      if (sub === "begin") return cmdOpBegin(p);
      if (sub === "ack") return cmdOpAck(p);
      if (sub === "complete") return cmdOpComplete(p);
      if (sub === "reconcile") return cmdOpReconcile(p);
      return fail("unknown op subcommand (expected: begin | ack | complete | reconcile)");
    case "checkpoints":
      if (sub === "list") return cmdCheckpointsList(p);
      if (sub === "prune") return cmdCheckpointsPrune(p);
      return fail("unknown checkpoints subcommand (expected: list | prune)");
    default:
      return fail(`unknown command: ${cmd ?? ""} (run \`ares help\`)`);
  }
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (hasFlag(parsed, "help") || parsed.pos[0] === "help" || parsed.pos.length === 0) {
    process.stdout.write(USAGE);
    return;
  }
  try {
    const { data, exitCode } = await run(parsed);
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    if (exitCode) process.exitCode = exitCode;
  } catch (e) {
    if (e instanceof JournalCorruptionError) {
      process.stderr.write(JSON.stringify({ error: errMsg(e), corruptAtSeq: e.seq }, null, 2) + "\n");
      process.exitCode = 1;
    } else if (e instanceof CliError) {
      process.stderr.write(JSON.stringify({ error: errMsg(e) }, null, 2) + "\n");
      process.exitCode = e.exitCode;
    } else {
      process.stderr.write(JSON.stringify({ error: errMsg(e) }, null, 2) + "\n");
      process.exitCode = 1;
    }
  }
}

main();
