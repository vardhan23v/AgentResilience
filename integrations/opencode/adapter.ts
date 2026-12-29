// OpenCode adapter. Surface: the OpenCode plugin API — a plugin module
// receives hooks including an `event` hook (session lifecycle) and
// `tool.execute.before` / `tool.execute.after`. Status: EXPERIMENTAL and
// UNTESTED live. Field names below (sessionID, callID, tool) are the
// documented plugin-input shape as understood at writing time; the live
// test in docs/agent-integrations.md must confirm the real payloads on the
// installed OpenCode version before this is trusted. Unrecognized events
// are ignored, never interpreted.
import { GenericAdapter, classifyToolEvent } from "../generic/adapter.js";
import type { AdapterDispatchResult, AdapterHooks, SessionContext } from "../generic/adapter.js";
import type { Journal } from "../../src/journal.js";

export type OpenCodePluginEvent = Record<string, unknown>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

export class OpenCodeAdapter extends GenericAdapter {
  constructor(journal: Journal, hooks: AdapterHooks = {}) {
    super(journal, { name: "opencode", hooks });
  }

  /** Feed raw plugin hook invocations here from the plugin's event/tool hooks. */
  handlePluginEvent(raw: OpenCodePluginEvent): AdapterDispatchResult {
    const type = str(raw.type) ?? "";
    const props = isRecord(raw.properties) ? raw.properties : raw;
    const input = isRecord(props.input) ? props.input : isRecord(raw.input) ? raw.input : props;
    // OpenCode has no task concept in these payloads; taskId falls back to sessionId.
    const sessionId = str(input.sessionID) ?? str(props.sessionID) ?? str(props.sessionId) ?? "unknown-session";
    const ctx: SessionContext = {
      sessionId,
      taskId: str(props.taskId) ?? str(props.task_id) ?? sessionId,
      agentName: "opencode",
      cwd: str(props.cwd) ?? str(input.cwd) ?? "",
    };
    const toolName = str(input.tool) ?? str(props.tool);
    const base = { toolName: toolName ?? "unknown", toolUseId: str(input.callID) ?? str(props.callID) };

    if (type === "session.created") return { action: "session-start", record: this.sessionStart(ctx) };
    if (type === "session.deleted") return { action: "session-end", record: this.sessionEnd(ctx) };
    if (type === "session.idle") return { action: "ignored", reason: "session.idle is not session end; nothing journaled" };
    if (type === "tool.execute.before") {
      // No command/args shape is assumed here, so shell tools classify B:
      // the C keyword check needs the live-verified args shape first.
      const record = this.beforeTool(ctx, { ...base, opClass: classifyToolEvent({ toolName: base.toolName }) });
      return { action: "begin-op", record };
    }
    if (type === "tool.execute.after") {
      const record = this.afterTool(ctx, base, { outcome: "completed" });
      return { action: "record-result", record, reason: record ? undefined : "no matching pending op; RESULT not fabricated" };
    }
    return { action: "ignored", reason: `unhandled OpenCode event "${type || "(missing)"}"` };
  }
}
