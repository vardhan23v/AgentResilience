export type OpClass = "A" | "B" | "C";
// A: local reversible (file edit, build artifact)
// B: compensatable (staged changes, config, workspace mods)
// C: external/irreversible (DB write, git push, publish, deploy, external API)
export type JournalKind =
  | "INTENT" | "EFFECT" | "ACK" | "RESULT" | "RECONCILE"
  | "CHECKPOINT" | "SESSION_START" | "SESSION_END" | "RECOVERY";

export interface JournalRecord {
  seq: number;
  opId: string;
  taskId: string;
  sessionId: string;
  kind: JournalKind;
  opClass?: OpClass;
  intent?: string;
  idempotencyKey?: string;
  externalId?: string;
  receipt?: string;
  checkpointId?: string;
  inputDigest?: string;
  outcome?: string; // for RECONCILE: confirmed | not-executed | in-doubt
  ts: string;
  prevHash: string;
  hash: string;
}

export type FileStatus = "modified" | "added" | "deleted" | "untracked" | "renamed";

export interface FileEntry {
  path: string;          // repo-relative, forward slashes
  status: FileStatus;
  from?: string;         // rename source
  sha256?: string;       // content hash (absent for deletions)
  mode?: number;         // permission bits
  size?: number;
  linkTarget?: string;   // set when entry is a symlink (never followed)
}

export interface CheckpointManifest {
  id: string;
  parentId: string | null;
  createdAt: string;
  taskId: string;
  sessionId: string;
  note: string;
  head: string | null;   // git HEAD sha at capture
  branch: string | null;
  journalSeq: number;    // journal position at capture
  files: FileEntry[];
}

export interface PendingOp {
  opId: string;
  taskId: string;
  sessionId: string;
  opClass: OpClass;
  intent?: string;
  idempotencyKey?: string;
  hasAck: boolean;
  externalId?: string;
  status: "pending" | "in-doubt" | "reconciled";
}

export interface ConsistencyReport {
  repoRoot: string;
  lastCheckpointId: string | null;
  checkedAt: string;
  journal: { records: number; tornTail: boolean; corruptAtSeq: number | null };
  drift: { path: string; kind: "modified-since-checkpoint" | "missing" | "new" }[];
  pendingOps: PendingOp[];
  inDoubt: PendingOp[];
  git: { head: string | null; branch: string | null; dirty: boolean };
  verdict: "consistent" | "drifted" | "in-doubt" | "corrupt";
}

export interface RecoveryReport {
  checkpointId: string;
  mode: "worktree" | "in-place";
  restored: string[];
  verified: boolean;
  hashMismatches: string[];
  stateRestored: boolean;
  taskComplete: "unknown" | "verified" | "failed"; // restoration != task completion
  inDoubtOps: string[];
  notes: string[];
  ts: string;
}
