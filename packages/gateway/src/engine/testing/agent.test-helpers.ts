import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type {
  SessionChunk,
  SessionMemoryRecallHit,
  SessionMemoryStore,
} from "../../memory/session-memory-store.ts";

/**
 * The agent now REQUIRES a resolved vendor and an egress db: slice 2b removed
 * `getEffectiveAgentModel()`, so a model can no longer be inferred from config or the
 * environment. These fixtures supply both explicitly. `TEST_EGRESS_DB` is an in-memory database
 * with no `egress_ledger` table -- nothing in this file calls doGenerate, so nothing appends, and
 * a schema here would only imply otherwise.
 */
export const TEST_VENDOR = {
  providerId: "openai",
  modelId: "gpt-4o-mini",
  apiKey: "sk-test-not-used",
};
export const TEST_EGRESS_DB = new Database(":memory:");

type ToolExecute = (input: unknown, ctx?: unknown) => Promise<string>;
type ToolMap = Record<string, { execute: ToolExecute }>;
type AgentWithListTools = { listTools: () => Promise<ToolMap> };

interface ParsedEnvelope {
  service: string;
  tool: string;
  payload: unknown;
}

export function parseEnvelope(body: string): ParsedEnvelope {
  const m = /^<tool_output service="([^"]+)" tool="([^"]+)">([\s\S]*)<\/tool_output>$/.exec(body);
  if (m === null) {
    throw new Error(`Not a <tool_output> envelope: ${body.slice(0, 120)}`);
  }
  return {
    service: m[1] ?? "",
    tool: m[2] ?? "",
    payload: JSON.parse(m[3] ?? "null"),
  };
}

async function listAgentTools(agent: unknown): Promise<ToolMap> {
  const fn = (agent as AgentWithListTools).listTools;
  if (typeof fn !== "function") {
    throw new TypeError("Agent.listTools() not exposed (Mastra version drift?)");
  }
  return await fn.call(agent);
}

export async function getTool(agent: unknown, name: string): Promise<{ execute: ToolExecute }> {
  const tools = await listAgentTools(agent);
  const t = tools[name];
  if (t === undefined) {
    throw new Error(`Tool ${name} not exposed on agent (Mastra version drift?)`);
  }
  return t;
}

export function setupIndex(): { db: Database; localIndex: LocalIndex } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  return { db, localIndex };
}

export function seedItem(
  db: Database,
  fields: {
    service: string;
    type?: string;
    externalId: string;
    title: string;
    url?: string;
    canonicalUrl?: string;
    metadata?: Record<string, unknown>;
  },
): void {
  const now = Date.now();
  upsertIndexedItem(db, {
    service: fields.service,
    type: fields.type ?? "file",
    externalId: fields.externalId,
    title: fields.title,
    ...(fields.url === undefined ? {} : { url: fields.url }),
    ...(fields.canonicalUrl === undefined ? {} : { canonicalUrl: fields.canonicalUrl }),
    ...(fields.metadata === undefined ? {} : { metadata: fields.metadata }),
    modifiedAt: now,
    syncedAt: now,
  });
}

export function fakeMemoryStore(): SessionMemoryStore {
  const chunks: SessionChunk[] = [];
  const store = {
    append: async (entry: SessionChunk): Promise<void> => {
      chunks.push(entry);
    },
    recall: async (sid: string, q: string, k: number): Promise<SessionMemoryRecallHit[]> => {
      const matches = chunks.filter((c) => c.sessionId === sid && c.text.includes(q));
      return matches.slice(0, k).map((c) => ({
        chunkText: c.text,
        role: c.role,
        createdAt: c.createdAt,
        distance: 0,
      }));
    },
  };
  return store as unknown as SessionMemoryStore;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAgentTests() {
  let localIndexHandle: LocalIndex | undefined;

  afterEach(() => {
    localIndexHandle?.close();
    localIndexHandle = undefined;
  });

  function freshIndex(): { db: Database; localIndex: LocalIndex } {
    const ctx = setupIndex();
    localIndexHandle = ctx.localIndex;
    return ctx;
  }

  return {
    get localIndexHandle() {
      return localIndexHandle;
    },
    set localIndexHandle(value: typeof localIndexHandle) {
      localIndexHandle = value;
    },
    freshIndex,
  };
}
