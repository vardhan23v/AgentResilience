import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Journal } from '../dist/journal.js';
import { captureCheckpoint } from '../dist/checkpoint.js';
import { analyzeConsistency, restoreToWorktree } from '../dist/recovery.js';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'worker.mjs');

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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ares-fault-'));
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
// Baseline commit, checkpointed modifications, capture. Returns {repo, manifest}.
async function setupCheckpointedRepo(t, files) {
  const repo = makeRepo(t);
  for (const [rel, content] of Object.entries(files.baseline)) writeFile(repo, rel, content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'baseline']);
  for (const [rel, content] of Object.entries(files.checkpoint)) writeFile(repo, rel, content);

  const journal = freshJournal(repo);
  let manifest;
  try {
    manifest = await captureCheckpoint(repo, journal, { taskId: 'task-1', sessionId: 'sess-1', note: 'pre-fault' });
  } finally {
    journal.close();
  }
  return { repo, manifest };
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Spawn worker, poll for its ready-marker (max 5s), then SIGKILL it for real
// and await the exit event (asserting death by SIGKILL, not a clean exit).
async function spawnKillAfterMarker(t, repo, mode, markerName) {
  const child = spawn(process.execPath, [WORKER, repo, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });

  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  const marker = path.join(repo, markerName);
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(marker)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker (${mode}) exited before writing ${markerName}: ${stderr}`);
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`timed out waiting for ${markerName} from worker (${mode}): ${stderr}`);
    }
    await delay(25);
  }

  child.kill('SIGKILL');
  const { code, signal } = await exitPromise;
  assert.equal(signal, 'SIGKILL', `worker should die by SIGKILL (code=${code}, signal=${signal}): ${stderr}`);
  assert.equal(code, null);
}

test('kill-after-intent (class C): fresh journal shows in-doubt op with idempotency key preserved', { timeout: 15000 }, async (t) => {
  const { repo } = await setupCheckpointedRepo(t, {
    baseline: { 'a.txt': 'base\n' },
    checkpoint: { 'a.txt': 'checkpoint\n' },
  });

  await spawnKillAfterMarker(t, repo, 'kill-after-intent', '.worker-ready');

  const journal = freshJournal(repo);
  let report;
  try {
    const pending = journal.pendingOps();
    const op = pending.find((p) => p.opClass === 'C');
    assert.ok(op, `expected a pending class-C op, got: ${JSON.stringify(pending)}`);
    assert.equal(op.status, 'in-doubt');
    assert.equal(op.intent, 'external-write');
    assert.equal(op.idempotencyKey, 'k1', 'idempotencyKey must survive the crash');
    assert.equal(op.hasAck, false);

    report = await analyzeConsistency(repo, journal);
  } finally {
    journal.close();
  }
  assert.ok(
    report.inDoubt?.some((p) => p.idempotencyKey === 'k1'),
    `analyzeConsistency should flag the class-C op in-doubt: ${JSON.stringify(report.inDoubt)}`,
  );
  assert.ok(
    report.pendingOps?.some((p) => p.opClass === 'C' && p.status === 'in-doubt'),
    `pendingOps should contain the in-doubt class-C op: ${JSON.stringify(report.pendingOps)}`,
  );
});

test('kill-after-write-before-result (class A): pending (not in-doubt); analyze flags drift + pending', { timeout: 15000 }, async (t) => {
  const { repo } = await setupCheckpointedRepo(t, {
    baseline: { 'a.txt': 'base\n' },
    checkpoint: { 'a.txt': 'checkpoint\n' },
  });

  await spawnKillAfterMarker(t, repo, 'kill-after-write-before-result', '.worker-ready2');
  assert.equal(fs.readFileSync(path.join(repo, 'work.txt'), 'utf8'), 'partial');

  const journal = freshJournal(repo);
  let report;
  try {
    const pending = journal.pendingOps();
    const op = pending.find((p) => p.opClass === 'A');
    assert.ok(op, `expected a pending class-A op, got: ${JSON.stringify(pending)}`);
    assert.equal(op.status, 'pending', 'class A without ACK is pending, not in-doubt');
    assert.ok(!pending.some((p) => p.status === 'in-doubt'), 'no op should be in-doubt');

    report = await analyzeConsistency(repo, journal);
  } finally {
    journal.close();
  }
  assert.ok(
    report.drift.some((d) => d.path === 'work.txt'),
    `drift should list work.txt: ${JSON.stringify(report.drift)}`,
  );
  assert.ok(
    report.pendingOps.some((p) => p.opClass === 'A'),
    `pendingOps should contain the class-A op: ${JSON.stringify(report.pendingOps)}`,
  );
  assert.ok(
    !report.inDoubt.some((p) => p.opClass === 'A'),
    `class-A op must not be in-doubt: ${JSON.stringify(report.inDoubt)}`,
  );
  assert.notEqual(report.verdict, 'consistent');
  assert.notEqual(report.verdict, 'corrupt');
});

test('golden compare: after kill-after-write, restored worktree hashes == checkpoint manifest hashes', { timeout: 15000 }, async (t) => {
  const { repo, manifest } = await setupCheckpointedRepo(t, {
    baseline: { 'a.txt': 'base\n', 'b.txt': 'b-base\n' },
    checkpoint: { 'a.txt': 'golden\n', 'c.txt': 'c-golden\n' },
  });

  // Crash mid-work: leaves drift (work.txt) + a pending class-A op behind.
  await spawnKillAfterMarker(t, repo, 'kill-after-write-before-result', '.worker-ready2');

  const intoDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ares-golden-')), 'worktree');
  t.after(() => fs.rmSync(path.dirname(intoDir), { recursive: true, force: true }));
  fs.mkdirSync(intoDir, { recursive: true });

  const journal = freshJournal(repo);
  let recovery;
  try {
    recovery = await restoreToWorktree(repo, journal, manifest.id, intoDir);
  } finally {
    journal.close();
  }
  assert.equal(recovery.verified, true, `hashMismatches=${JSON.stringify(recovery.hashMismatches)}`);
  assert.deepEqual(recovery.hashMismatches, []);

  // Clean-run equivalence: restored tree hashes exactly match the manifest.
  for (const f of manifest.files.filter((e) => e.sha256)) {
    const restoredPath = path.join(intoDir, f.path);
    assert.ok(fs.existsSync(restoredPath), `restored file missing: ${f.path}`);
    assert.equal(sha256(fs.readFileSync(restoredPath)), f.sha256, `golden hash mismatch for ${f.path}`);
  }
  assert.equal(fs.readFileSync(path.join(intoDir, 'a.txt'), 'utf8'), 'golden\n');
  assert.equal(fs.readFileSync(path.join(intoDir, 'c.txt'), 'utf8'), 'c-golden\n');
  // Post-checkpoint drift from the killed worker is not part of the golden state.
  assert.ok(!fs.existsSync(path.join(intoDir, 'work.txt')), 'work.txt (post-checkpoint drift) must not be restored');
});
