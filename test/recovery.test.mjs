import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Journal } from '../dist/journal.js';
import { captureCheckpoint, storeDir } from '../dist/checkpoint.js';
import { analyzeConsistency, restoreToWorktree, restoreInPlace } from '../dist/recovery.js';

// Assumed signatures (per brief):
//   analyzeConsistency(repoRoot, journal) -> ConsistencyReport
//   restoreToWorktree(repoRoot, journal, checkpointId, intoDir) -> RecoveryReport
//   restoreInPlace(repoRoot, journal, checkpointId, {files?, authorized}) -> RecoveryReport (throws/rejects if !authorized)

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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ares-recovery-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  return repo;
}
function freshJournal(repo) {
  const j = new Journal(path.join(repo, '.agentresilience'));
  j.load();
  return j;
}
async function setupCheckpointedRepo(t) {
  const repo = makeRepo(t);
  writeFile(repo, 'a.txt', 'one\n');
  writeFile(repo, 'b.txt', 'b-baseline\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'baseline']);

  // Checkpoint state: a.txt modified, c.txt added (untracked).
  writeFile(repo, 'a.txt', 'two\n');
  writeFile(repo, 'c.txt', 'c-checkpoint\n');

  const journal = freshJournal(repo);
  let manifest;
  try {
    manifest = await captureCheckpoint(repo, journal, { taskId: 'task-1', sessionId: 'sess-1', note: 'recovery-base' });
  } finally {
    journal.close();
  }
  return { repo, manifest };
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

test('drift after checkpoint: analyzeConsistency verdict drifted; restoreToWorktree reproduces manifest exactly', { timeout: 15000 }, async (t) => {
  const { repo, manifest } = await setupCheckpointedRepo(t);

  // Drift: modify a checkpointed file further.
  writeFile(repo, 'a.txt', 'drifted\n');

  const journal = freshJournal(repo);
  let report;
  try {
    report = await analyzeConsistency(repo, journal);
  } finally {
    journal.close();
  }
  assert.equal(report.verdict, 'drifted', `verdict=${report.verdict} drift=${JSON.stringify(report.drift)}`);
  assert.equal(report.lastCheckpointId, manifest.id);
  assert.ok(
    report.drift.some((d) => d.path === 'a.txt'),
    `drift should list a.txt: ${JSON.stringify(report.drift)}`,
  );
  assert.deepEqual(report.inDoubt, []);

  // Restore into a fresh worktree dir (repo itself untouched by this mode).
  const intoDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ares-restored-')), 'worktree');
  t.after(() => fs.rmSync(path.dirname(intoDir), { recursive: true, force: true }));
  fs.mkdirSync(intoDir, { recursive: true });

  const journal2 = freshJournal(repo);
  let recovery;
  try {
    recovery = await restoreToWorktree(repo, journal2, manifest.id, intoDir);
  } finally {
    journal2.close();
  }
  assert.equal(recovery.checkpointId, manifest.id);
  assert.equal(recovery.mode, 'worktree');
  assert.equal(recovery.verified, true, `hashMismatches=${JSON.stringify(recovery.hashMismatches)}`);
  assert.deepEqual(recovery.hashMismatches, []);

  // Every non-deleted manifest file is present with the manifest hash.
  for (const f of manifest.files.filter((e) => e.sha256)) {
    const restoredPath = path.join(intoDir, f.path);
    assert.ok(fs.existsSync(restoredPath), `restored file missing: ${f.path}`);
    assert.equal(sha256(fs.readFileSync(restoredPath)), f.sha256, `hash mismatch for ${f.path}`);
  }
  // Exact contents: checkpoint versions, not the drifted worktree version.
  assert.equal(fs.readFileSync(path.join(intoDir, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(fs.readFileSync(path.join(intoDir, 'c.txt'), 'utf8'), 'c-checkpoint\n');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'drifted\n', 'source repo untouched');
});

test('restoreInPlace without authorization rejects and changes nothing; with authorization restores and quarantines prior content', { timeout: 15000 }, async (t) => {
  const { repo, manifest } = await setupCheckpointedRepo(t);
  writeFile(repo, 'a.txt', 'drifted\n');

  const journal = freshJournal(repo);
  try {
    await assert.rejects(async () => {
      await restoreInPlace(repo, journal, manifest.id, { authorized: false });
    });
  } finally {
    journal.close();
  }
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'drifted\n', 'unauthorized restore must not modify files');

  const journal2 = freshJournal(repo);
  let recovery;
  try {
    recovery = await restoreInPlace(repo, journal2, manifest.id, { authorized: true });
  } finally {
    journal2.close();
  }
  assert.equal(recovery.checkpointId, manifest.id);
  assert.equal(recovery.mode, 'in-place');
  assert.equal(recovery.verified, true, `hashMismatches=${JSON.stringify(recovery.hashMismatches)}`);
  assert.deepEqual(recovery.hashMismatches, []);
  assert.ok(recovery.restored.includes('a.txt'), `restored should include a.txt: ${JSON.stringify(recovery.restored)}`);

  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(fs.readFileSync(path.join(repo, 'c.txt'), 'utf8'), 'c-checkpoint\n');

  // The pre-restore (drifted) content must survive in a quarantine copy under the store.
  const quarantined = walkFiles(storeSearchRoot(repo)).filter((p) => {
    try { return fs.readFileSync(p, 'utf8') === 'drifted\n'; } catch { return false; }
  });
  assert.ok(quarantined.length > 0, 'prior content not found anywhere under the store');
  assert.ok(
    quarantined.some((p) => /quarantine/i.test(p)),
    `prior content should be in a quarantine dir, found: ${quarantined}`,
  );
});
