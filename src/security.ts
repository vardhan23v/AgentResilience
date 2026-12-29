import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Path, symlink, lock, and atomic-write guards for checkpoint restore.
// Trust model: see SECURITY.md. Manifests and symlink targets are untrusted
// input; the store directory and the user's own processes are not
// adversarial. This is not a sandbox.

export class SecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecurityError";
  }
}

export class LockHeldError extends SecurityError {
  constructor(message: string) {
    super(message);
    this.name = "LockHeldError";
  }
}

function errCode(e: unknown): string | undefined {
  return e !== null && typeof e === "object" && "code" in e
    ? String((e as { code?: unknown }).code)
    : undefined;
}

function isInside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** Realpath of the longest existing ancestor of `abs`, plus the missing suffix. */
function resolveRealPrefix(abs: string): string {
  let cur = abs;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Validate a repo-relative path. Rejects empty/NUL, absolute paths (POSIX,
 * Windows, drive-relative, UNC), and any `..` segment. Backslashes are
 * treated as separators. Returns the normalized forward-slash path.
 */
export function assertSafeRelPath(p: string): string {
  if (typeof p !== "string" || p.length === 0) {
    throw new SecurityError("path must be a non-empty string");
  }
  if (p.includes("\0")) throw new SecurityError(`path contains NUL: ${JSON.stringify(p)}`);
  if (
    path.posix.isAbsolute(p) ||
    path.win32.isAbsolute(p) ||
    /^[A-Za-z]:/.test(p) ||
    p.startsWith("\\\\")
  ) {
    throw new SecurityError(`absolute paths are not allowed: ${JSON.stringify(p)}`);
  }
  const rawParts = p.split(/[\\/]+/);
  if (rawParts.some((part) => part === "..")) {
    throw new SecurityError(`path traversal ("..") is not allowed: ${JSON.stringify(p)}`);
  }
  const parts = rawParts.filter((part) => part !== "" && part !== ".");
  if (parts.length === 0) throw new SecurityError(`path is empty after normalization: ${JSON.stringify(p)}`);
  const normalized = parts.join("/");
  if (normalized === ".." || normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
    throw new SecurityError(`path traversal is not allowed: ${JSON.stringify(p)}`);
  }
  return normalized;
}

/**
 * True if any symlink segment of `destAbs` (relative to `rootAbs`) resolves
 * outside the repo. lstat is used per segment so broken symlinks are caught.
 */
function escapesViaSymlink(rootAbs: string, rootReal: string, destAbs: string): boolean {
  const rel = path.relative(rootAbs, destAbs);
  if (rel === "") return false;
  let cur = rootAbs;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (errCode(e) === "ENOENT") break; // remaining segments do not exist yet
      return true; // ELOOP, EACCES, ...: fail closed
    }
    if (!st.isSymbolicLink()) continue;
    let target: string;
    try {
      target = fs.readlinkSync(cur);
    } catch {
      return true;
    }
    const targetAbs = path.resolve(path.dirname(cur), target);
    if (!isInside(rootReal, resolveRealPrefix(targetAbs))) return true;
  }
  return false;
}

/**
 * Resolve `rel` inside `repoRoot`, throwing SecurityError if the result (or
 * any existing symlink prefix of it) escapes the repo. Returns the absolute
 * destination path. Callers must still write via atomicWriteFile (rename
 * replaces a final-component symlink instead of following it).
 */
export function assertInsideRepo(repoRoot: string, rel: string): string {
  if (typeof repoRoot !== "string" || repoRoot.length === 0 || repoRoot.includes("\0")) {
    throw new SecurityError("repoRoot must be a non-empty string without NUL");
  }
  const safe = assertSafeRelPath(rel);
  const rootAbs = path.resolve(repoRoot);
  const destAbs = path.resolve(rootAbs, safe);
  if (!isInside(rootAbs, destAbs)) {
    throw new SecurityError(`path escapes repository: ${JSON.stringify(rel)}`);
  }
  const rootReal = resolveRealPrefix(rootAbs);
  if (escapesViaSymlink(rootAbs, rootReal, destAbs)) {
    throw new SecurityError(`path escapes repository through a symlink: ${JSON.stringify(rel)}`);
  }
  return destAbs;
}

function findGitRoot(startDir: string): string | null {
  let cur = startDir;
  for (;;) {
    if (fs.existsSync(path.join(cur, ".git"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Decide whether a symlink at `linkPath` with target `target` may be
 * recreated during restore.
 *
 * With `repoRoot`: relative targets resolve against the link's directory and
 * absolute targets are accepted only if they land inside the repo (checked
 * realpath-aware for existing prefixes).
 *
 * Without `repoRoot`: if `linkPath` is repo-relative, the check is lexical
 * (absolute targets are rejected — containment cannot be proven). If
 * `linkPath` is absolute, the repo root is discovered by walking up to a
 * `.git` entry; if none is found, returns false (fail closed).
 */
export function isSafeSymlinkTarget(linkPath: string, target: string, repoRoot?: string): boolean {
  if (
    typeof linkPath !== "string" ||
    typeof target !== "string" ||
    linkPath.length === 0 ||
    target.length === 0 ||
    linkPath.includes("\0") ||
    target.includes("\0")
  ) {
    return false;
  }

  if (repoRoot === undefined && path.isAbsolute(linkPath)) {
    const gitRoot = findGitRoot(path.dirname(path.resolve(linkPath)));
    if (gitRoot === null) return false;
    return isSafeSymlinkTarget(linkPath, target, gitRoot);
  }

  if (repoRoot !== undefined) {
    if (typeof repoRoot !== "string" || repoRoot.length === 0 || repoRoot.includes("\0")) return false;
    // A Windows-style absolute target on a POSIX host cannot be proven inside.
    if (!path.isAbsolute(target) && (path.win32.isAbsolute(target) || /^[A-Za-z]:/.test(target) || target.startsWith("\\\\"))) {
      return false;
    }
    const rootAbs = path.resolve(repoRoot);
    const linkAbs = path.isAbsolute(linkPath) ? path.resolve(linkPath) : path.resolve(rootAbs, linkPath);
    const linkDir = path.dirname(linkAbs);
    if (!isInside(rootAbs, linkDir)) return false;
    const destAbs = path.resolve(linkDir, target);
    if (!isInside(rootAbs, destAbs)) return false;
    const rootReal = resolveRealPrefix(rootAbs);
    if (escapesViaSymlink(rootAbs, rootReal, destAbs)) return false;
    return isInside(rootReal, resolveRealPrefix(destAbs));
  }

  // Repo-relative lexical mode: linkPath is relative to the repo root.
  if (
    path.posix.isAbsolute(target) ||
    path.win32.isAbsolute(target) ||
    /^[A-Za-z]:/.test(target) ||
    target.startsWith("\\")
  ) {
    return false;
  }
  let safeLink: string;
  try {
    safeLink = assertSafeRelPath(linkPath);
  } catch {
    return false;
  }
  const stack = safeLink.split("/").slice(0, -1);
  for (const seg of target.split(/[\\/]+/)) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return false;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return true;
}

function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // Best effort: some platforms cannot fsync a directory.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Write `data` to `dest` atomically: unique tmp file in the same directory,
 * fsync, rename over dest, fsync the directory. Creates parent directories.
 * `mode` (permission bits) is applied to the tmp file before rename; bits
 * beyond 0o777 (setuid/setgid/sticky) are masked off so a crafted manifest
 * mode can never restore a setuid file. Existing dest mode is NOT preserved
 * when `mode` is omitted — the tmp file gets 0o666 (subject to umask).
 */
export function atomicWriteFile(dest: string, data: Buffer | string, mode?: number): void {
  if (typeof dest !== "string" || dest.length === 0 || dest.includes("\0")) {
    throw new SecurityError("dest must be a non-empty string without NUL");
  }
  if (!Buffer.isBuffer(data) && typeof data !== "string") {
    throw new SecurityError("data must be a Buffer or string");
  }
  if (mode !== undefined && (!Number.isInteger(mode) || mode < 0 || mode > 0o7777)) {
    throw new SecurityError(`invalid mode: ${mode}`);
  }
  const effectiveMode = mode === undefined ? undefined : mode & 0o777;
  const destAbs = path.resolve(dest);
  const dir = path.dirname(destAbs);
  fs.mkdirSync(dir, { recursive: true });

  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
  let fd: number | null = null;
  let tmpPath = "";
  for (let attempt = 0; attempt < 10 && fd === null; attempt++) {
    tmpPath = path.join(dir, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
    try {
      fd = fs.openSync(tmpPath, "wx", effectiveMode ?? 0o666);
    } catch (e) {
      if (errCode(e) !== "EEXIST") throw e;
    }
  }
  if (fd === null) throw new SecurityError(`could not create temporary file in ${dir}`);

  let renamed = false;
  try {
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    if (effectiveMode !== undefined) fs.chmodSync(tmpPath, effectiveMode);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, destAbs);
    renamed = true;
    fsyncDir(dir);
  } catch (e) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* already gone */
      }
    }
    throw e;
  }
}

/** Returned by acquireLock: call it (or `.release()`) to release. Idempotent. */
export interface LockRelease {
  (): void;
  release(): void;
}

interface LockContent {
  pid: number;
  ts: string;
  hostname: string;
}

function readLockContent(lockPath: string): LockContent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o.pid !== "number" || !Number.isInteger(o.pid) || typeof o.hostname !== "string") return null;
  return { pid: o.pid, ts: typeof o.ts === "string" ? o.ts : "", hostname: o.hostname };
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = errCode(e);
    if (code === "ESRCH" || code === "EINVAL") return false;
    return true; // EPERM and anything unexpected: assume alive (fail closed)
  }
}

/**
 * Acquire the exclusive lock `<storeDir>/<name>.lock` (created with `wx`).
 * If a lock file exists: a same-host holder whose pid is alive keeps the
 * lock (LockHeldError); a dead-pid, other-host, or unreadable holder is
 * stale and is unlinked with exactly one retry. The returned release
 * function (also exposed as `.release`) unlinks the lockfile only if its
 * content is still ours.
 *
 * This is an advisory lock between cooperating processes on one machine —
 * see SECURITY.md for residual races.
 */
export function acquireLock(storeDir: string, name: string): LockRelease {
  if (typeof storeDir !== "string" || storeDir.length === 0 || storeDir.includes("\0")) {
    throw new SecurityError("storeDir must be a non-empty string without NUL");
  }
  if (
    typeof name !== "string" ||
    !/^[A-Za-z0-9._-]+$/.test(name) ||
    name === "." ||
    name === ".."
  ) {
    throw new SecurityError(`invalid lock name: ${JSON.stringify(name)}`);
  }
  fs.mkdirSync(storeDir, { recursive: true });
  const lockPath = path.join(storeDir, `${name}.lock`);
  const content: LockContent = { pid: process.pid, ts: new Date().toISOString(), hostname: os.hostname() };
  const payload = JSON.stringify(content) + "\n";

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (e) {
      if (errCode(e) !== "EEXIST") throw e;
      if (attempt === 1) throw new LockHeldError(`lock "${name}" is held by another process`);
      const holder = readLockContent(lockPath);
      if (holder !== null && holder.hostname === content.hostname && pidAlive(holder.pid)) {
        throw new LockHeldError(
          `lock "${name}" is held by pid ${holder.pid} on ${holder.hostname} since ${holder.ts}`,
        );
      }
      if (holder === null) {
        // Unreadable/empty lockfile may be a live creator mid-write; only
        // reclaim it if it is not brand new.
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs < 1000) {
            throw new LockHeldError(`lock "${name}" is being created by another process`);
          }
        } catch (e2) {
          if (e2 instanceof LockHeldError) throw e2;
          if (errCode(e2) !== "ENOENT") throw e2;
          continue; // holder released between open and read; retry create
        }
      }
      // Stale: dead pid, other host, or unreadable old lockfile. Unlink+retry once.
      try {
        fs.unlinkSync(lockPath);
      } catch (e2) {
        if (errCode(e2) !== "ENOENT") throw e2;
      }
      continue;
    }
    if (fd === null) continue; // unreachable unless the catch above falls through

    try {
      const buf = Buffer.from(payload, "utf8");
      let off = 0;
      while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    } catch (e) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* ignore */
      }
      throw e;
    }
    fs.closeSync(fd);

    let released = false;
    const release = (() => {
      if (released) return;
      released = true;
      let raw: string;
      try {
        raw = fs.readFileSync(lockPath, "utf8");
      } catch {
        return; // already gone
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return; // not ours anymore (or unreadable): do not unlink
      }
      const p = parsed as Partial<LockContent>;
      if (p.pid === content.pid && p.ts === content.ts && p.hostname === content.hostname) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          /* already gone */
        }
      }
    }) as LockRelease;
    release.release = release;
    return release;
  }
  throw new LockHeldError(`lock "${name}" is held by another process`);
}

/**
 * Run `fn` while holding lock `<storeDir>/<name>.lock`; release in all
 * cases (after the returned promise settles, if `fn` is async). Returns
 * fn's result.
 */
export function withLock<T>(storeDir: string, name: string, fn: () => T): T {
  const release = acquireLock(storeDir, name);
  let result: T;
  try {
    result = fn();
  } catch (e) {
    release();
    throw e;
  }
  const isThenable =
    (typeof result === "object" && result !== null) || typeof result === "function"
      ? typeof (result as { then?: unknown }).then === "function"
      : false;
  if (isThenable) {
    return (result as unknown as Promise<Awaited<T>>).finally(() => release()) as unknown as T;
  }
  release();
  return result;
}

/**
 * Validate every path in a checkpoint manifest: each `path` (and `from`, if
 * present) must be a safe repo-relative path, and no normalized path may
 * repeat. Throws SecurityError on the first violation — this is the guard
 * against checkpoint poisoning via a crafted manifest. Returns the
 * normalized paths in input order.
 */
export function verifyManifestPaths(manifestFiles: Array<{ path: string }>): string[] {
  if (!Array.isArray(manifestFiles)) throw new SecurityError("manifest files must be an array");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of manifestFiles) {
    if (entry === null || typeof entry !== "object" || typeof entry.path !== "string") {
      throw new SecurityError("manifest entry is missing a string path");
    }
    const normalized = assertSafeRelPath(entry.path);
    const from = (entry as { from?: unknown }).from;
    if (typeof from === "string") {
      assertSafeRelPath(from);
    } else if (from !== undefined) {
      throw new SecurityError(`manifest entry has a non-string rename source for ${JSON.stringify(entry.path)}`);
    }
    if (seen.has(normalized)) {
      throw new SecurityError(`duplicate manifest path: ${JSON.stringify(normalized)}`);
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}
