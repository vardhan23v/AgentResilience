// Claude Code adapter. Surface: settings.json hooks — Claude Code runs a
// command per hook event and passes a JSON payload on stdin; documented
// events used here: SessionStart, PreToolUse, PostToolUse,
// PostToolUseFailure, SessionEnd. Status: implemented as a pure mapping +
// Journal calls, UNTESTED live. A hook *script* still has to be written by
// the user: read stdin, Journal.load(), call claudeHookToJournal(), print
// the JSON Claude expects, exit 0. Hooks run as separate processes, so
// Pre/Post correlation relies on tool_use_id within one process and falls
// back to journal.pendingOps() across processes.
import { GenericAdapter, classifyToolEvent, digestInput } from "../generic/adapter.js";
import type { AdapterDispatchResult, AdapterHooks, SessionContext } from "../generic/adapter.js";
import type { Journal } from "../../src/journal.js";
import type { OpClass } from "../../src/types.js";

export type ClaudeHookPayload = Record<string, unknown>;

export interface ClaudeHookResult extends AdapterDispatchResult {
  opClass?: OpClass;
}

const READ_ONLY = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead", "WebFetch", "WebSearch"]);
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Null = read-only, no op is begun. Heuristic limits: Bash is judged by the
 *  command string only; the word "deploy" anywhere in it (even `echo deploy`)
 *  classifies C. Unknown tools default to B, never to silent A. */
export function classifyClaudeTool(toolName: string, toolInput: unknown): OpClass | null {
  if (READ_ONLY.has(toolName)) return null;
  if (EDITS.has(toolName)) return "A";
  const command = isRecord(toolInput) && typeof toolInput.command === "string" ? toolInput.command : undefined;
  return classifyToolEvent({ toolName, command });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
function filesTouched(input: unknown): string[] | undefined {
  if (!isRecord(input)) return undefined;
  const out = [input.file_path, input.notebook_path, input.path].filter((x): x is string => typeof x === "string");
  return out.length ? out : undefined;
}

export class ClaudeCodeAdapter extends GenericAdapter {
  constructor(journal: Journal, hooks: AdapterHooks = {}) {
    super(journal, { name: "claude-code", hooks });
  }

  handleHookPayload(payload: ClaudeHookPayload): ClaudeHookResult {
    const eventName = str(payload.hook_event_name) ?? str(payload.hookEventName) ?? "";
    const sessionId = str(payload.session_id) ?? str(payload.sessionId) ?? "unknown-session";
    const ctx: SessionContext = {
      sessionId,
      // Claude payloads carry no task id; sessionId is the fallback (documented
      // limit). A script wrapper may inject payload.taskId/task_id to override.
      taskId: str(payload.task_id) ?? str(payload.taskId) ?? sessionId,
      agentName: "claude-code",
      cwd: str(payload.cwd) ?? "",
    };
    const toolName = str(payload.tool_name) ?? str(payload.toolName);
    const toolInput = payload.tool_input ?? payload.toolInput;
    const base = { toolName: toolName ?? "", toolUseId: str(payload.tool_use_id) ?? str(payload.toolUseId) };

    if (eventName === "SessionStart") return { action: "session-start", record: this.sessionStart(ctx) };
    if (eventName === "SessionEnd") return { action: "session-end", record: this.sessionEnd(ctx) };
    if (eventName === "Stop") return { action: "ignored", reason: "Stop is a turn boundary, not session end; nothing journaled" };
    if (eventName === "PreToolUse") {
      if (!toolName) return { action: "skipped", reason: "PreToolUse payload without tool_name" };
      const opClass = classifyClaudeTool(toolName, toolInput);
      if (opClass === null) return { action: "skipped", reason: `read-only tool ${toolName}: no op begun` };
      const record = this.beforeTool(ctx, {
        ...base, opClass, inputDigest: digestInput(toolInput), filesTouched: filesTouched(toolInput),
      });
      return { action: "begin-op", record, opClass };
    }
    if (eventName === "PostToolUse" || eventName === "PostToolUseFailure") {
      const outcome = eventName === "PostToolUseFailure" ? "failed" : "completed";
      const record = this.afterTool(ctx, base, { outcome });
      return {
        action: "record-result", record,
        reason: record ? undefined : "no matching pending op (PreToolUse not seen, or journal not load()ed in this process); RESULT not fabricated",
      };
    }
    return { action: "ignored", reason: `unhandled hook event "${eventName || "(missing)"}"` };
  }
}

const cache = new WeakMap<Journal, ClaudeCodeAdapter>();
/** Entry point for hook scripts. Same Journal instance keeps correlation in-process. */
export function claudeHookToJournal(journal: Journal, payload: ClaudeHookPayload): ClaudeHookResult {
  let adapter = cache.get(journal);
  if (!adapter) { adapter = new ClaudeCodeAdapter(journal); cache.set(journal, adapter); }
  return adapter.handleHookPayload(payload);
}
