import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Journal, JournalCorruptionError } from '../dist/journal.js';

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ares-journal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, '.agentresilience');
}

function freshJournal(store) {
  const j = new Journal(store);
  j.load();
  return j;
}

test('append + reload: hash chain intact, records preserved', { timeout: 15000 }, async (t) => {
  const store = makeStore(t);

  const empty = freshJournal(store);
  assert.deepEqual(empty.records, []);
  assert.equal(empty.tornTail, false);
  assert.equal(empty.lastSeq(), 0);
  empty.close();

  const j = new Journal(store);
  j.load();
  const r0 = j.append({ opId: randomUUID(), taskId: 'task-1', sessionId: 'sess-1', kind: 'SESSION_START' });
  const r1 = j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'A', intent: 'edit file', idempotencyKey: 'idem-1' });
  const r2 = j.recordEffect(r1.opId, 'task-1', 'sess-1');
  const r3 = j.recordResult(r1.opId, 'task-1', 'sess-1', 'done');
  j.close();

  assert.equal(r0.prevHash, 'GENESIS');
  assert.equal(r1.prevHash, r0.hash);
  assert.equal(r2.prevHash, r1.hash);
  assert.equal(r3.prevHash, r2.hash);
  assert.deepEqual([r0.seq, r1.seq, r2.seq, r3.seq], [1, 2, 3, 4]);

  const j2 = freshJournal(store);
  assert.equal(j2.tornTail, false);
  assert.equal(j2.records.length, 4);
  assert.equal(j2.lastSeq(), 4);
  assert.deepEqual(j2.records.map((r) => r.seq), [1, 2, 3, 4]);
  assert.deepEqual(j2.records.map((r) => r.hash), [r0.hash, r1.hash, r2.hash, r3.hash]);
  assert.equal(j2.records[1].intent, 'edit file');
  assert.equal(j2.records[1].idempotencyKey, 'idem-1');
  assert.equal(j2.records[3].outcome, 'done');
  // RESULT settled the class-A op.
  assert.deepEqual(j2.pendingOps(), []);
  j2.close();
});

test('torn tail: partial final line sets tornTail, earlier records intact', { timeout: 15000 }, async (t) => {
  const store = makeStore(t);
  const j = new Journal(store);
  j.load();
  const r1 = j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'A', intent: 'first' });
  const r2 = j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'B', intent: 'second' });
  j.close();

  // Simulate a crash mid-append: garbage partial line, no trailing newline.
  fs.appendFileSync(path.join(store, 'journal.jsonl'), '{"seq":99,"opId":"tor');

  const j2 = freshJournal(store);
  assert.equal(j2.tornTail, true);
  assert.equal(j2.records.length, 2);
  assert.equal(j2.lastSeq(), 2);
  assert.deepEqual(j2.records.map((r) => r.opId), [r1.opId, r2.opId]);
  assert.deepEqual(j2.records.map((r) => r.intent), ['first', 'second']);
  j2.close();
});

test('mid-file corruption: flipped char in line 1 throws JournalCorruptionError', { timeout: 15000 }, async (t) => {
  const store = makeStore(t);
  const j = new Journal(store);
  j.load();
  j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'A', intent: 'first' });
  j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'A', intent: 'second' });
  j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'A', intent: 'third' });
  j.close();

  const file = path.join(store, 'journal.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  assert.ok(lines[0].includes('task-1'));
  lines[0] = lines[0].replace('task-1', 'task-9'); // one-char flip -> hash mismatch at seq 1
  fs.writeFileSync(file, lines.join('\n'));

  const j2 = new Journal(store);
  let err = null;
  try { j2.load(); } catch (e) { err = e; }
  assert.ok(err instanceof JournalCorruptionError, `expected JournalCorruptionError, got ${err}`);
  assert.equal(err.seq, 1);
});

test('class C pending is in-doubt without ACK; ACK clears in-doubt; RESULT settles', { timeout: 15000 }, async (t) => {
  const store = makeStore(t);
  const j = new Journal(store);
  j.load();
  const rec = j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'C', intent: 'external-write', idempotencyKey: 'k1' });

  let pending = j.pendingOps();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].opId, rec.opId);
  assert.equal(pending[0].opClass, 'C');
  assert.equal(pending[0].status, 'in-doubt');
  assert.equal(pending[0].hasAck, false);
  assert.equal(pending[0].idempotencyKey, 'k1');

  j.recordAck(rec.opId, 'task-1', 'sess-1', 'ext-123', 'receipt-1');
  pending = j.pendingOps();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'pending'); // acked, no longer in-doubt
  assert.notEqual(pending[0].status, 'in-doubt');
  assert.equal(pending[0].hasAck, true);
  assert.equal(pending[0].externalId, 'ext-123');

  j.recordResult(rec.opId, 'task-1', 'sess-1', 'ok');
  assert.deepEqual(j.pendingOps(), []);
  j.close();

  const j2 = freshJournal(store);
  assert.deepEqual(j2.pendingOps(), []);
  j2.close();
});

test('RECONCILE settles an in-doubt class C op', { timeout: 15000 }, async (t) => {
  const store = makeStore(t);
  const j = new Journal(store);
  j.load();
  const rec = j.beginOp({ taskId: 'task-1', sessionId: 'sess-1', opClass: 'C', intent: 'external-write', idempotencyKey: 'k2' });
  assert.equal(j.pendingOps()[0].status, 'in-doubt');

  j.reconcile(rec.opId, 'task-1', 'sess-1', 'not-executed');
  assert.deepEqual(j.pendingOps(), []);
  j.close();

  const j2 = freshJournal(store);
  assert.deepEqual(j2.pendingOps(), []);
  j2.close();
});
