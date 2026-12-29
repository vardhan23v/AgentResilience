import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  assertSafeRelPath,
  assertInsideRepo,
  isSafeSymlinkTarget,
  atomicWriteFile,
  acquireLock,
  withLock,
  verifyManifestPaths,
  SecurityError,
  LockHeldError,
} from "../dist/security.js";

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ares-sec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeLockFile(storeDir, name, content) {
  const p = path.join(storeDir, `${name}.lock`);
  fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content) + "\n");
  return p;
}

// ---------------------------------------------------------------------------
// assertSafeRelPath
// ---------------------------------------------------------------------------

test("assertSafeRelPath rejects traversal and absolute paths", () => {
  const bad = [
    "../x",
    "/abs/path",
    "a/../../b",
    "..",
    "a/../b",
    "..\\x", // windows separator
    "a\\..\\..\\b",
    "C:\\evil",
    "C:/evil",
    "C:evil", // drive-relative
    "\\\\server\\share\\evil", // UNC
    "\\abs", // windows-rooted
    "",
    ".",
    "./",
    "a\0b",
  ];
  for (const p of bad) {
    assert.throws(() => assertSafeRelPath(p), SecurityError, `should reject ${JSON.stringify(p)}`);
  }
});

test("assertSafeRelPath passes and normalizes safe paths", () => {
  assert.equal(assertSafeRelPath("a/b.txt"), "a/b.txt");
  assert.equal(assertSafeRelPath("file.ts"), "file.ts");
  assert.equal(assertSafeRelPath("./a//b"), "a/b");
  assert.equal(assertSafeRelPath("a/./b/./c"), "a/b/c");
  assert.equal(assertSafeRelPath("a\\b\\c.txt"), "a/b/c.txt");
  assert.equal(assertSafeRelPath("a/b/"), "a/b");
  assert.equal(assertSafeRelPath("a..b/x-ty_po.ts"), "a..b/x-ty_po.ts");
});

// ---------------------------------------------------------------------------
// assertInsideRepo (+ symlink escape)
// ---------------------------------------------------------------------------

test("assertInsideRepo resolves safe paths inside the repo", (t) => {
  const root = makeTmp(t);
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  assert.equal(assertInsideRepo(repo, "src/index.ts"), path.resolve(repo, "src/index.ts"));
  assert.throws(() => assertInsideRepo(repo, "../outside"), SecurityError);
  assert.throws(() => assertInsideRepo(repo, "/etc/passwd"), SecurityError);
});

test("assertInsideRepo rejects symlink escapes (dir, file, broken)", (t) => {
  const root = makeTmp(t);
  const repo = path.join(root, "repo");
  const outside = path.join(root, "outside");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "x");

  // Intermediate directory symlink -> outside
  fs.symlinkSync(outside, path.join(repo, "linkdir"), "dir");
  assert.throws(() => assertInsideRepo(repo, "linkdir/secret.txt"), SecurityError);
  assert.throws(() => assertInsideRepo(repo, "linkdir/newfile.txt"), SecurityError);

  // Final-component file symlink -> outside
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "bad.txt"));
  assert.throws(() => assertInsideRepo(repo, "bad.txt"), SecurityError);

  // Broken symlink -> outside (target does not exist yet)
  fs.symlinkSync(path.join(outside, "nope.txt"), path.join(repo, "broken.txt"));
  assert.throws(() => assertInsideRepo(repo, "broken.txt"), SecurityError);
  fs.symlinkSync(path.join(outside, "missing-dir"), path.join(repo, "brokendir"), "dir");
  assert.throws(() => assertInsideRepo(repo, "brokendir/file.txt"), SecurityError);

  // Symlink that stays inside the repo is fine
  const real = path.join(repo, "real");
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(repo, "alias"), "dir");
  assert.equal(assertInsideRepo(repo, "alias/x.txt"), path.resolve(repo, "alias/x.txt"));
});

// ---------------------------------------------------------------------------
// isSafeSymlinkTarget
// ---------------------------------------------------------------------------

test("isSafeSymlinkTarget: repo-relative lexical mode", () => {
  assert.equal(isSafeSymlinkTarget("a/link", "target.txt"), true);
  assert.equal(isSafeSymlinkTarget("a/link", "../shared/x.txt"), true);
  assert.equal(isSafeSymlinkTarget("link", "sub/file"), true);
  assert.equal(isSafeSymlinkTarget("a/link", "../../etc/passwd"), false);
  assert.equal(isSafeSymlinkTarget("link", "../outside"), false);
  assert.equal(isSafeSymlinkTarget("a/link", "..\\..\\evil"), false);
  assert.equal(isSafeSymlinkTarget("link", "/etc/passwd"), false);
  assert.equal(isSafeSymlinkTarget("link", "C:\\evil"), false);
  assert.equal(isSafeSymlinkTarget("link", ""), false);
  assert.equal(isSafeSymlinkTarget("../link", "x"), false);
});

test("isSafeSymlinkTarget: with repoRoot (relative + absolute targets)", (t) => {
  const root = makeTmp(t);
  const repo = path.join(root, "repo");
  const outside = path.join(root, "outside");
  fs.mkdirSync(path.join(repo, "a"), { recursive: true });
  fs.mkdirSync(path.join(repo, "b"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const linkAbs = path.join(repo, "a", "link");

  assert.equal(isSafeSymlinkTarget(linkAbs, "../b/file.txt", repo), true);
  assert.equal(isSafeSymlinkTarget(linkAbs, path.join(repo, "b", "file.txt"), repo), true);
  assert.equal(isSafeSymlinkTarget(linkAbs, "../../etc/passwd", repo), false);
  assert.equal(isSafeSymlinkTarget(linkAbs, path.join(outside, "secret"), repo), false);
  assert.equal(isSafeSymlinkTarget(linkAbs, "/etc/passwd", repo), false);

  // Target path passes through a symlink that escapes the repo
  fs.symlinkSync(outside, path.join(repo, "escape"), "dir");
  assert.equal(isSafeSymlinkTarget(linkAbs, "../escape/evil.txt", repo), false);
});

test("isSafeSymlinkTarget: absolute linkPath discovers repo via .git", (t) => {
  const root = makeTmp(t);
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "a"), { recursive: true });
  const linkAbs = path.join(repo, "a", "link");
  assert.equal(isSafeSymlinkTarget(linkAbs, "../shared.txt"), true);
  assert.equal(isSafeSymlinkTarget(linkAbs, "../../../etc/passwd"), false);
  // No .git anywhere above a bare tmpdir: fail closed rather than guess.
  const bare = path.join(root, "bare");
  fs.mkdirSync(bare);
  assert.equal(isSafeSymlinkTarget(path.join(bare, "link"), "sibling.txt"), false);
});

// ---------------------------------------------------------------------------
// atomicWriteFile
// ---------------------------------------------------------------------------

test("atomicWriteFile creates, overwrites, preserves content and mode", (t) => {
  const dir = makeTmp(t);
  const dest = path.join(dir, "sub", "file.txt"); // parent does not exist yet
  atomicWriteFile(dest, "hello");
  assert.equal(fs.readFileSync(dest, "utf8"), "hello");

  atomicWriteFile(dest, Buffer.from([0x00, 0x01, 0x61]));
  assert.deepEqual(fs.readFileSync(dest), Buffer.from([0x00, 0x01, 0x61]));

  atomicWriteFile(dest, "again", 0o600);
  assert.equal(fs.readFileSync(dest, "utf8"), "again");
  assert.equal(fs.statSync(dest).mode & 0o777, 0o600);

  // Setuid bits are masked off even if a caller passes them.
  atomicWriteFile(dest, "x", 0o4755);
  assert.equal(fs.statSync(dest).mode & 0o777, 0o755);

  const leftovers = fs.readdirSync(path.dirname(dest)).filter((n) => n.startsWith(".tmp-"));
  assert.deepEqual(leftovers, []);
});

test("atomicWriteFile cleans up temp file on failure", (t) => {
  const dir = makeTmp(t);
  const destDir = path.join(dir, "adir");
  fs.mkdirSync(destDir);
  // Renaming a file over an existing directory must fail and leave no tmp.
  assert.throws(() => atomicWriteFile(destDir, "data"));
  const leftovers = fs.readdirSync(dir).filter((n) => n.startsWith(".tmp-"));
  assert.deepEqual(leftovers, []);
});

// ---------------------------------------------------------------------------
// acquireLock / withLock
// ---------------------------------------------------------------------------

test("lock: acquire, second acquire throws while held, release frees it", (t) => {
  const dir = makeTmp(t);
  const release = acquireLock(dir, "recovery");
  assert.equal(fs.existsSync(path.join(dir, "recovery.lock")), true);

  assert.throws(
    () => acquireLock(dir, "recovery"),
    (e) => e instanceof LockHeldError && e instanceof SecurityError && /held by pid/.test(e.message),
  );

  release();
  assert.equal(fs.existsSync(path.join(dir, "recovery.lock")), false);
  release(); // idempotent

  const release2 = acquireLock(dir, "recovery");
  release2.release(); // object-style release also works
  assert.equal(fs.existsSync(path.join(dir, "recovery.lock")), false);
});

test("lock: release does not unlink a lockfile that is no longer ours", (t) => {
  const dir = makeTmp(t);
  const release = acquireLock(dir, "job");
  // Someone else replaced the lockfile content.
  writeLockFile(dir, "job", { pid: 424242, ts: new Date().toISOString(), hostname: os.hostname() });
  release();
  assert.equal(fs.existsSync(path.join(dir, "job.lock")), true);
});

test("lock: dead holder's lock is reclaimed (stale)", (t) => {
  const dir = makeTmp(t);
  const child = spawnSync(process.execPath, ["-e", ""]);
  const deadPid = child.pid ?? 999999999; // just-exited child: pid is dead
  writeLockFile(dir, "job", { pid: deadPid, ts: "2020-01-01T00:00:00.000Z", hostname: os.hostname() });
  const release = acquireLock(dir, "job"); // must not throw
  const content = JSON.parse(fs.readFileSync(path.join(dir, "job.lock"), "utf8"));
  assert.equal(content.pid, process.pid);
  release();
});

test("lock: other-host holder is treated as stale (same-host only)", (t) => {
  const dir = makeTmp(t);
  writeLockFile(dir, "job", {
    pid: process.pid, // alive here, but recorded for a different host
    ts: new Date().toISOString(),
    hostname: "definitely-other-host",
  });
  const release = acquireLock(dir, "job");
  release();
});

test("lock: invalid names rejected", (t) => {
  const dir = makeTmp(t);
  for (const bad of ["", "../evil", "a/b", "a\\b", ".."]) {
    assert.throws(() => acquireLock(dir, bad), SecurityError, JSON.stringify(bad));
  }
});

test("withLock holds during fn (sync + async), returns value, releases after", async (t) => {
  const dir = makeTmp(t);

  const v = withLock(dir, "job", () => {
    assert.throws(() => acquireLock(dir, "job"), LockHeldError);
    return 42;
  });
  assert.equal(v, 42);

  const sentinel = new Error("boom");
  assert.throws(
    () =>
      withLock(dir, "job", () => {
        throw sentinel;
      }),
    (e) => e === sentinel,
  );
  // Lock was released despite the throw:
  const release = acquireLock(dir, "job");
  release();

  const av = await withLock(dir, "job", async () => {
    assert.throws(() => acquireLock(dir, "job"), LockHeldError);
    return "async-ok";
  });
  assert.equal(av, "async-ok");
  const release2 = acquireLock(dir, "job");
  release2();
});

// ---------------------------------------------------------------------------
// verifyManifestPaths
// ---------------------------------------------------------------------------

test("verifyManifestPaths accepts safe manifests and normalizes", () => {
  const out = verifyManifestPaths([
    { path: "src/index.ts" },
    { path: "./a//b.txt" },
    { path: "docs/readme.md" },
  ]);
  assert.deepEqual(out, ["src/index.ts", "a/b.txt", "docs/readme.md"]);
  assert.deepEqual(verifyManifestPaths([]), []);
});

test("verifyManifestPaths rejects duplicates (checkpoint poisoning guard)", () => {
  assert.throws(() => verifyManifestPaths([{ path: "a/b" }, { path: "a/b" }]), SecurityError);
  // Duplicates after normalization count too.
  assert.throws(() => verifyManifestPaths([{ path: "a/b" }, { path: "a//b" }]), SecurityError);
  assert.throws(() => verifyManifestPaths([{ path: "a/./b" }, { path: "a/b" }]), /duplicate/);
});

test("verifyManifestPaths rejects traversal entries and bad rename sources", () => {
  assert.throws(() => verifyManifestPaths([{ path: "../evil" }]), SecurityError);
  assert.throws(() => verifyManifestPaths([{ path: "/abs" }]), SecurityError);
  assert.throws(() => verifyManifestPaths([{ path: "ok.txt", from: "../evil.txt" }]), SecurityError);
  assert.deepEqual(verifyManifestPaths([{ path: "new.txt", from: "old.txt" }]), ["new.txt"]);
});
