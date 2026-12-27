import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createStubVault } from "../../connectors/connector-sync-test-helpers.ts";
import type { MondayFetch } from "../../connectors/monday-sync.ts";
import { countCall, readCallBudget } from "../../index/connector-call-budget-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { listWorkSnapshot, replaceWorkSnapshotRows } from "../../index/work-snapshot-store.ts";
import { loadSchedulerState, setSchedulerCursor } from "../../sync/scheduler-store.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { connectorSignInKind, handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

const me = (id: unknown, slug: unknown): MondayFetch => {
  return async () => Response.json({ data: { me: { id, account: { slug } } } });
};

function harness() {
  const index = new LocalIndex(memoryDb());
  const secrets = new Map<string, string>();
  const failSetOf = new Set<string>();
  const vault: NimbusVault = {
    ...createStubVault({}),
    get: async (k) => secrets.get(k) ?? null,
    set: async (k, v) => {
      if (failSetOf.has(k)) throw new Error("vault is locked");
      secrets.set(k, v);
    },
    delete: async (k) => {
      secrets.delete(k);
    },
  };
  const seq: string[] = [];
  let restarted = 0;
  const auth = (fetch: MondayFetch, token = "invented-token") => {
    const ctx: ConnectorRpcHandlerContext = {
      rec: { service: "monday", personalAccessToken: token },
      vault,
      localIndex: index,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh: {
        restartMonday: () => {
          restarted += 1;
        },
      } as unknown as ConnectorRpcHandlerContext["connectorMesh"],
      appendProbeEgress: () => {
        seq.push("egress");
      },
      mondayFetch: async (url, init) => {
        seq.push("request");
        return await fetch(url, init);
      },
    };
    return handleConnectorAuth(ctx);
  };
  return {
    index,
    db: index.getDatabase(),
    secrets,
    failSetOf,
    seq,
    auth,
    restarts: () => restarted,
  };
}

function memoryDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

const today = (): string => new Date().toISOString().slice(0, 10);

describe("connector.auth monday", () => {
  test("writes the egress row, asks once, and stores the three values together", async () => {
    const h = harness();
    await h.auth(me("42", "acme-co"));
    expect(h.seq).toEqual(["egress", "request"]);
    expect(Object.fromEntries(h.secrets)).toEqual({
      "monday.api_token": "invented-token",
      "monday.user_id": "42",
      "monday.base_url": "https://acme-co.monday.com",
    });
    expect(h.restarts()).toBe(1);
    expect(loadSchedulerState(h.db, "monday")).not.toBeNull();
    expect(connectorSignInKind("monday")).toBe("token");
  });

  test.each<[string, MondayFetch]>([
    ["no network", async () => Promise.reject(new TypeError("fetch failed"))],
    ["a 500", async () => new Response("down", { status: 500 })],
    [
      "errors with a 200",
      async () => Response.json({ data: { me: null }, errors: [{ message: "x" }] }),
    ],
    ["a 401", async () => new Response("{}", { status: 401 })],
    ["an id that is not digits", me("abc", "acme")],
    ["a slug with a dot", me("42", "evil.example")],
    ["a slug with a slash", me("42", "evil/path")],
    ["no slug", me("42", "")],
  ])("stores nothing on %s", async (_name, fetch) => {
    const h = harness();
    await expect(h.auth(fetch)).rejects.toThrow("Nothing was stored");
    expect(h.secrets.size).toBe(0);
    expect(h.restarts()).toBe(0);
    expect(loadSchedulerState(h.db, "monday")).toBeNull();
  });

  test("an empty token is refused before any row or request", async () => {
    const h = harness();
    await expect(h.auth(me("42", "acme"), "  ")).rejects.toThrow("personal API token");
    expect(h.seq).toEqual([]);
  });

  test("a failed egress row stops the request", async () => {
    const h = harness();
    const ctx = {
      rec: { service: "monday", token: "t" },
      vault: createStubVault({}),
      localIndex: h.index,
      appendProbeEgress: () => {
        throw new Error("ledger down");
      },
      mondayFetch: async () => {
        throw new Error("asked without a row");
      },
    } as unknown as ConnectorRpcHandlerContext;
    await expect(handleConnectorAuth(ctx)).rejects.toThrow("ledger down");
  });

  test.each([
    ["another user", "keeps", "43", "acme", 1],
    ["another account", "forgets", "42", "other", 0],
  ])(
    "signing in as %s forgets the cursor and %s the day's calls",
    async (_n, _k, id, slug, calls) => {
      const h = harness();
      await h.auth(me("42", "acme"));
      setSchedulerCursor(h.db, "monday", "old-cursor");
      countCall(h.db, "monday", today());
      h.db.run(
        "UPDATE scheduler_state SET next_sync_at = 9999999999999 WHERE service_id = 'monday'",
      );
      await h.auth(me(id, slug));
      const state = loadSchedulerState(h.db, "monday");
      expect(state?.cursor).toBeNull();
      expect(state?.next_sync_at).toBeLessThanOrEqual(Date.now());
      expect(readCallBudget(h.db, "monday", today()).calls).toBe(calls);
    },
  );

  test("a sign-in as another user that is cut off is still seen as a change by the next", async () => {
    const h = harness();
    await h.auth(me("42", "acme"));
    setSchedulerCursor(h.db, "monday", "old-cursor");
    h.failSetOf.add("monday.api_token");
    await expect(h.auth(me("43", "acme"))).rejects.toThrow("vault is locked");
    expect(h.secrets.has("monday.api_token")).toBe(false);
    h.failSetOf.clear();
    await h.auth(me("43", "acme"));
    expect(loadSchedulerState(h.db, "monday")?.cursor).toBeNull();
  });

  test("a new token for the same user keeps the cursor and the day's calls", async () => {
    const h = harness();
    await h.auth(me("42", "acme"));
    setSchedulerCursor(h.db, "monday", "old-cursor");
    countCall(h.db, "monday", today());
    await h.auth(me("42", "acme"), "second-token");
    expect(loadSchedulerState(h.db, "monday")?.cursor).toBe("old-cursor");
    expect(readCallBudget(h.db, "monday", today()).calls).toBe(1);
    expect(h.secrets.get("monday.api_token")).toBe("second-token");
  });

  /** One indexed item in "my open work". */
  function seedMyWork(h: ReturnType<typeof harness>): void {
    h.db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('monday:1', 'monday', 'issue', '1', 't', 1, 1)`,
    );
    replaceWorkSnapshotRows(h.db, "monday", "assigned", ["1"], 1);
  }

  test.each([
    ["another user", "43", "acme", 0],
    ["another account", "42", "other", 0],
    ["the same user again", "42", "acme", 1],
  ])("signing in as %s leaves my work: %s %s %i", async (_name, id, slug, kept) => {
    const h = harness();
    await h.auth(me("42", "acme"));
    seedMyWork(h);
    await h.auth(me(id, slug), "second-token");
    expect(listWorkSnapshot(h.db, "monday", "assigned")).toHaveLength(kept);
  });

  test("removing the connector clears my work", async () => {
    const h = harness();
    await h.auth(me("42", "acme"));
    seedMyWork(h);
    h.index.removeConnectorIndexData("monday");
    expect(listWorkSnapshot(h.db, "monday", "assigned")).toEqual([]);
  });
});
