/** The model's two tools over the session's RAG memory, offered only when a store is wired. */
import { createTool } from "@mastra/core/tools";
import { asRecord } from "../../connectors/unknown-record.ts";
import type { SessionMemoryStore } from "../../memory/session-memory-store.ts";
import { getAgentRequestSessionId } from "../agent-request-context.ts";
import { clipToolString } from "../agent-search-args.ts";

/** The tool argument when it names a session, else the turn's own session. */
function sessionIdOf(q: Record<string, unknown>): string | undefined {
  const given = q["sessionId"];
  return typeof given === "string" && given.trim() !== ""
    ? given.trim()
    : getAgentRequestSessionId();
}

/** `storeNow` is read at each call: a store detached after construction is reported, never used. */
export function createSessionMemoryTools(storeNow: () => SessionMemoryStore | undefined) {
  const recallSessionMemory = createTool({
    id: "recallSessionMemory",
    description:
      "Semantic recall over prior turns in the current interactive session. Requires the client to pass sessionId on agent.invoke. Use when the user refers to earlier context (e.g. 'the ones from last month').",
    execute: async (inputData: unknown) => {
      const q = asRecord(inputData) ?? {};
      const sid = sessionIdOf(q);
      const queryText = typeof q["query"] === "string" ? clipToolString(q["query"].trim()) : "";
      if (sid === undefined || sid === "") {
        return {
          error: "No sessionId — pass sessionId on agent.invoke or as a tool argument.",
        };
      }
      if (queryText === "") {
        return { error: "query must be a non-empty string" };
      }
      const topK =
        typeof q["topK"] === "number" && Number.isFinite(q["topK"])
          ? Math.min(32, Math.max(1, Math.floor(q["topK"])))
          : 8;
      const store = storeNow();
      if (store === undefined) {
        return { error: "Session memory is not configured" };
      }
      const chunks = await store.recall(sid, queryText, topK);
      return { chunks };
    },
  });

  const appendSessionMemory = createTool({
    id: "appendSessionMemory",
    description:
      "Append a short text chunk to session RAG memory (user, assistant, or tool role). Normally the host appends after each turn; use sparingly for explicit user notes.",
    execute: async (inputData: unknown) => {
      const q = asRecord(inputData) ?? {};
      const sid = sessionIdOf(q);
      const text = typeof q["text"] === "string" ? clipToolString(q["text"].trim()) : "";
      const roleRaw = typeof q["role"] === "string" ? q["role"].trim() : "";
      if (sid === undefined || sid === "") {
        return {
          error: "No sessionId — pass sessionId on agent.invoke or as a tool argument.",
        };
      }
      if (text === "") {
        return { error: "text must be non-empty" };
      }
      if (roleRaw !== "user" && roleRaw !== "assistant" && roleRaw !== "tool") {
        return { error: "role must be user, assistant, or tool" };
      }
      const store = storeNow();
      if (store === undefined) {
        return { error: "Session memory is not configured" };
      }
      await store.append({
        sessionId: sid,
        text,
        role: roleRaw,
        createdAt: Date.now(),
      });
      return { ok: true };
    },
  });

  return { recallSessionMemory, appendSessionMemory };
}
