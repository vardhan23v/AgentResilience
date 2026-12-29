// Cursor adapter — FALLBACK-ONLY stub. As of writing, Cursor exposes no
// stable public hook/extension API for tool-lifecycle events (session
// start, before/after tool) that this project can rely on; that absence is
// itself unverified against the user's installed Cursor version and must
// be rechecked (see docs/agent-integrations.md). This adapter therefore
// reports supported:false and fabricates nothing. The inherited
// GenericAdapter methods remain usable when a human drives them manually
// (manual checkpointing), which is the supported Cursor workflow today.
import { GenericAdapter } from "../generic/adapter.js";
import type { AdapterHooks, PollResult } from "../generic/adapter.js";
import type { Journal } from "../../src/journal.js";

export const CURSOR_POLLING_INSTRUCTIONS = [
  "1. Before a Cursor session: capture a checkpoint (manual CLI / Journal path).",
  "2. Work in Cursor as usual; no events reach AgentResilience automatically.",
  "3. After the session (or after each risky step): capture another checkpoint.",
  "4. Diff checkpoints / run consistency verification: drift lists what Cursor changed.",
  "5. Treat any class-C action done inside Cursor as in-doubt until a human reconciles it.",
  "A filesystem watcher may automate steps 3-4 (poll mtimes/git status), but it can",
  "only see files change — it cannot attribute tool events or ops, so none are invented.",
].join("\n");

export class CursorAdapter extends GenericAdapter {
  constructor(journal: Journal, hooks: AdapterHooks = {}) {
    super(journal, { name: "cursor", supported: false, hooks });
  }

  override poll(): PollResult {
    return {
      supported: false,
      reason: "cursor: no stable public tool-lifecycle hook API to attach to "
        + "(unverified against your installed version). Fallback only:\n"
        + CURSOR_POLLING_INSTRUCTIONS,
    };
  }
}
