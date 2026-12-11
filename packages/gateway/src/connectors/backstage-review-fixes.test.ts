import { describe, expect, test } from "bun:test";

import { createBackstageSyncable } from "./backstage-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { runCredentialProbe } from "./credential-probe.ts";
import { safeBase } from "./safe-base-url.ts";

const BASE = "https://backstage.example";
const comp = (name: string) => ({
  apiVersion: "backstage.io/v1alpha1",
  kind: "Component",
  metadata: { name },
  spec: { owner: "group:t" },
});
const body = (items: unknown[]) => JSON.stringify({ items, pageInfo: {} });

function setup() {
  const db = createMemoryIndexDb();
  const ctx = syncTestContext(
    db,
    createStubVault({ "backstage.base_url": BASE, "backstage.token": "tok" }),
    "backstage",
  );
  const warnings: unknown[] = [];
  const logged = { ...ctx, logger: { ...ctx.logger, warn: (o: unknown) => warnings.push(o) } };
  const items = () =>
    (
      db.query("SELECT external_id FROM item WHERE service = 'backstage' ORDER BY 1").all() as {
        external_id: string;
      }[]
    ).map((r) => r.external_id);
  const run = (b: string) =>
    createBackstageSyncable({ fetchImpl: async () => new Response(b, { status: 200 }) }).sync(
      logged as typeof ctx,
      null,
    );
  return { items, run, warnings };
}

describe("S1c final review fixes", () => {
  test("an empty catalog page never prunes everything (a narrowed token reads as empty)", async () => {
    const s = setup();
    await s.run(body([comp("pay")]));
    const r = await s.run(body([]));
    expect(s.items()).toEqual(["component:default/pay"]);
    expect(r.truncated).toBe("empty catalog");
  });

  test("unreadable entities stop the prune", async () => {
    const s = setup();
    await s.run(body([comp("pay"), comp("web")]));
    const r = await s.run(body([comp("pay"), { apiVersion: "custom/v1", kind: "Component" }]));
    expect(s.items()).toEqual(["component:default/pay", "component:default/web"]);
    expect(r.truncated).toBe("unreadable entities");
  });

  test("a truncated run logs a warning naming the reason", async () => {
    const s = setup();
    await s.run(body([]));
    expect(s.warnings).toContainEqual({ serviceId: "backstage", truncated: "empty catalog" });
  });

  test("the credential probe never follows a redirect off the base origin", async () => {
    const seen: string[] = [];
    const v = await runCredentialProbe(
      "backstage",
      { base_url: BASE, token: "t" },
      async (url, init) => {
        seen.push(url);
        // Like fetch: follows the redirect unless the caller asked for redirect: "manual".
        if (init?.redirect !== "manual") {
          seen.push("https://evil.example/x");
          return new Response("{}", { status: 200 });
        }
        return new Response("", { status: 302, headers: { location: "https://evil.example/x" } });
      },
    );
    expect(v).toEqual({ kind: "unconfirmed" });
    expect(seen).toEqual([`${BASE}/api/catalog/entities/by-query?limit=1`]);
  });

  test("safeBase refuses a bare ? or #", () => {
    expect(safeBase("https://h.example/?")).toBeNull();
    expect(safeBase("https://h.example/#")).toBeNull();
  });
});
