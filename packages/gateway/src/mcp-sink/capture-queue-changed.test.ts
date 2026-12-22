/**
 * `approvals.changed`: the gate tells the owner's connections when the action queue changes, with
 * a count and the next expiry only. Fired after an action is queued, after an action is declined,
 * and right after an approval CLAIMS the row (before the consent prompt and the act), since that
 * claim is when the proposal leaves the queue.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { resolveCaptureCapability } from "./capture-capability.ts";
import {
  acceptCapture,
  type CaptureGateDeps,
  rejectCapture,
  submitCapture,
} from "./capture-gate.ts";
import type { ActionQueueSnapshot } from "./capture-queue-changed.ts";
import { CaptureAttemptLimiter, CaptureRefusalCounter } from "./capture-rate-limit.ts";
import { CaptureStore } from "./capture-store.ts";

const MCP = { clientId: "c-mcp", kind: "mcp" as const };
const OWNER = { clientId: "c-cli", kind: "cli" as const };
const ACT = {
  kind: "action",
  payload: { actionType: "slack.message.post", input: { text: "hi" }, summary: "why" },
};

let db: Database;
let deps: CaptureGateDeps;
let clock: number;
let seq: number;
let changes: ActionQueueSnapshot[];

beforeEach(() => {
  db = openMigratedMemoryDb();
  clock = 1_000_000;
  seq = 0;
  changes = [];
  const cap = resolveCaptureCapability(
    {
      ok: true,
      config: {
        ...DEFAULT_MCP_SINK_CONFIG,
        enabled: true,
        kinds: ["note", "action"],
        actionMaxPending: 10,
      },
    },
    { capabilitiesDisabled: new Set<string>() },
  );
  deps = {
    db,
    store: new CaptureStore(db),
    capability: () => cap,
    limiter: new CaptureAttemptLimiter(),
    refusals: new CaptureRefusalCounter(),
    newId: () => `cap_${String(++seq)}`,
    now: () => clock,
    classifyAction: () => ({ kind: "proposable", basis: "approved" }),
    verifyActionDefinition: () => Promise.resolve({ ok: true }),
    isServiceConfigured: () => Promise.resolve(true),
    actionDestinationRefusal: () => undefined,
    onActionQueueChanged: (s) => changes.push(s),
  };
});
afterEach(() => db.close());

describe("the store's snapshot", () => {
  test("counts pending actions and names the earliest expiry, from one read", async () => {
    expect(deps.store.pendingActionsSnapshot(clock)).toEqual({ pending: 0, nextExpiresAt: null });
    const a = await submitCapture(deps, MCP, ACT);
    clock += 10;
    await submitCapture(deps, MCP, ACT);
    expect(deps.store.pendingActionsSnapshot(clock)).toEqual({
      pending: 2,
      nextExpiresAt: a.expiresAt ?? -1,
    });
    // At the first one's expiry it no longer counts, and the next expiry moves on.
    const later = deps.store.pendingActionsSnapshot(a.expiresAt ?? 0);
    expect(later.pending).toBe(1);
    expect(later.nextExpiresAt).toBeGreaterThan(a.expiresAt ?? 0);
  });
});

describe("onActionQueueChanged", () => {
  test("an action submit reports the new snapshot; a note does not", async () => {
    await submitCapture(deps, MCP, { kind: "note", payload: { body: "b" } });
    expect(changes).toEqual([]);
    const a = await submitCapture(deps, MCP, ACT);
    expect(changes).toEqual([{ pending: 1, nextExpiresAt: a.expiresAt ?? -1 }]);
  });

  test("the submit snapshot is read after the submit's awaits, not with its start time", async () => {
    const first = await submitCapture(deps, MCP, ACT);
    const expiry = first.expiresAt ?? 0;
    clock = expiry - 1_000;
    // The second submit's connector check takes 5 s, during which the first proposal lapses.
    deps = {
      ...deps,
      isServiceConfigured: () => {
        clock += 5_000;
        return Promise.resolve(true);
      },
    };
    changes = [];
    await submitCapture(deps, MCP, ACT);
    // Read with the start time, the first proposal would still count (2).
    expect(changes).toHaveLength(1);
    expect(changes[0]?.pending).toBe(1);
  });

  test("declining an action reports the queue without it", async () => {
    const { id } = await submitCapture(deps, MCP, ACT);
    changes = [];
    rejectCapture(deps, OWNER, id);
    expect(changes).toEqual([{ pending: 0, nextExpiresAt: null }]);
  });

  test("approving reports the queue as soon as the row is claimed, before the act runs", async () => {
    const { id } = await submitCapture(deps, MCP, ACT);
    changes = [];
    let seenAtExecute: ActionQueueSnapshot[] = [];
    await acceptCapture(deps, OWNER, id, {
      humanOnly: true,
      execute: () => {
        seenAtExecute = [...changes];
        return Promise.resolve({ status: "ok", result: {} });
      },
    });
    expect(seenAtExecute).toEqual([{ pending: 0, nextExpiresAt: null }]);
    expect(changes).toHaveLength(1);
  });

  test("a throwing hook never fails the submit, the decline or the approval", async () => {
    deps = {
      ...deps,
      onActionQueueChanged: () => {
        throw new Error("socket gone");
      },
    };
    const a = await submitCapture(deps, MCP, ACT);
    expect(a.state).toBe("proposed");
    const b = await submitCapture(deps, MCP, ACT);
    expect(rejectCapture(deps, OWNER, b.id).state).toBe("rejected");
    const out = await acceptCapture(deps, OWNER, a.id, {
      humanOnly: true,
      execute: () => Promise.resolve({ status: "ok", result: {} }),
    });
    expect(out.state).toBe("executed");
  });
});
