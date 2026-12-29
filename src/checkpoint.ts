import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { redactSecrets } from "./journal.js";
import { branch, headSha, repoRoot, statusEntries } from "./git.js";
import type { CheckpointManifest, FileEntry } from "./types.js";

export interface JournalLike {
  lastSeq(): number;
  recordCheckpoint(checkpointId: string, taskId: string, sessionId: string): { seq: number };
}

export interface CaptureOptions {
  taskId: string;
  sessionId: string;
  note?: string;
}

const STORE_DIR_NAME = ".agentresilience";
const SHA256_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const STATUSES: ReadonlySet<string> = new Set(["modified", "added", "deleted", "untracked", "renamed"]);

export function storeDir(root: string): string {
  return path.join(root, STORE_DIR_NAME);
}

// Accept either a repoRoot or a storeDir (…/.agentresilience) so callers from
// recovery/cli, which pass the store dir, also work with the repoRoot convention.
function resolveStoreDir(arg: string): string {
  return path.basename(arg) === STORE_DIR_NAME ? arg : storeDir(arg);
}

export function blobsDir(dir: string): string {
  return path.join(dir, "blobs");
}

export function checkpointDir(dir: string, id: string): string {
  assertSafeCheckpointId(id);
  return path.join(dir, "checkpoints", id);
}

export function blobPath(dir: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) throw new Error(`blobPath: invalid sha256 ${JSON.stringify(sha256)}`);
  return path.join(blobsDir(dir), sha256);
}

/** Unique blob paths referenced by a manifest (symlinks/deletions have none). */
export function blobsForManifest(dir: string, manifest: CheckpointManifest): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of manifest.files) {
    if (!f.sha256 || seen.has(f.sha256)) continue;
    seen.add(f.sha256);
    out.push(blobPath(dir, f.sha256));
  }
  return out;
}

export function assertSafeCheckpointId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !ID_RE.test(id) || id.includes("/") || id.includes("\\")) {
    throw new Error(`invalid checkpoint id: ${JSON.stringify(id)}`);
  }
}

/** Repo-relative, forward-slash path with no absolute prefix, `..`, `.` or empty segments. */
export function assertSafeRelPath(p: unknown): asserts p is string {
  if (typeof p !== "string" || p.length === 0) {
    throw new Error(`unsafe path: ${JSON.stringify(p)}`);
  }
  if (p.includes("\0") || path.posix.isAbsolute(p) || path.win32.isAbsolute(p)) {
    throw new Error(`unsafe path (absolute): ${JSON.stringify(p)}`);
  }
  for (const seg of p.split("/")) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`unsafe path segment in: ${JSON.stringify(p)}`);
    }
  }
}

function fsyncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // best-effort: some filesystems/platforms refuse directory fsync
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function writeFileAtomicSync(dest: string, data: string): void {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${randomUUID()}`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "w");
    fs.writeFileSync(fd, data, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, dest);
    fsyncDir(dir);
  } catch (e) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function sha256File(absPath: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** Copy a regular file into the blob store while hashing the bytes actually copied; atomic via tmp+rename. */
function storeBlob(srcAbs: string, dir: string): { sha256: string; size: number; mode: number } {
  const bdir = blobsDir(dir);
  fs.mkdirSync(bdir, { recursive: true });
  const tmp = path.join(bdir, `.tmp-${randomUUID()}`);
  const noFollow = (fs.constants.O_NOFOLLOW as number | undefined) ?? 0;
  let srcFd: number | null = null;
  let tmpFd: number | null = null;
  try {
    srcFd = fs.openSync(srcAbs, fs.constants.O_RDONLY | noFollow);
    const mode = fs.fstatSync(srcFd).mode & 0o7777;
    tmpFd = fs.openSync(tmp, "w");
    const hash = createHash("sha256");
    const buf = Buffer.alloc(64 * 1024);
    let size = 0;
    let n: number;
    while ((n = fs.readSync(srcFd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
      let off = 0;
      while (off < n) off += fs.writeSync(tmpFd, buf, off, n - off);
      size += n;
    }
    fs.fsyncSync(tmpFd);
    fs.closeSync(tmpFd);
    tmpFd = null;
    fs.closeSync(srcFd);
    srcFd = null;
    const sha256 = hash.digest("hex");
    const dest = blobPath(dir, sha256);
    if (fs.existsSync(dest)) {
      fs.unlinkSync(tmp); // identical content already stored
    } else {
      fs.renameSync(tmp, dest);
      fsyncDir(bdir);
    }
    return { sha256, size, mode };
  } catch (e) {
    if (srcFd !== null) {
      try { fs.closeSync(srcFd); } catch { /* ignore */ }
    }
    if (tmpFd !== null) {
      try { fs.closeSync(tmpFd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function hasSymlinkAncestor(root: string, rel: string): boolean {
  const parts = rel.split("/");
  let cum = "";
  for (const seg of parts.slice(0, -1)) {
    cum = cum ? `${cum}/${seg}` : seg;
    if (fs.lstatSync(path.join(root, cum)).isSymbolicLink()) return true;
  }
  return false;
}

function isEnoent(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}

function captureEntry(root: string, dir: string, entry: FileEntry): FileEntry | null {
  const rel = entry.path;
  assertSafeRelPath(rel);
  if (entry.from !== undefined) assertSafeRelPath(entry.from);
  const base: FileEntry = { path: rel, status: entry.status };
  if (entry.from !== undefined) base.from = entry.from;
  if (entry.status === "deleted") return base;

  let st: fs.Stats;
  try {
    st = fs.lstatSync(path.join(root, rel));
  } catch (e) {
    if (isEnoent(e)) return { path: rel, status: "deleted", ...(base.from ? { from: base.from } : {}) };
    throw e;
  }
  if (st.isDirectory()) return null; // submodule etc: not blob-capturable, skip
  // Never follow symlinked dirs: a symlinked ancestor would escape the repo.
  try {
    if (hasSymlinkAncestor(root, rel)) return null;
  } catch (e) {
    if (isEnoent(e)) return { path: rel, status: "deleted", ...(base.from ? { from: base.from } : {}) };
    throw e;
  }
  if (st.isSymbolicLink()) {
    return {
      ...base,
      mode: st.mode & 0o7777,
      size: st.size,
      linkTarget: fs.readlinkSync(path.join(root, rel)),
    };
  }
  if (!st.isFile()) return null; // fifo/socket/device: skip
  let stored: { sha256: string; size: number; mode: number };
  try {
    stored = storeBlob(path.join(root, rel), dir);
  } catch (e) {
    if (isEnoent(e) || (e as NodeJS.ErrnoException)?.code === "ELOOP") {
      return { path: rel, status: "deleted", ...(base.from ? { from: base.from } : {}) };
    }
    throw e;
  }
  return { ...base, sha256: stored.sha256, mode: stored.mode, size: stored.size };
}

function manifestPathFor(dir: string, id: string): string {
  return path.join(checkpointDir(dir, id), "manifest.json");
}

function sortManifests(list: CheckpointManifest[]): CheckpointManifest[] {
  return list.sort((a, b) =>
    a.createdAt < b.createdAt ? -1
    : a.createdAt > b.createdAt ? 1
    : a.journalSeq - b.journalSeq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function captureCheckpoint(rootArg: string, journal: JournalLike, opts: CaptureOptions): CheckpointManifest {
  const root = repoRoot(rootArg);
  const dir = resolveStoreDir(root);
  fs.mkdirSync(blobsDir(dir), { recursive: true });
  fs.mkdirSync(path.join(dir, "checkpoints"), { recursive: true });
  fsyncDir(dir);

  const existing = listCheckpoints(root);
  const parentId = existing.length ? existing[existing.length - 1].id : null;

  const files: FileEntry[] = [];
  for (const entry of statusEntries(root)) {
    if (entry.path === STORE_DIR_NAME || entry.path.startsWith(`${STORE_DIR_NAME}/`)) continue;
    const captured = captureEntry(root, dir, entry);
    if (captured) files.push(captured);
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const id = randomUUID();
  // Journal appends at lastSeq()+1 (sync, single-threaded), so the CHECKPOINT
  // record's seq is predictable; verified after append and manifest rewritten if it differed.
  const predictedSeq = journal.lastSeq() + 1;
  const manifest: CheckpointManifest = {
    id,
    parentId,
    createdAt: new Date().toISOString(),
    taskId: opts.taskId,
    sessionId: opts.sessionId,
    note: redactSecrets(opts.note ?? ""),
    head: headSha(root),
    branch: branch(root),
    journalSeq: predictedSeq,
    files,
  };
  const cdir = checkpointDir(dir, id);
  fs.mkdirSync(cdir, { recursive: true });
  fsyncDir(path.join(dir, "checkpoints"));
  writeFileAtomicSync(manifestPathFor(dir, id), JSON.stringify(manifest, null, 2) + "\n");

  let rec: { seq: number };
  try {
    rec = journal.recordCheckpoint(id, opts.taskId, opts.sessionId);
  } catch (e) {
    fs.rmSync(cdir, { recursive: true, force: true });
    throw e;
  }
  if (rec.seq !== predictedSeq) {
    manifest.journalSeq = rec.seq;
    writeFileAtomicSync(manifestPathFor(dir, id), JSON.stringify(manifest, null, 2) + "\n");
  }
  return manifest;
}

function validateManifest(value: unknown, expectedId: string): CheckpointManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid checkpoint manifest ${expectedId}: not an object`);
  }
  const m = value as Record<string, unknown>;
  const bad = (why: string): Error => new Error(`invalid checkpoint manifest ${expectedId}: ${why}`);
  if (m.id !== expectedId) throw bad(`id mismatch (${JSON.stringify(m.id)})`);
  if (!(typeof m.parentId === "string" || m.parentId === null)) throw bad("parentId");
  if (typeof m.createdAt !== "string") throw bad("createdAt");
  if (typeof m.taskId !== "string") throw bad("taskId");
  if (typeof m.sessionId !== "string") throw bad("sessionId");
  if (typeof m.note !== "string") throw bad("note");
  if (!(typeof m.head === "string" || m.head === null)) throw bad("head");
  if (!(typeof m.branch === "string" || m.branch === null)) throw bad("branch");
  if (typeof m.journalSeq !== "number" || !Number.isInteger(m.journalSeq) || m.journalSeq < 0) {
    throw bad("journalSeq");
  }
  if (!Array.isArray(m.files)) throw bad("files");
  for (const f of m.files as Array<Record<string, unknown>>) {
    if (!f || typeof f !== "object") throw bad("files[] not an object");
    assertSafeRelPath(f.path);
    if (typeof f.status !== "string" || !STATUSES.has(f.status)) throw bad(`files[].status ${JSON.stringify(f.status)}`);
    if (f.from !== undefined) assertSafeRelPath(f.from);
    if (f.sha256 !== undefined && (typeof f.sha256 !== "string" || !SHA256_RE.test(f.sha256))) {
      throw bad(`files[].sha256 for ${String(f.path)}`);
    }
    if (f.mode !== undefined && typeof f.mode !== "number") throw bad(`files[].mode for ${String(f.path)}`);
    if (f.size !== undefined && typeof f.size !== "number") throw bad(`files[].size for ${String(f.path)}`);
    if (f.linkTarget !== undefined && typeof f.linkTarget !== "string") {
      throw bad(`files[].linkTarget for ${String(f.path)}`);
    }
  }
  return m as unknown as CheckpointManifest;
}

export function loadManifest(root: string, id: string): CheckpointManifest {
  assertSafeCheckpointId(id);
  const dir = resolveStoreDir(root);
  const file = manifestPathFor(dir, id);
  // Defense in depth: resolved path must stay inside the checkpoints dir.
  const checkpointsRoot = path.resolve(path.join(dir, "checkpoints"));
  const resolved = path.resolve(file);
  if (!resolved.startsWith(checkpointsRoot + path.sep)) {
    throw new Error(`invalid checkpoint id (escapes store): ${JSON.stringify(id)}`);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(resolved, "utf8");
  } catch (e) {
    if (isEnoent(e)) throw new Error(`checkpoint not found: ${id}`);
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`invalid checkpoint manifest ${id}: unparseable JSON`);
  }
  return validateManifest(parsed, id);
}

export function listCheckpoints(root: string): CheckpointManifest[] {
  const cdir = path.join(resolveStoreDir(root), "checkpoints");
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(cdir, { withFileTypes: true });
  } catch (e) {
    if (isEnoent(e)) return [];
    throw e;
  }
  const out: CheckpointManifest[] = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue; // also excludes symlinked dirs
    try {
      out.push(loadManifest(root, d.name));
    } catch {
      // skip torn/corrupt/foreign entries; a single bad manifest must not hide the rest
      continue;
    }
  }
  return sortManifests(out);
}

export interface VerifyResult {
  ok: boolean;
  missing: string[];
  mismatches: string[];
}

export function verifyCheckpoint(root: string, id: string): VerifyResult {
  const manifest = loadManifest(root, id);
  const dir = resolveStoreDir(root);
  const bySha = new Map<string, "ok" | "missing" | "mismatch">();
  const missing: string[] = [];
  const mismatches: string[] = [];
  for (const f of manifest.files) {
    if (!f.sha256) continue;
    let state = bySha.get(f.sha256);
    if (!state) {
      const bp = blobPath(dir, f.sha256);
      if (!fs.existsSync(bp)) state = "missing";
      else state = sha256File(bp) === f.sha256 ? "ok" : "mismatch";
      bySha.set(f.sha256, state);
    }
    if (state === "missing") missing.push(f.path);
    else if (state === "mismatch") mismatches.push(f.path);
  }
  return { ok: missing.length === 0 && mismatches.length === 0, missing, mismatches };
}

/** Deletes oldest checkpoints beyond keepN (blobs are kept; they may be shared). Returns removed ids, oldest first. */
export function pruneCheckpoints(root: string, keepN: number): string[] {
  if (!Number.isInteger(keepN) || keepN < 0) throw new Error(`pruneCheckpoints: keepN must be a non-negative integer`);
  const all = listCheckpoints(root);
  const removed = all.slice(0, Math.max(0, all.length - keepN));
  const dir = resolveStoreDir(root);
  for (const m of removed) {
    fs.rmSync(checkpointDir(dir, m.id), { recursive: true, force: true });
  }
  if (removed.length) fsyncDir(path.join(dir, "checkpoints"));
  return removed.map((m) => m.id);
}
