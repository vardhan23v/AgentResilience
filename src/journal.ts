import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { JournalKind, JournalRecord, OpClass, PendingOp } from "./types.js";

// Append-only, hash-chained JSONL journal. Durability contract:
//  - each record is one line ending in "\n", written with a single writeSync + fsyncSync
//    before append() returns (caller may perform the operation only after this returns)
//  - a torn final line (crash mid-write) is reported as `tornTail`, never silently dropped
//  - corruption anywhere except the final line is a hard error (earlier records are authoritative)
export class JournalCorruptionError extends Error {
  readonly seq: number;
  constructor(seq: number, msg: string) { super(msg); this.seq = seq; }
}

export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const keys = Object.keys(v as object).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical((v as Record<string, unknown>)[k])).join(",") + "}";
}

export function recordHash(r: Omit<JournalRecord, "hash">): string {
  return createHash("sha256").update(canonical(r)).digest("hex");
}

const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|auth|credential|private[_-]?key)/i;
export function redactSecrets(text: string): string {
  return text.replace(/([A-Za-z0-9_-]*(?:token|secret|password|api[_-]?key|credential)[A-Za-z0-9_-]*\s*[:=]\s*)\S+/gi, "$1<redacted>");
}
export function redactValue(v: unknown): unknown {
  if (typeof v === "string") return redactSecrets(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = SECRET_KEY.test(k) ? "<redacted>" : redactValue(val);
    return out;
  }
  return v;
}

export interface OpBeginInput {
  taskId: string; sessionId: string; opClass: OpClass;
  intent: string; idempotencyKey?: string; inputDigest?: string;
}

export class Journal {
  readonly file: string;
  records: JournalRecord[] = [];
  tornTail = false;
  private fd: number | null = null;

  constructor(storeDir: string) {
    this.file = path.join(storeDir, "journal.jsonl");
    fs.mkdirSync(storeDir, { recursive: true });
  }

  private loaded = false;
  private goodBytes = 0; // byte offset just past the last valid record line

  load(): JournalRecord[] {
    this.records = []; this.tornTail = false; this.goodBytes = 0; this.loaded = true;
    if (!fs.existsSync(this.file)) return this.records;
    const raw = fs.readFileSync(this.file, "utf8");
    const lines = raw.split("\n");
    const endsWithNewline = raw.endsWith("\n");
    let prevHash = "GENESIS";
    let seq = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isLast = i === lines.length - 1;
      if (line === "") { if (isLast) break; continue; }
      seq++;
      let rec: JournalRecord;
      try { rec = JSON.parse(line) as JournalRecord; }
      catch {
        if (isLast) { this.tornTail = true; break; } // torn tail: crash mid-append
        throw new JournalCorruptionError(seq, `journal: unparseable record at seq ${seq}`);
      }
      const { hash, ...rest } = rec;
      if (rec.seq !== seq) throw new JournalCorruptionError(seq, `journal: seq gap at ${seq}, got ${rec.seq}`);
      if (rec.prevHash !== prevHash) throw new JournalCorruptionError(seq, `journal: hash-chain break at seq ${seq} (earlier corruption)`);
      if (recordHash(rest) !== hash) throw new JournalCorruptionError(seq, `journal: hash mismatch at seq ${seq}`);
      prevHash = hash;
      this.records.push(rec);
      this.goodBytes += Buffer.byteLength(line, "utf8") + 1; // + "\n"
    }
    if (!endsWithNewline && !this.tornTail && lines[lines.length - 1] !== "") this.tornTail = true;
    return this.records;
  }

  /** Append one record; fsync before returning. Returns the stored record. */
  append(partial: Omit<JournalRecord, "seq" | "hash" | "prevHash" | "ts"> & { ts?: string }): JournalRecord {
    if (!this.loaded) this.load();
    if (this.fd === null) {
      // A torn tail never fsynced, so it never committed: truncate before appending
      // or the new record would glue onto the partial line.
      if (this.tornTail && fs.existsSync(this.file)) {
        fs.truncateSync(this.file, this.goodBytes);
        this.tornTail = false;
      }
      const existed = fs.existsSync(this.file);
      this.fd = fs.openSync(this.file, "a");
      if (!existed) { // durably record the file's existence
        const dirFd = fs.openSync(path.dirname(this.file), "r");
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      }
    }
    const prev = this.records[this.records.length - 1];
    const base: Omit<JournalRecord, "hash"> = {
      ...partial, seq: this.records.length + 1,
      ts: partial.ts ?? new Date().toISOString(),
      prevHash: prev ? prev.hash : "GENESIS",
    };
    const rec: JournalRecord = { ...base, hash: recordHash(base) };
    const buf = Buffer.from(JSON.stringify(rec) + "\n", "utf8");
    let off = 0;
    while (off < buf.length) off += fs.writeSync(this.fd, buf, off, buf.length - off);
    fs.fsyncSync(this.fd);
    this.records.push(rec);
    return rec;
  }

  close() { if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; } }

  // ---- operation lifecycle -------------------------------------------------
  /** Record intent BEFORE executing. For class C callers must not execute before this returns. */
  beginOp(input: OpBeginInput): JournalRecord {
    return this.append({
      opId: randomUUID(), taskId: input.taskId, sessionId: input.sessionId,
      kind: "INTENT", opClass: input.opClass,
      intent: redactSecrets(input.intent),
      idempotencyKey: input.idempotencyKey, inputDigest: input.inputDigest,
    });
  }
  recordEffect(opId: string, taskId: string, sessionId: string, checkpointId?: string) {
    return this.append({ opId, taskId, sessionId, kind: "EFFECT", checkpointId });
  }
  /** Class C: durable external ack/receipt. */
  recordAck(opId: string, taskId: string, sessionId: string, externalId: string, receipt?: string) {
    return this.append({ opId, taskId, sessionId, kind: "ACK", externalId, receipt: receipt ? redactSecrets(receipt) : undefined });
  }
  recordResult(opId: string, taskId: string, sessionId: string, outcome?: string) {
    return this.append({ opId, taskId, sessionId, kind: "RESULT", outcome });
  }
  /** Class C reconciliation after uncertainty. Never auto-retried: a human/tool asserts outcome. */
  reconcile(opId: string, taskId: string, sessionId: string, outcome: "confirmed" | "not-executed" | "in-doubt", externalId?: string) {
    return this.append({ opId, taskId, sessionId, kind: "RECONCILE", outcome, externalId });
  }
  recordCheckpoint(checkpointId: string, taskId: string, sessionId: string) {
    return this.append({ opId: randomUUID(), taskId, sessionId, kind: "CHECKPOINT", checkpointId });
  }

  /** Ops with INTENT but no RESULT/RECONCILE. Class C without ACK => IN_DOUBT (outcome unknowable). */
  pendingOps(): PendingOp[] {
    const byOp = new Map<string, PendingOp & { settled: boolean }>();
    for (const r of this.records) {
      if (r.kind === "INTENT") {
        byOp.set(r.opId, {
          opId: r.opId, taskId: r.taskId, sessionId: r.sessionId,
          opClass: r.opClass ?? "A", intent: r.intent, idempotencyKey: r.idempotencyKey,
          hasAck: false, status: "pending", settled: false,
        });
      } else if (r.kind === "ACK") {
        const p = byOp.get(r.opId); if (p) { p.hasAck = true; p.externalId = r.externalId; }
      } else if (r.kind === "RESULT") {
        const p = byOp.get(r.opId);
        if (p) { p.settled = true; }
      } else if (r.kind === "RECONCILE") {
        const p = byOp.get(r.opId);
        // in-doubt is an explicit non-resolution: the op stays surfaced, never settled
        if (p && r.outcome !== "in-doubt") { p.settled = true; p.status = "reconciled"; }
        else if (p) p.status = "in-doubt";
      }
    }
    const out: PendingOp[] = [];
    for (const p of byOp.values()) {
      if (p.settled && p.status === "reconciled") continue;
      if (p.settled) continue; // RESULT present
      const { settled, ...rest } = p;
      if (rest.opClass === "C" && !rest.hasAck) rest.status = "in-doubt";
      out.push(rest);
    }
    return out;
  }

  lastSeq(): number { return this.records.length; }
}
