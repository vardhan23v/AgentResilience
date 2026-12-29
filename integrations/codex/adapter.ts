// Codex adapter. Surface: Codex config `notify` (a program invoked with a
// JSON payload, e.g. agent-turn-complete) plus Codex hooks where the
// installed version supports them (SessionStart/PreToolUse/PostToolUse
// style payloads). Status: PARTIAL and UNTESTED live — notify availability
// and hook support vary by Codex version, and neither is claimed verified.
// agent-turn-complete is a turn boundary, not a session end, so it journals
// nothing. Unrecognized payloads are ignored, never interpreted.
import { GenericAdapter, classifyToolEvent, digestInput } from "../generic/adapter.js";
import type { AdapterDispatchResult, AdapterHooks, SessionContext } from "../generic/adapter.js";
import type { Journal } from "../../src/journal.js";

export type CodexPayload = Record<string, unknown>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
function filesTouched(input: unknown): string[] | undefined {
  if (!isRecord(input)) return undefined;
  const out = [input.file_path, input.path].filter((x): x is string => typeof x === "string");
  return out.length ? out : undefined;
}

export class CodexAdapter extends GenericAdapter {
  constructor(journal: Journal, hooks: AdapterHooks = {}) {
    super(journal, { name: "codex", hooks });
  }

  handleNotifyPayload(payload: CodexPayload): AdapterDispatchResult {
    const type = str(payload.type) ?? "";
    if (type === "agent-turn-complete") {
      return { action: "ignored", reason: "agent-turn-complete is a turn boundary, not session end; nothing journaled" };
    }
    return this.handleHookPayload(payload);
  }

  handleHookPayload(payload: CodexPayload): AdapterDispatchResult {
    const eventName = str(payload.hook_event_name) ?? str(payload.event) ?? str(payload.type) ?? "";
    const sessionId = str(payload.session_id) ?? str(payload.sessionId) ?? "unknown-session";
    const ctx: SessionContext = {
      sessionId,
      taskId: str(payload.task_id) ?? str(payload.taskId) ?? sessionId,
      agentName: "codex",
      cwd: str(payload.cwd) ?? "",
    };
    const toolName = str(payload.tool_name) ?? str(payload.toolName);
    const toolInput = payload.tool_input ?? payload.toolInput;
    const base = { toolName: toolName ?? "", toolUseId: str(payload.tool_use_id) ?? str(payload.toolUseId) };

    if (eventName === "SessionStart") return { action: "session-start", record: this.sessionStart(ctx) };
    if (eventName === "SessionEnd") return { action: "session-end", record: this.sessionEnd(ctx) };
    if (eventName === "PreToolUse") {
      if (!toolName) return { action: "skipped", reason: "PreToolUse payload without tool_name" };
      const command = isRecord(toolInput) && typeof toolInput.command === "string" ? toolInput.command : undefined;
      const record = this.beforeTool(ctx, {
        ...base, inputDigest: digestInput(toolInput), filesTouched: filesTouched(toolInput),
        opClass: classifyToolEvent({ toolName, command }),
      });
      return { action: "begin-op", record };
    }
    if (eventName === "PostToolUse" || eventName === "PostToolUseFailure") {
      const outcome = eventName === "PostToolUseFailure" ? "failed" : "completed";
      const record = this.afterTool(ctx, base, { outcome });
      return { action: "record-result", record, reason: record ? undefined : "no matching pending op; RESULT not fabricated" };
    }
    return { action: "ignored", reason: `unhandled Codex payload "${eventName || "(missing)"}"` };
  }
}

const cache = new WeakMap<Journal, CodexAdapter>();
export function codexNotifyToJournal(journal: Journal, payload: CodexPayload): AdapterDispatchResult {
  let adapter = cache.get(journal);
  if (!adapter) { adapter = new CodexAdapter(journal); cache.set(journal, adapter); }
  return adapter.handleNotifyPayload(payload);
}
