import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { JournalRecord } from "./types.js";

export interface Store {
  readonly dir: string;
  readonly path: string;
  readonly db: DatabaseSync;
}

export interface JournalSource {
  records: JournalRecord[];
  load(): JournalRecord[];
}

export interface SyncResult {
  operations: number;
  checkpoints: number;
}

export function openStore(dir: string): Store {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "store.sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=FULL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      started_at TEXT,
      ended_at TEXT
    );
    CREATE TABLE IF NOT EXISTS operations (
      op_id TEXT PRIMARY KEY,
      task_id TEXT,
      session_id TEXT,
      op_class TEXT,
      status TEXT,
      idempotency_key TEXT,
      external_id TEXT,
      updated_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_idempotency_key
      ON operations(idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      created_at TEXT,
      head TEXT,
      task_id TEXT
    );
  `);
  return { dir, path: file, db };
}

export function closeStore(store: Store): void {
  store.db.close();
}

/** Alias per spec ("export close"). */
export const close = closeStore;

export function recordSessionStart(
  store: Store,
  sessionId: string,
  taskId: string,
  startedAt: string = new Date().toISOString(),
): void {
  store.db
    .prepare(
      `INSERT INTO sessions(id, task_id, started_at, ended_at) VALUES (?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, started_at = excluded.started_at`,
    )
    .run(sessionId, taskId, startedAt);
}

export function recordSessionEnd(
  store: Store,
  sessionId: string,
  endedAt: string = new Date().toISOString(),
): void {
  store.db
    .prepare(
      `INSERT INTO sessions(id, task_id, started_at, ended_at) VALUES (?, NULL, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET ended_at = excluded.ended_at`,
    )
    .run(sessionId, endedAt);
}

/**
 * Rebuild operations + checkpoints from the journal (authoritative) in one
 * transaction. Sessions are upserted from SESSION_START/END records but
 * existing rows are otherwise preserved.
 * Op status: INTENT=pending, ACK=acked, RESULT=completed,
 * RECONCILE=confirmed|not-executed => reconciled, in-doubt => in-doubt.
 * Checkpoint head is not carried by journal records, so it is stored as NULL
 * and parent_id chains CHECKPOINT records in seq order.
 */
export function syncFromJournal(store: Store, journal: JournalSource): SyncResult {
  const records = journal.records.length ? journal.records : journal.load();
  const db = store.db;
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM operations;");
    db.exec("DELETE FROM checkpoints;");

    const insertOp = db.prepare(
      `INSERT INTO operations(op_id, task_id, session_id, op_class, status, idempotency_key, external_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(op_id) DO UPDATE SET
         task_id = excluded.task_id, session_id = excluded.session_id,
         op_class = excluded.op_class, status = excluded.status,
         idempotency_key = excluded.idempotency_key,
         external_id = excluded.external_id, updated_at = excluded.updated_at`,
    );
    const touchOp = db.prepare("UPDATE operations SET updated_at = ? WHERE op_id = ?");
    const ackOp = db.prepare(
      "UPDATE operations SET status = 'acked', external_id = COALESCE(?, external_id), updated_at = ? WHERE op_id = ?",
    );
    const settleOp = db.prepare("UPDATE operations SET status = ?, updated_at = ? WHERE op_id = ?");
    const reconcileOp = db.prepare(
      "UPDATE operations SET status = ?, external_id = COALESCE(?, external_id), updated_at = ? WHERE op_id = ?",
    );
    const insertCheckpoint = db.prepare(
      "INSERT INTO checkpoints(id, parent_id, created_at, head, task_id) VALUES (?, ?, ?, NULL, ?)",
    );
    const upsertSessionStart = db.prepare(
      `INSERT INTO sessions(id, task_id, started_at, ended_at) VALUES (?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET task_id = excluded.task_id, started_at = excluded.started_at`,
    );
    const upsertSessionEnd = db.prepare(
      `INSERT INTO sessions(id, task_id, started_at, ended_at) VALUES (?, NULL, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET ended_at = excluded.ended_at`,
    );

    let prevCheckpointId: string | null = null;
    for (const r of records) {
      switch (r.kind) {
        case "INTENT":
          insertOp.run(
            r.opId, r.taskId, r.sessionId, r.opClass ?? "A", "pending",
            r.idempotencyKey ?? null, r.externalId ?? null, r.ts,
          );
          break;
        case "ACK":
          ackOp.run(r.externalId ?? null, r.ts, r.opId);
          break;
        case "EFFECT":
          touchOp.run(r.ts, r.opId);
          break;
        case "RESULT":
          settleOp.run("completed", r.ts, r.opId);
          break;
        case "RECONCILE":
          settleOpInPlace(reconcileOp, r);
          break;
        case "CHECKPOINT":
          if (r.checkpointId) {
            insertCheckpoint.run(r.checkpointId, prevCheckpointId, r.ts, r.taskId);
            prevCheckpointId = r.checkpointId;
          }
          break;
        case "SESSION_START":
          upsertSessionStart.run(r.sessionId, r.taskId, r.ts);
          break;
        case "SESSION_END":
          upsertSessionEnd.run(r.sessionId, r.ts);
          break;
      }
    }

    const operations = Number((db.prepare("SELECT COUNT(*) AS n FROM operations").get() as { n: number }).n);
    const checkpoints = Number((db.prepare("SELECT COUNT(*) AS n FROM checkpoints").get() as { n: number }).n);
    db.exec("COMMIT");
    return { operations, checkpoints };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function settleOpInPlace(stmt: ReturnType<DatabaseSync["prepare"]>, r: JournalRecord): void {
  const status = r.outcome === "in-doubt" ? "in-doubt" : "reconciled";
  stmt.run(status, r.externalId ?? null, r.ts, r.opId);
}
