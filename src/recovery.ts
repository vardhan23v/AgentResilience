import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { blobPath, listCheckpoints, loadManifest, storeDir, verifyCheckpoint } from "./checkpoint.js";
import { branch as gitBranch, headSha as gitHeadSha, statusEntries as gitStatusEntries } from "./git.js";
import { Journal, JournalCorruptionError } from "./journal.js";
import { acquireLock, assertSafeRelPath, atomicWriteFile } from "./security.js";
import type { CheckpointManifest, ConsistencyReport, FileEntry, JournalRecord, RecoveryReport } from "./types.js";

// Recovery never auto-retries anything, and in particular never replays a
// class-C op: its outcome is unknowable locally and must be reconciled
// explicitly (see reconcileOp). Restoration of files also never proves the
// original task completed, so taskComplete stays "unknown" here.

export interface RestoreInPlaceOptions {
  files?: string[]; // restrict to these repo-relative paths; default: all manifest files
  authorized: boolean; // must be exactly true; destructive restore is refused otherwise
}

// Assumed cross-module APIs (Agent2/Agent4, planned — orchestrator to fix at integration):
//  checkpoint.ts: storeDir(repoRoot)->string (sync), blobPath(storeDir,sha)->string (sync),
//    loadManifest(storeDir,id)->manifest, listCheckpoints(storeDir)->id[]|manifest[] (assumed sorted, last = newest),
//    verifyCheckpoint(storeDir,id)->boolean|{ok,mismatches,...} (return shape tolerated below)
//  security.ts: assertSafeRelPath(p)->void (throws), atomicWriteFile(dest,data,mode?),
//    acquireLock(storeDir,name)->release fn (may be async; both tolerated)
//  git.ts: headSha(repoRoot)->string|null, branch(repoRoot)->string|null,
//    statusEntries(repoRoot)->entries (FileEntry-like objects or porcelain strings tolerated)

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function destAbs(baseAbs: string, relPath: string): string | null {
  const dest = path.join(baseAbs, ...relPath.split("/"));
  const rel = path.relative(baseAbs, dest);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
  return dest;
}

function destFor(baseAbs: string, relPath: string): string {
  assertSafeRelPath(relPath);
  const dest = destAbs(baseAbs, relPath);
  if (dest === null) throw new Error(`unsafe path escapes destination: ${relPath}`);
  return dest;
}

// Create dest's parent under baseAbs, refusing if any existing component is a
// symlink or non-directory (never write through a planted link).
function ensureSafeParent(baseAbs: string, destAbsPath: string): string {
  const parent = path.dirname(destAbsPath);
  const rel = path.relative(baseAbs, parent);
  if (rel && rel !== ".." && !rel.startsWith(".." + path.sep)) {
    let cur = baseAbs;
    for (const part of rel.split(path.sep)) {
      cur = path.join(cur, part);
      let st: fs.Stats;
      try { st = fs.lstatSync(cur); } catch { break; } // deeper components cannot exist yet
      if (st.isSymbolicLink()) throw new Error(`refusing to write through symlinked dir: ${cur}`);
      if (!st.isDirectory()) throw new Error(`parent component is not a directory: ${cur}`);
    }
  }
  fs.mkdirSync(parent, { recursive: true });
  return parent;
}

function sha256FileSync(p: string): string {
  const h = createHash("sha256");
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest("hex");
}

// Tolerate verifyCheckpoint variants: boolean, void (no-throw = ok), or an
// object with ok/valid/... plus mismatch/missing/corrupt/error lists.
function interpretVerify(raw: unknown): { ok: boolean; mismatches: string[] } {
  if (typeof raw === "boolean") return { ok: raw, mismatches: raw ? [] : ["verifyCheckpoint reported failure"] };
  if (raw === null || raw === undefined) return { ok: true, mismatches: [] };
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const mismatches: string[] = [];
    for (const k of ["mismatches", "mismatch", "corrupt", "missing", "errors", "failed"]) {
      const v = o[k];
      if (Array.isArray(v)) for (const item of v) mismatches.push(typeof item === "string" ? item : errMsg(item instanceof Error ? item : new Error(typeof item === "object" && item && "path" in (item as object) ? String((item as { path: unknown }).path) : JSON.stringify(item))));
    }
    let flag: boolean | undefined;
    for (const k of ["ok", "valid", "verified", "success", "passed"]) {
      if (typeof o[k] === "boolean") { flag = o[k] as boolean; break; }
    }
    const ok = flag ?? mismatches.length === 0;
    if (!ok && mismatches.length === 0) mismatches.push("verifyCheckpoint reported failure");
    return { ok, mismatches };
  }
  return { ok: true, mismatches: [] };
}

async function verifyStore(sd: string, checkpointId: string): Promise<{ ok: boolean; mismatches: string[] }> {
  try {
    const raw: unknown = await verifyCheckpoint(sd, checkpointId);
    return interpretVerify(raw);
  } catch (e) {
    return { ok: false, mismatches: [`verifyCheckpoint failed: ${errMsg(e)}`] };
  }
}

function verifyRestored(baseAbs: string, entries: FileEntry[]): string[] {
  const bad: string[] = [];
  for (const entry of entries) {
    const dest = destFor(baseAbs, entry.path);
    let st: fs.Stats;
    try { st = fs.lstatSync(dest); } catch {
      if (entry.status !== "deleted") bad.push(entry.path);
      continue;
    }
    if (entry.status === "deleted") { bad.push(entry.path); continue; }
    if (entry.linkTarget !== undefined) {
      if (!st.isSymbolicLink() || fs.readlinkSync(dest) !== entry.linkTarget) bad.push(entry.path);
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) { bad.push(entry.path); continue; }
    if (entry.sha256 && sha256FileSync(dest) !== entry.sha256) bad.push(entry.path);
  }
  return bad;
}

async function applyEntry(baseAbs: string, sd: string, entry: FileEntry, dest: string, viaAtomicWriteFile: boolean): Promise<void> {
  if (entry.status === "deleted") {
    fs.rmSync(dest, { force: true, recursive: true });
    return;
  }
  if (entry.linkTarget !== undefined) {
    // Recreate the link itself; never copy through it. Targets may legitimately
    // be absolute or contain "..", so assertSafeRelPath (for repo-relative
    // paths) does not apply here; only reject empty/NUL targets.
    if (!entry.linkTarget || entry.linkTarget.includes("\0")) throw new Error(`invalid symlink target for ${entry.path}`);
    ensureSafeParent(baseAbs, dest);
    fs.rmSync(dest, { force: true, recursive: true });
    fs.symlinkSync(entry.linkTarget, dest);
    return;
  }
  if (!entry.sha256) throw new Error(`manifest entry lacks sha256: ${entry.path}`);
  const blob = blobPath(sd, entry.sha256);
  if (!fs.existsSync(blob)) throw new Error(`blob missing for ${entry.path}: ${blob}`);
  const mode = entry.mode !== undefined ? entry.mode & 0o7777 : undefined;
  if (viaAtomicWriteFile) {
    ensureSafeParent(baseAbs, dest);
    await atomicWriteFile(dest, fs.readFileSync(blob), mode);
    return;
  }
  const parent = ensureSafeParent(baseAbs, dest);
  const tmp = path.join(parent, `.ares-restore-${process.pid}-${randomUUID()}.tmp`);
  try {
    fs.copyFileSync(blob, tmp);
    const fd = fs.openSync(tmp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, dest); // replaces a symlink itself, never follows it
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  if (mode !== undefined) fs.chmodSync(dest, mode);
}

function pendingInDoubtClassC(journal: Journal): string[] {
  return journal.pendingOps().filter((p) => p.opClass === "C" && p.status === "in-doubt").map((p) => p.opId);
}

function appendRecovery(journal: Journal, manifest: CheckpointManifest, checkpointId: string, intent: string): void {
  journal.append({
    opId: randomUUID(), taskId: manifest.taskId, sessionId: manifest.sessionId,
    kind: "RECOVERY", checkpointId, intent,
  });
}

function normalizeRelease(v: unknown): () => void {
  if (typeof v === "function") return v as () => void;
  if (v && typeof v === "object") {
    const r = (v as { release?: unknown }).release;
    if (typeof r === "function") return (r as () => void).bind(v);
  }
  return () => {};
}

async function gitSnapshot(repoRoot: string): Promise<{
  head: string | null; branch: string | null; dirty: boolean; entries: unknown[];
}> {
  let head: string | null = null;
  let br: string | null = null;
  let entries: unknown[] = [];
  try { const h: unknown = await gitHeadSha(repoRoot); if (typeof h === "string" && h) head = h; } catch { /* not a repo / git unavailable */ }
  try { const b: unknown = await gitBranch(repoRoot); if (typeof b === "string" && b) br = b; } catch { /* ignore */ }
  try { const raw: unknown = await gitStatusEntries(repoRoot); if (Array.isArray(raw)) entries = raw; } catch { /* ignore */ }
  return { head, branch: br, dirty: entries.length > 0, entries };
}

function parseStatusEntry(e: unknown): { path: string; untracked: boolean } | null {
  if (typeof e === "string") {
    // Tolerate raw porcelain ("XY path", renames as "old -> new").
    if (e.length > 3 && e[2] === " " && /^[ ?MADRCU!]{2}$/.test(e.slice(0, 2))) {
      const code = e.slice(0, 2);
      let p = e.slice(3);
      const arrow = p.indexOf(" -> ");
      if (arrow >= 0) p = p.slice(arrow + 4);
      return { path: p, untracked: code === "??" };
    }
    return { path: e, untracked: false };
  }
  if (e && typeof e === "object") {
    const o = e as { path?: unknown; status?: unknown };
    if (typeof o.path !== "string" || !o.path) return null;
    const s = typeof o.status === "string" ? o.status : "";
    return { path: o.path.replace(/\\/g, "/"), untracked: s === "untracked" || s === "added" || s === "?" };
  }
  return null;
}

async function lastCheckpointId(sd: string): Promise<string | null> {
  const raw: unknown = await listCheckpoints(sd);
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const last: unknown = raw[raw.length - 1];
  if (typeof last === "string") return last;
  if (last && typeof last === "object") {
    const id = (last as { id?: unknown }).id;
    if (typeof id === "string") return id;
  }
  return null;
}

export async function analyzeConsistency(repoRoot: string, journal: Journal): Promise<ConsistencyReport> {
  let corruptAtSeq: number | null = null;
  try {
    journal.load();
  } catch (e) {
    if (e instanceof JournalCorruptionError) corruptAtSeq = e.seq;
    else throw e;
  }

  const sd: string = await storeDir(repoRoot);
  let lastId: string | null = null;
  let manifest: CheckpointManifest | null = null;
  try { lastId = await lastCheckpointId(sd); } catch { lastId = null; }
  if (lastId !== null) {
    try { manifest = (await loadManifest(sd, lastId)) as unknown as CheckpointManifest; }
    catch { manifest = null; } // keep lastId for the report; drift baseline unavailable
  }

  const drift: ConsistencyReport["drift"] = [];
  if (manifest) {
    for (const entry of manifest.files) {
      const abs = destAbs(repoRoot, entry.path);
      if (abs === null) { drift.push({ path: entry.path, kind: "modified-since-checkpoint" }); continue; }
      let st: fs.Stats;
      try { st = fs.lstatSync(abs); } catch {
        if (entry.status !== "deleted") drift.push({ path: entry.path, kind: "missing" });
        continue;
      }
      if (entry.status === "deleted") { drift.push({ path: entry.path, kind: "new" }); continue; }
      if (entry.linkTarget !== undefined) {
        let target: string | null = null;
        try { target = st.isSymbolicLink() ? fs.readlinkSync(abs) : null; } catch { target = null; }
        if (target !== entry.linkTarget) drift.push({ path: entry.path, kind: "modified-since-checkpoint" });
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) { drift.push({ path: entry.path, kind: "modified-since-checkpoint" }); continue; }
      if (entry.mode !== undefined && (st.mode & 0o7777) !== (entry.mode & 0o7777)) {
        drift.push({ path: entry.path, kind: "modified-since-checkpoint" });
        continue;
      }
      if (entry.sha256 && sha256FileSync(abs) !== entry.sha256) {
        drift.push({ path: entry.path, kind: "modified-since-checkpoint" });
      }
    }
  }

  const git = await gitSnapshot(repoRoot);
  // "new"/late-modified detection is only versus the manifest + git status;
  // there is deliberately no full worktree scan (limitation: untracked files
  // git status does not report, e.g. ignored paths, are not detected).
  if (manifest) {
    const inManifest = new Set(manifest.files.map((f) => f.path));
    const seen = new Set(drift.map((d) => d.path));
    for (const raw of git.entries) {
      const info = parseStatusEntry(raw);
      if (!info || inManifest.has(info.path) || seen.has(info.path)) continue;
      if (info.path === ".agentresilience" || info.path.startsWith(".agentresilience/")) continue; // own store is never drift
      drift.push({ path: info.path, kind: info.untracked ? "new" : "modified-since-checkpoint" });
      seen.add(info.path);
    }
  }

  const pendingOps = journal.pendingOps();
  const inDoubt = pendingOps.filter((p) => p.status === "in-doubt");
  const verdict: ConsistencyReport["verdict"] =
    corruptAtSeq !== null ? "corrupt"
    : inDoubt.length > 0 ? "in-doubt"
    : drift.length > 0 ? "drifted"
    : "consistent";

  return {
    repoRoot,
    lastCheckpointId: lastId,
    checkedAt: new Date().toISOString(),
    journal: { records: journal.records.length, tornTail: journal.tornTail, corruptAtSeq },
    drift,
    pendingOps,
    inDoubt,
    git: { head: git.head, branch: git.branch, dirty: git.dirty },
    verdict,
  };
}

function gitWorktreeAdd(repoRoot: string, intoAbs: string, ref: string): void {
  try {
    execFileSync("git", ["-C", repoRoot, "worktree", "add", "--detach", intoAbs, ref]);
  } catch (e) {
    const stderr = (e as { stderr?: unknown })?.stderr;
    const detail = stderr ? String(stderr).trim() : errMsg(e);
    throw new Error(`git worktree add failed (${ref}): ${detail}`);
  }
}

export async function restoreToWorktree(
  repoRoot: string,
  journal: Journal,
  checkpointId: string,
  intoDir: string,
): Promise<RecoveryReport> {
  journal.load(); // throws JournalCorruptionError on mid-journal corruption; refuse to build on it
  const sd: string = await storeDir(repoRoot);
  const manifest = (await loadManifest(sd, checkpointId)) as unknown as CheckpointManifest;

  const intoAbs = path.resolve(intoDir);
  if (fs.existsSync(intoAbs)) {
    const st = fs.lstatSync(intoAbs);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`refusing restore target (not a plain dir): ${intoDir}`);
    if (fs.readdirSync(intoAbs).length > 0) throw new Error(`refusing restore into existing non-empty dir: ${intoDir}`);
    fs.rmdirSync(intoAbs); // git worktree add wants an absent path
  }
  gitWorktreeAdd(repoRoot, intoAbs, manifest.head ?? "HEAD");

  const restored: string[] = [];
  const hashMismatches: string[] = [];
  const notes: string[] = [];
  for (const entry of manifest.files) {
    const dest = destFor(intoAbs, entry.path); // unsafe manifest path aborts the restore
    try {
      await applyEntry(intoAbs, sd, entry, dest, false);
      restored.push(entry.path);
    } catch (e) {
      hashMismatches.push(entry.path);
      notes.push(`apply failed ${entry.path}: ${errMsg(e)}`);
    }
  }

  const store = await verifyStore(sd, checkpointId);
  for (const m of store.mismatches) if (!hashMismatches.includes(m)) hashMismatches.push(m);
  for (const m of verifyRestored(intoAbs, manifest.files)) if (!hashMismatches.includes(m)) hashMismatches.push(m);
  const verified = store.ok && hashMismatches.length === 0;

  appendRecovery(journal, manifest, checkpointId, `restore worktree ${intoDir} restored=${restored.length} verified=${verified}`);
  notes.push("taskComplete unknown: worktree restoration does not prove task completion");
  return {
    checkpointId,
    mode: "worktree",
    restored,
    verified,
    hashMismatches,
    stateRestored: verified,
    taskComplete: "unknown",
    inDoubtOps: pendingInDoubtClassC(journal),
    notes,
    ts: new Date().toISOString(),
  };
}

function backupCurrent(dest: string, relPath: string, quarantineAbs: string): boolean {
  let st: fs.Stats;
  try { st = fs.lstatSync(dest); } catch { return false; }
  const qdest = destFor(quarantineAbs, relPath);
  fs.mkdirSync(path.dirname(qdest), { recursive: true });
  if (st.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(dest), qdest); // recreate link; never copy through it
  } else if (st.isFile()) {
    fs.copyFileSync(dest, qdest);
    fs.chmodSync(qdest, st.mode & 0o7777);
  } else {
    return false; // directories are refused in preflight, so this is unreachable in practice
  }
  return true;
}

export async function restoreInPlace(
  repoRoot: string,
  journal: Journal,
  checkpointId: string,
  opts: RestoreInPlaceOptions,
): Promise<RecoveryReport> {
  if (!opts || opts.authorized !== true) {
    throw new Error("restoreInPlace refused: opts.authorized must be true (developer authorization required)");
  }
  journal.load();
  const sd: string = await storeDir(repoRoot);
  const manifest = (await loadManifest(sd, checkpointId)) as unknown as CheckpointManifest;

  const notes: string[] = [];
  let selected = manifest.files;
  if (opts.files) {
    for (const p of opts.files) assertSafeRelPath(p);
    const wanted = new Set(opts.files);
    const inManifest = new Set(manifest.files.map((f) => f.path));
    for (const p of wanted) if (!inManifest.has(p)) notes.push(`not in checkpoint, skipped: ${p}`);
    selected = manifest.files.filter((f) => wanted.has(f.path));
  }

  const releaseRaw: unknown = await acquireLock(sd, "recovery");
  const release = normalizeRelease(releaseRaw);
  const tsDir = new Date().toISOString().replace(/[:.]/g, "-");
  const quarantineAbs = path.join(repoRoot, ".agentresilience", "quarantine", tsDir);
  const restored: string[] = [];
  const hashMismatches: string[] = [];
  let verified = false;
  try {
    // Preflight everything before mutating anything: safe paths, existing
    // blobs, and no directory sitting where a file/link must go.
    for (const entry of selected) {
      const dest = destFor(repoRoot, entry.path);
      try {
        if (fs.lstatSync(dest).isDirectory()) throw new Error(`refusing to replace directory: ${entry.path}`);
      } catch (e) {
        if ((e as { code?: unknown })?.code !== "ENOENT") throw e;
      }
      if (entry.status !== "deleted" && entry.linkTarget === undefined) {
        if (!entry.sha256) throw new Error(`manifest entry lacks sha256: ${entry.path}`);
        if (!fs.existsSync(blobPath(sd, entry.sha256))) throw new Error(`blob missing for ${entry.path}`);
      }
    }

    let backedUp = false;
    for (const entry of selected) {
      const dest = destFor(repoRoot, entry.path);
      if (backupCurrent(dest, entry.path, quarantineAbs)) backedUp = true;
    }
    if (backedUp) notes.push(`quarantine: .agentresilience/quarantine/${tsDir}`);

    for (const entry of selected) {
      const dest = destFor(repoRoot, entry.path);
      try {
        await applyEntry(repoRoot, sd, entry, dest, true);
        restored.push(entry.path);
      } catch (e) {
        hashMismatches.push(entry.path);
        notes.push(`apply failed ${entry.path}: ${errMsg(e)}`);
      }
    }

    const store = await verifyStore(sd, checkpointId);
    for (const m of store.mismatches) if (!hashMismatches.includes(m)) hashMismatches.push(m);
    for (const m of verifyRestored(repoRoot, selected)) if (!hashMismatches.includes(m)) hashMismatches.push(m);
    verified = store.ok && hashMismatches.length === 0;

    appendRecovery(journal, manifest, checkpointId, `restore in-place checkpoint=${checkpointId} restored=${restored.length} verified=${verified}`);
  } finally {
    release();
  }

  notes.push("taskComplete unknown: file restoration does not prove task completion");
  return {
    checkpointId,
    mode: "in-place",
    restored,
    verified,
    hashMismatches,
    stateRestored: verified,
    taskComplete: "unknown",
    inDoubtOps: pendingInDoubtClassC(journal),
    notes,
    ts: new Date().toISOString(),
  };
}

/**
 * Manually reconcile a pending class-C op after external uncertainty.
 * Guard: op must still be pending and class C. Class A/B ops are settled
 * locally (RESULT/compensation), never via an external-outcome assertion,
 * so they are refused. This never retries the op — it only records the
 * outcome a human/tool asserts ("confirmed" | "not-executed" | "in-doubt").
 */
export function reconcileOp(
  journal: Journal,
  opId: string,
  taskId: string,
  sessionId: string,
  outcome: "confirmed" | "not-executed" | "in-doubt",
): JournalRecord {
  if (outcome !== "confirmed" && outcome !== "not-executed" && outcome !== "in-doubt") {
    throw new Error(`reconcileOp: invalid outcome ${String(outcome)}`);
  }
  journal.load();
  const pending = journal.pendingOps().find((p) => p.opId === opId);
  if (!pending) throw new Error(`reconcileOp: op ${opId} is not pending (unknown or already settled)`);
  if (pending.opClass !== "C") {
    throw new Error(`reconcileOp: class-${pending.opClass} op ${opId} is local/compensatable; refusing external reconciliation (class C only)`);
  }
  return journal.reconcile(opId, taskId, sessionId, outcome);
}
