import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../../config/mcp-sink-toml.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { type CaptureCapability, resolveCaptureCapability } from "../capture-capability.ts";
import type { CaptureGateDeps } from "../capture-gate.ts";
import { CaptureAttemptLimiter, CaptureRefusalCounter } from "../capture-rate-limit.ts";
import { CaptureStore } from "../capture-store.ts";
import { CaptureError } from "../capture-types.ts";

export const MCP = { clientId: "c-mcp", kind: "mcp" as const };
export const OWNER = { clientId: "c-cli", kind: "unknown" as const };
export const OPEN = { capabilitiesDisabled: new Set<string>() };

export function onConfig(over: Partial<typeof DEFAULT_MCP_SINK_CONFIG> = {}): CaptureCapability {
  return resolveCaptureCapability(
    { ok: true, config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, ...over } },
    OPEN,
  );
}

export function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof CaptureError) return e.code;
    throw e;
  }
  throw new Error("expected CaptureError");
}

export async function codeOfAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof CaptureError) return e.code;
    throw e;
  }
  throw new Error("expected CaptureError");
}

export const NOTE = {
  kind: "note",
  payload: { title: "Why WAL", body: "We chose WAL because…" },
  clientLabel: "claude-code",
};

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupCaptureGateTests() {
  let db: Database;

  let deps: CaptureGateDeps;

  let cap: CaptureCapability;

  let clock: number;

  let seq: number;

  let embedded: string[];

  beforeEach(() => {
    db = openMigratedMemoryDb();
    clock = 1_000_000;
    seq = 0;
    embedded = [];
    cap = onConfig();
    deps = {
      db,
      store: new CaptureStore(db),
      capability: () => cap,
      limiter: new CaptureAttemptLimiter(),
      refusals: new CaptureRefusalCounter(),
      newId: () => `cap_${String(++seq)}`,
      now: () => clock,
      scheduleEmbedding: (id) => embedded.push(id),
      actionDestinationRefusal: () => undefined,
    };
  });

  afterEach(() => db.close());

  function auditRows(): Array<{
    action_type: string;
    hitl_status: string;
    action_json: string;
    session_id: string | null;
  }> {
    return db
      .query(
        "SELECT action_type, hitl_status, action_json, session_id FROM audit_log WHERE action_type LIKE 'capture.%' ORDER BY id",
      )
      .all() as Array<{
      action_type: string;
      hitl_status: string;
      action_json: string;
      session_id: string | null;
    }>;
  }

  function graphedItems(n: number): string[] {
    const ids: string[] = [];
    for (let i = 1; i <= n; i++) {
      upsertIndexedItem(db, {
        service: "github",
        type: "pr",
        externalId: `acme/app#${String(i)}`,
        title: `PR ${String(i)}`,
        bodyPreview: "patch",
        modifiedAt: 1,
        syncedAt: 1,
        metadata: { repo: "acme/app" },
      });
      const r = db
        .query("SELECT id FROM item WHERE external_id = ?")
        .get(`acme/app#${String(i)}`) as {
        id: string;
      };
      ids.push(r.id);
    }
    return ids;
  }

  return {
    get db() {
      return db;
    },
    get deps() {
      return deps;
    },
    set deps(value: typeof deps) {
      deps = value;
    },
    get cap() {
      return cap;
    },
    set cap(value: typeof cap) {
      cap = value;
    },
    get clock() {
      return clock;
    },
    set clock(value: typeof clock) {
      clock = value;
    },
    get embedded() {
      return embedded;
    },
    auditRows,
    graphedItems,
  };
}
