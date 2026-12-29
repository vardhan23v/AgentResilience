// Provider-independent adapter core. Adapters only translate host events
// they actually receive into Journal records; they never fabricate events,
// checkpointIds, acks, or results. Checkpoint *capture* lives elsewhere:
// an adapter may ask the host for one via onCheckpointRequest, and must not
// write a CHECKPOINT record unless a real checkpointId was captured.
import { createHash, randomUUID } from "node:crypto";
import type { Journal } from "../../src/journal.js";
import type { JournalRecord, OpClass } from "../../src/types.js";

export interface SessionContext {
  sessionId: string;
  taskId: string;
  agentName?: string;
  cwd: string;
}

export interface ToolEvent {
  toolName: string;
  toolUseId?: string;
  /** Digest of the tool input. Raw commands/inputs must never be journaled. */
  inputDigest?: string;
  filesTouched?: string[];
  /** Overrides the derived intent string. Journal.beginOp redacts secrets in it. */
  intent?: string;
  opClass?: OpClass;
  /** Used for classification only (e.g. Bash keywords). Never written to the journal. */
  command?: string;
}

export interface AdapterHooks {
  /** Host captures a checkpoint and returns its id through its own path. */
  onCheckpointRequest?: (ctx: SessionContext) => void | Promise<void>;
}

export interface AfterToolOptions {
  opId?: string;
  outcome?: string;
  /** Durable external ack for class C. Absent ack => op stays in-doubt, by design. */
  externalId?: string;
  receipt?: string;
}

export interface PollResult {
  supported: false;
  reason: string;
}

export interface AdapterDispatchResult {
  action: string;
  record?: JournalRecord | null;
  reason?: string;
}

export interface AgentAdapter {
  readonly name: string;
  /** False when the host exposes no usable event source (fallback-only). */
  readonly supported: boolean;
  sessionStart(ctx: SessionContext): Promise<JournalRecord> | JournalRecord;
  beforeTool(ctx: SessionContext, event: ToolEvent): Promise<JournalRecord | null> | JournalRecord | null;
  afterTool(ctx: SessionContext, event: ToolEvent, opts?: AfterToolOptions): Promise<JournalRecord | null> | JournalRecord | null;
  sessionEnd(ctx: SessionContext): Promise<JournalRecord> | JournalRecord;
}

/** Conservative keyword heuristic. False positives err toward C (in-doubt), never toward silence. */
export const DANGEROUS_COMMAND =
  /\b(git\s+push|git\s+reset\s+--hard|npm\s+publish|yarn\s+publish|pnpm\s+publish|cargo\s+publish|docker\s+push|terraform\s+apply|kubectl\s+apply|helm\s+(upgrade|install)|deploy|DROP\s+(TABLE|DATABASE)|rm\s+-[a-z]*r[a-z]*f)\b/i;

/** Default class when a host gives no class: shell=>B/C, edits=>A, anything else=>B. */
export function classifyToolEvent(e: { toolName: string; command?: string }): OpClass {
  const n = e.toolName.toLowerCase();
  if (n === "bash" || n.includes("shell") || n === "exec") {
    return e.command && DANGEROUS_COMMAND.test(e.command) ? "C" : "B";
  }
  if (/(edit|write|create|patch|apply)/.test(n)) return "A";
  return "B";
}

export function digestInput(v: unknown): string {
  return createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex");
}

export class GenericAdapter implements AgentAdapter {
  readonly name: string;
  readonly supported: boolean;
  protected readonly journal: Journal;
  protected readonly hooks: AdapterHooks;
  protected ctx: SessionContext | null = null;
  private pending = new Map<string, string>();

  constructor(journal: Journal, opts: { name?: string; supported?: boolean; hooks?: AdapterHooks } = {}) {
    this.journal = journal;
    this.name = opts.name ?? "generic";
    this.supported = opts.supported ?? true;
    this.hooks = opts.hooks ?? {};
  }

  private key(e: ToolEvent): string {
    return e.toolUseId ?? `${e.toolName}:${e.inputDigest ?? ""}`;
  }

  /** Last matching INTENT with no RESULT, for cross-process hosts (fresh adapter, loaded journal). */
  protected findPendingOpId(ctx: SessionContext, event: ToolEvent): string | undefined {
    const ops = this.journal.pendingOps();
    for (let i = ops.length - 1; i >= 0; i--) {
      const op = ops[i];
      if (op.sessionId === ctx.sessionId && op.intent?.startsWith(event.toolName)) return op.opId;
    }
    return undefined;
  }

  sessionStart(ctx: SessionContext): JournalRecord {
    this.ctx = ctx;
    return this.journal.append({
      opId: randomUUID(), taskId: ctx.taskId, sessionId: ctx.sessionId,
      kind: "SESSION_START", intent: `agent=${ctx.agentName ?? this.name} cwd=${ctx.cwd}`,
    });
  }

  beforeTool(ctx: SessionContext, event: ToolEvent): JournalRecord {
    const intent = event.intent
      ?? (event.filesTouched?.length ? `${event.toolName}: ${event.filesTouched.join(",")}` : event.toolName);
    const rec = this.journal.beginOp({
      taskId: ctx.taskId, sessionId: ctx.sessionId,
      opClass: event.opClass ?? classifyToolEvent(event),
      intent, inputDigest: event.inputDigest,
    });
    this.pending.set(this.key(event), rec.opId);
    return rec;
  }

  afterTool(ctx: SessionContext, event: ToolEvent, opts: AfterToolOptions = {}): JournalRecord | null {
    const opId = opts.opId ?? this.pending.get(this.key(event)) ?? this.findPendingOpId(ctx, event);
    if (!opId) return null; // no matching INTENT was seen: never fabricate a RESULT
    if (opts.externalId) this.journal.recordAck(opId, ctx.taskId, ctx.sessionId, opts.externalId, opts.receipt);
    this.pending.delete(this.key(event));
    return this.journal.recordResult(opId, ctx.taskId, ctx.sessionId, opts.outcome);
  }

  sessionEnd(ctx: SessionContext): JournalRecord {
    return this.journal.append({
      opId: randomUUID(), taskId: ctx.taskId, sessionId: ctx.sessionId,
      kind: "SESSION_END", intent: `agent=${ctx.agentName ?? this.name}`,
    });
  }

  /** Ask the host to capture a checkpoint. Writes no CHECKPOINT record itself. */
  async requestCheckpoint(ctx: SessionContext | null = this.ctx): Promise<boolean> {
    if (!ctx || !this.hooks.onCheckpointRequest) return false;
    await this.hooks.onCheckpointRequest(ctx);
    return true;
  }

  /** Honest degradation: no event source attached. Polling itself is not implemented here. */
  poll(): PollResult {
    return {
      supported: false,
      reason: `${this.name}: no event hook attached in this process. Drive the adapter methods from`
        + ` the host's real events, or use manual checkpointing (checkpoint -> work -> checkpoint ->`
        + ` verify pendingOps/drift). A filesystem watcher can detect drift but cannot attribute`
        + ` tool events, so none are fabricated.`,
    };
  }
}
