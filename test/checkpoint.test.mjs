import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Journal } from '../dist/journal.js';
import { captureCheckpoint, loadManifest, verifyCheckpoint, listCheckpoints, storeDir } from '../dist/checkpoint.js';

// Assumed signatures (per brief):
//   captureCheckpoint(repoRoot, journal, {taskId, sessionId, note}) -> manifest
//   loadManifest(repoRoot, checkpointId) -> manifest
//   verifyCheckpoint(repoRoot, checkpointId) -> {ok, missing, mismatches}
//   listCheckpoints(repoRoot) -> manifests | ids
//   storeDir(repoRoot) -> <repo>/.agentresilience (or a subdir of it)

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}
function writeFile(repo, rel, content) {
  const p = path.join(repo, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}
function makeRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ares-checkpoint-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  return repo;
}
function commitBaseline(repo, files) {
  for (const [rel, content] of Object.entries(files)) writeFile(repo, rel, content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'baseline']);
}
async function capture(repo, note) {
  const journal = new Journal(path.join(repo, '.agentresilience'));
  journal.load();
  try {
    return await captureCheckpoint(repo, journal, { taskId: 'task-1', sessionId: 'sess-1', note });
  } finally {
    journal.close();
  }
}
function entryByPath(manifest, p) {
  return manifest.files.find((f) => f.path === p);
}
function walkFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else if (ent.isFile()) out.push(p);
  }
  return out.sort();
}
// Blobs may sit in storeDir(repo) itself or a sibling dir under .agentresilience/.
function storeSearchRoot(repo) {
  const def = path.join(repo, '.agentresilience');
  try {
    const sd = storeDir(repo);
    if (sd === def || sd.startsWith(def + path.sep)) return def;
    return sd;
  } catch {
    return def;
  }
}
// Blob files for one sha: content-addressed by name and/or by exact content.
function blobPathsForSha(repo, sha) {
  return walkFiles(storeSearchRoot(repo)).filter((p) => {
    if (path.basename(p).includes(sha)) return true;
    try { return sha256(fs.readFileSync(p)) === sha; } catch { return false; }
  });
}
function allBlobPaths(repo, manifest) {
  const shas = new Set(manifest.files.filter((f) => f.sha256).map((f) => f.sha256));
  return walkFiles(storeSearchRoot(repo)).filter((p) => {
    if ([...shas].some((s) => path.basename(p).includes(s))) return true;
    try { return shas.has(sha256(fs.readFileSync(p))); } catch { return false; }
  });
}

test('capture records modified/deleted/untracked/renamed; verify ok; load/list roundtrip', { timeout: 15000 }, async (t) => {
  const repo = makeRepo(t);
  commitBaseline(repo, {
    'modified.txt': 'base-modified\n',
    'deleted.txt': 'to-delete\n',
    'old-name.txt': 'rename-me\n',
    'unchanged.txt': 'unchanged\n',
  });
  // Drift vs HEAD: modify one, delete one, rename one, add one untracked.
  // `git mv` (staged) so porcelain deterministically reports a rename;
  // a plain worktree mv shows up as deleted + untracked instead.
  writeFile(repo, 'modified.txt', 'modified-content\n');
  fs.rmSync(path.join(repo, 'deleted.txt'));
  git(repo, ['mv', 'old-name.txt', 'new-name.txt']);
  writeFile(repo, 'untracked.txt', 'untracked-content\n');

  const manifest = await capture(repo, 'first');
  assert.ok(manifest.id, 'manifest has an id');
  assert.ok(Array.isArray(manifest.files));

  const modified = entryByPath(manifest, 'modified.txt');
  assert.ok(modified, 'modified.txt in manifest');
  assert.equal(modified.status, 'modified');
  assert.equal(modified.sha256, sha256('modified-content\n'));

  const deleted = entryByPath(manifest, 'deleted.txt');
  assert.ok(deleted, 'deleted.txt in manifest');
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.sha256, undefined);

  const untracked = entryByPath(manifest, 'untracked.txt');
  assert.ok(untracked, 'untracked.txt in manifest');
  assert.ok(['untracked', 'added'].includes(untracked.status), `unexpected status ${untracked.status}`);
  assert.equal(untracked.sha256, sha256('untracked-content\n'));

  const renamed = entryByPath(manifest, 'new-name.txt');
  assert.ok(renamed, 'new-name.txt in manifest');
  assert.equal(renamed.status, 'renamed');
  if (renamed.from !== undefined) assert.equal(renamed.from, 'old-name.txt');
  assert.equal(renamed.sha256, sha256('rename-me\n'));

  const result = await verifyCheckpoint(repo, manifest.id);
  assert.equal(result.ok, true, `verify failed: ${JSON.stringify(result)}`);
  assert.ok(!result.missing?.length, 'nothing missing');
  assert.ok(!result.mismatches?.length, 'no mismatches');

  const loaded = await loadManifest(repo, manifest.id);
  assert.equal(loaded.id, manifest.id);
  assert.deepEqual(
    loaded.files.map((f) => f.path).sort(),
    manifest.files.map((f) => f.path).sort(),
  );

  const listed = await listCheckpoints(repo);
  const ids = listed.map((e) => (typeof e === 'string' ? e : e.id));
  assert.ok(ids.includes(manifest.id), `listCheckpoints missing ${manifest.id}: ${ids}`);
});

test('incremental: unchanged file reuses its blob (same path, same mtime); only changed file adds a blob', { timeout: 15000 }, async (t) => {
  const repo = makeRepo(t);
  commitBaseline(repo, {
    'stable.txt': 'stable-base\n',
    'changing.txt': 'changing-base\n',
  });
  writeFile(repo, 'stable.txt', 'stable-v1\n');
  writeFile(repo, 'changing.txt', 'changing-v1\n');

  const m1 = await capture(repo, 'v1');
  const stable1 = entryByPath(m1, 'stable.txt');
  assert.ok(stable1?.sha256, 'stable.txt captured with a hash');
  const stableBlobs1 = blobPathsForSha(repo, stable1.sha256);
  assert.ok(stableBlobs1.length > 0, 'a blob file exists for stable.txt');
  const stableBefore = stableBlobs1.map((p) => ({ p, mtimeMs: fs.statSync(p).mtimeMs, size: fs.statSync(p).size }));
  const totalBlobs1 = allBlobPaths(repo, m1).length;
  assert.ok(totalBlobs1 > 0);

  // Change only the other file; stable.txt is unchanged between captures.
  writeFile(repo, 'changing.txt', 'changing-v2\n');
  const m2 = await capture(repo, 'v2');
  assert.notEqual(m2.id, m1.id);

  const stable2 = entryByPath(m2, 'stable.txt');
  assert.equal(stable2.sha256, stable1.sha256);

  const stableBlobs2 = blobPathsForSha(repo, stable1.sha256);
  assert.deepEqual(stableBlobs2.sort(), stableBlobs1.sort(), 'same content-addressed blob path(s) for unchanged file');
  for (const before of stableBefore) {
    const after = fs.statSync(before.p);
    assert.equal(after.mtimeMs, before.mtimeMs, `blob not rewritten: ${before.p}`);
    assert.equal(after.size, before.size);
  }

  // Count the on-disk blob store (allBlobPaths only counts blobs the given
  // manifest references): stable-v1 + changing-v1 (retained for lineage) + changing-v2.
  const diskBlobs = walkFiles(storeSearchRoot(repo)).filter((p) => /^[0-9a-f]{64}$/.test(path.basename(p)));
  assert.equal(diskBlobs.length, totalBlobs1 + 1, 'exactly one new blob on disk (for changing-v2)');
  assert.equal(allBlobPaths(repo, m2).length, 2, 'm2 references stable-v1 and changing-v2');
});

test('tampered blob makes verifyCheckpoint fail with mismatches', { timeout: 15000 }, async (t) => {
  const repo = makeRepo(t);
  commitBaseline(repo, { 'victim.txt': 'victim-base\n' });
  writeFile(repo, 'victim.txt', 'victim-v1\n');

  const manifest = await capture(repo, 'victim');
  const entry = entryByPath(manifest, 'victim.txt');
  assert.ok(entry?.sha256);

  const okBefore = await verifyCheckpoint(repo, manifest.id);
  assert.equal(okBefore.ok, true, `pre-tamper verify failed: ${JSON.stringify(okBefore)}`);

  const blobs = blobPathsForSha(repo, entry.sha256);
  assert.ok(blobs.length > 0, 'blob file found to tamper');
  fs.writeFileSync(blobs[0], 'tampered\n');

  const result = await verifyCheckpoint(repo, manifest.id);
  assert.equal(result.ok, false, `verify should fail after tamper: ${JSON.stringify(result)}`);
  const flagged = [...(result.mismatches ?? []), ...(result.missing ?? [])];
  assert.ok(flagged.length > 0, 'tamper reported in mismatches/missing');
  const flaggedText = JSON.stringify(flagged);
  assert.ok(
    flaggedText.includes('victim.txt') || flaggedText.includes(entry.sha256),
    `failure should identify victim.txt / its hash, got: ${flaggedText}`,
  );
});
