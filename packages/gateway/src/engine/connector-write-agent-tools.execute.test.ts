import { describe, expect, test } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { type ConnectorWriteRow, row, withPreview } from "../connectors/connector-writes/types.ts";
import {
  buildConnectorWriteAgentTools,
  CONNECTOR_WRITE_ERROR_MAX,
  DESTINATION_REFUSAL,
} from "./connector-write-agent-tools.ts";
import {
  argocdListing,
  call,
  entry,
  type FakeExecutor,
  type FakeSource,
  keys,
  NONE,
  REFRESH,
  SYNC,
  SYNC_KEY,
  SYNC_NAME,
  schema,
  setupConnectorWriteAgentToolsTests,
  wrapSpy,
} from "./testing/connector-write-agent-tools.test-helpers.ts";
import type { ActionResult } from "./types.ts";

const fixture = setupConnectorWriteAgentToolsTests();
const { fakeSource } = fixture;

function fakeExecutor(result: ActionResult | Error): FakeExecutor {
  const ex: FakeExecutor = {
    actions: [],
    execute: async (action) => {
      ex.actions.push(action);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return ex;
}

// ---------- per call ----------

async function syncTools(src: FakeSource, ex: FakeExecutor | undefined) {
  return await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
}

describe("execute: per-call checks and results", () => {
  test("builds exactly { type, origin: 'model', payload: { mcpToolId: <listed key>, input } }", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    const ex = fakeExecutor({ status: "ok", result: { synced: true } });
    const tools = await syncTools(src, ex);
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({ synced: true });
    expect(ex.actions).toEqual([
      {
        type: "argocd.app.sync",
        origin: "model",
        payload: { mcpToolId: SYNC_KEY, input: { name: "web" } },
      },
    ]);
  });

  test("no executor: refused, and neither the recheck nor the epoch is read", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    const tools = await syncTools(src, undefined);
    const recheckBefore = src.recheckCalls;
    const epochBefore = src.epochCalls;
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({
      refused: "connector writes are only callable by the local owner",
    });
    expect(src.recheckCalls).toBe(recheckBefore);
    expect(src.epochCalls).toBe(epochBefore);
  });

  test("a failing recheck (false, or a throw) refuses and the executor is never called", async () => {
    const refused = { refused: "this connector write is no longer enabled; ask again" };
    for (const outcome of [false, new Error("policy unreadable")]) {
      const src = fakeSource([SYNC], { argocd: argocdListing() });
      const ex = fakeExecutor({ status: "ok", result: "SENT" });
      const tools = await syncTools(src, ex);
      src.recheckResult = outcome;
      expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual(refused);
      expect(ex.actions).toEqual([]);
    }
  });

  test("the SAME service's generation bumped between listing and call (its server restarted): refused, executor never called", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    const ex = fakeExecutor({ status: "ok", result: "SENT" });
    const tools = await syncTools(src, ex);
    src.generations.set("argocd", fixture.nextEpoch++);
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({
      refused: "this connector write is no longer enabled; ask again",
    });
    expect(src.recheckCalls).toBe(1);
    expect(ex.actions).toEqual([]);
  });

  test("ANOTHER service's generation moving (even mid-build, by its own listing) refuses nothing", async () => {
    const src = fakeSource([SYNC, REFRESH], {
      argocd: argocdListing(),
      tableau: {
        tableau_tableau_datasource_refresh: entry("refresh", schema({ id: { type: "string" } })),
      },
    });
    // Listing tableau (the second, cold service) spawns it: tableau's generation moves, argocd's does not.
    src.onList = (service) => {
      if (service === "tableau") src.generations.set("tableau", fixture.nextEpoch++);
    };
    const ex = fakeExecutor({ status: "ok", result: "SENT" });
    const tools = await syncTools(src, ex);
    expect(keys(tools)).toEqual([SYNC_NAME, "tableau__tableau_datasource_refresh"]);
    // And afterwards argocd's slot restarting does not touch tableau's tools either.
    src.generations.set("argocd", fixture.nextEpoch++);
    expect(await call(tools, "tableau__tableau_datasource_refresh", { id: "ds" })).toBe("SENT");
    src.generations.delete("argocd");
    expect(await call(tools, SYNC_NAME, { name: "web" })).toBe("SENT");
    expect(ex.actions.map((a) => a.type)).toEqual([
      "tableau.datasource.refresh",
      "argocd.app.sync",
    ]);
  });

  test("the recheck is given the row of the tool being called", async () => {
    const src = fakeSource([SYNC, REFRESH], {
      argocd: argocdListing(),
      tableau: {
        tableau_tableau_datasource_refresh: entry("refresh", schema({ id: { type: "string" } })),
      },
    });
    const tools = await syncTools(src, fakeExecutor({ status: "ok", result: "SENT" }));
    await call(tools, "tableau__tableau_datasource_refresh", { id: "ds" });
    await call(tools, SYNC_NAME, { name: "web" });
    expect(src.recheckRows).toEqual([REFRESH, SYNC]);
  });

  test("a non-object input is refused and the executor is never called", async () => {
    // A template naming no key, over a listed schema with no `type`: the rebuilt schema then lets
    // a non-object reach the door's own execute, which must refuse it itself.
    const keyless = withPreview(row("argocd_app_ping", "argocd.app.ping", "write", 2), {
      target: "argocd",
      summary: "Ping",
      fields: [],
    });
    const src = fakeSource([keyless], {
      argocd: { argocd_argocd_app_ping: entry("ping", toStandardSchema({ properties: {} })) },
    });
    const ex = fakeExecutor({ status: "ok", result: "SENT" });
    const tools = await syncTools(src, ex);
    expect(keys(tools)).toEqual(["argocd__argocd_app_ping"]);
    for (const input of ["web", ["web"], 7]) {
      expect(await call(tools, "argocd__argocd_app_ping", input)).toEqual({
        refused: "input must be an object",
      });
    }
    expect(ex.actions).toEqual([]);
    // Positive control: an object input does reach the executor.
    expect(await call(tools, "argocd__argocd_app_ping", {})).toBe("SENT");
    expect(ex.actions).toHaveLength(1);
  });

  test("a destination refusal: its fixed text, nothing dispatched, never the input echoed (control: allowed)", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    const seen: Array<{ row: ConnectorWriteRow; input: Record<string, unknown> }> = [];
    src.refusal = (r, input) => {
      seen.push({ row: r, input });
      return input["name"] === "kb-root" ? "the fixed refusal" : undefined;
    };
    const ex = fakeExecutor({ status: "ok", result: "SENT" });
    const tools = await syncTools(src, ex);
    const out = await call(tools, SYNC_NAME, { name: "kb-root" });
    expect(out).toEqual({ refused: "the fixed refusal" });
    expect(JSON.stringify(out)).not.toContain("kb-root");
    expect(ex.actions).toEqual([]);
    expect(seen).toEqual([{ row: SYNC, input: { name: "kb-root" } }]);
    // Positive control: another destination reaches the executor.
    expect(await call(tools, SYNC_NAME, { name: "web" })).toBe("SENT");
    expect(ex.actions).toHaveLength(1);
  });

  test("a throwing refusal hook refuses with the generic text and dispatches nothing", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    src.refusal = () => {
      throw new Error("config unreadable: SECRET");
    };
    const ex = fakeExecutor({ status: "ok", result: "SENT" });
    const tools = await syncTools(src, ex);
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({
      refused: DESTINATION_REFUSAL,
    });
    expect(ex.actions).toEqual([]);
  });

  test("the refusal hook runs AFTER the executor check, the recheck and the object check", async () => {
    let hookCalls = 0;
    const counting = (src: FakeSource) => {
      src.refusal = () => {
        hookCalls += 1;
        return undefined;
      };
    };
    const noOwner = fakeSource([SYNC], { argocd: argocdListing() });
    counting(noOwner);
    await call(await syncTools(noOwner, undefined), SYNC_NAME, { name: "web" });
    const stale = fakeSource([SYNC], { argocd: argocdListing() });
    counting(stale);
    const staleTools = await syncTools(stale, fakeExecutor({ status: "ok", result: "SENT" }));
    stale.recheckResult = false;
    await call(staleTools, SYNC_NAME, { name: "web" });
    expect(hookCalls).toBe(0);
  });

  test("rejected: the fixed declined object, never the reason or the payload", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    const ex = fakeExecutor({ status: "rejected", reason: "owner said no: SECRET-REASON" });
    const tools = await syncTools(src, ex);
    const out = await call(tools, SYNC_NAME, { name: "web" });
    expect(out).toEqual({ declined: "the owner declined this write; nothing was sent" });
    expect(JSON.stringify(out)).not.toContain("SECRET-REASON");
  });

  test("a throw from the executor is caught: sanitised, cut to 500 characters", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    const ex = fakeExecutor(new Error(`bad\u001b]0;title\u0007${"e".repeat(2000)}`));
    const tools = await syncTools(src, ex);
    const out = (await call(tools, SYNC_NAME, { name: "web" })) as { error: string };
    expect(Object.keys(out)).toEqual(["error"]);
    expect(out.error.startsWith(String.raw`bad\u{001B}]0;title\u{0007}e`)).toBe(true);
    expect([...out.error]).toHaveLength(CONNECTOR_WRITE_ERROR_MAX);
  });
});

describe("a listing that cannot be produced, and non-standard failures", () => {
  test("an enabled service whose tools cannot be listed warns ONCE per generation", async () => {
    const src = fakeSource([SYNC], { argocd: undefined });
    const ex = fakeExecutor({ status: "ok", result: {} });
    expect(keys(await syncTools(src, ex))).toEqual([]);
    expect(keys(await syncTools(src, ex))).toEqual([]);
    const w = src.warnings.filter((x) => x.msg.includes("enabled but its tools cannot be listed"));
    expect(w).toHaveLength(1);
    expect(w[0]?.bindings["service"]).toBe("argocd");
    // A new generation of the slot warns again.
    src.generations.set("argocd", src.epoch + 1);
    await syncTools(src, ex);
    expect(
      src.warnings.filter((x) => x.msg.includes("enabled but its tools cannot be listed")),
    ).toHaveLength(2);
  });

  test("a non-integer generation (NaN) offers nothing and warns", async () => {
    const src = fakeSource([SYNC], { argocd: argocdListing() });
    src.generations.set("argocd", Number.NaN);
    expect(keys(await syncTools(src, fakeExecutor({ status: "ok", result: {} })))).toEqual([]);
    expect(src.warnings.some((x) => x.msg.includes("no known slot"))).toBe(true);
  });

  test("a listing that throws a non-Error value is reported by its text", async () => {
    const src = fakeSource([SYNC], {});
    const nonError: unknown = "plain string failure"; // a rejection that is not an Error
    src.listServerTools = () => Promise.reject(nonError);
    expect(keys(await syncTools(src, fakeExecutor({ status: "ok", result: {} })))).toEqual([]);
    expect(src.warnings.some((x) => x.bindings["err"] === "plain string failure")).toBe(true);
  });
});
