import { describe, expect, test } from "bun:test";

import {
  BACKSTAGE_MAX_ENTITIES,
  BACKSTAGE_MAX_PAGES,
  createBackstageSyncable,
} from "./backstage-sync.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";

function comp(name: string, spec: Record<string, unknown> = {}) {
  return {
    apiVersion: "backstage.io/v1alpha1",
    kind: "Component",
    metadata: { name, namespace: "default" },
    spec: { owner: "group:team", type: "service", ...spec },
  };
}

function reply(body: unknown) {
  return async () => new Response(JSON.stringify(body), { status: 200 });
}

function seeded() {
  const db = createMemoryIndexDb();
  const ctx = syncTestContext(
    db,
    createStubVault({ "backstage.base_url": "https://backstage.example", "backstage.token": "t" }),
    "backstage",
  );
  const items = () =>
    db
      .query("SELECT external_id FROM item WHERE service = 'backstage' ORDER BY external_id")
      .all()
      .map((r) => (r as { external_id: string }).external_id);
  return { ctx, items };
}

describe("backstage sync never prunes on a read it could not fully trust", () => {
  test("a present nextCursor that is not a string is an unreadable page, not the last page", async () => {
    const s = seeded();
    await createBackstageSyncable({ fetchImpl: reply({ items: [comp("pay"), comp("web")] }) }).sync(
      s.ctx,
      null,
    );
    const bad = createBackstageSyncable({
      fetchImpl: reply({ items: [comp("pay")], pageInfo: { nextCursor: 17 } }),
    });
    await expect(bad.sync(s.ctx, null)).rejects.toThrow(/not a catalog page/);
    expect(s.items()).toEqual(["component:default/pay", "component:default/web"]);
  });

  test("an entity skipped as oversized keeps its stored row: the run is not pruned", async () => {
    const s = seeded();
    await createBackstageSyncable({ fetchImpl: reply({ items: [comp("pay"), comp("web")] }) }).sync(
      s.ctx,
      null,
    );
    const grown = createBackstageSyncable({
      fetchImpl: reply({ items: [comp("pay"), comp("web", { owner: "x".repeat(70_000) })] }),
    });
    const r = await grown.sync(s.ctx, null);
    expect(s.items()).toEqual(["component:default/pay", "component:default/web"]);
    expect(r.itemsDeleted).toBe(0);
    expect(r.truncated).toBe("oversized entities");
  });
});

describe("backstage sync stops at its caps without pruning", () => {
  test("past the entity cap it keeps what it read and deletes nothing", async () => {
    const s = seeded();
    await createBackstageSyncable({ fetchImpl: reply({ items: [comp("old")] }) }).sync(s.ctx, null);
    const many = Array.from({ length: BACKSTAGE_MAX_ENTITIES + 1 }, (_, i) => comp(`c${i}`));
    const r = await createBackstageSyncable({ fetchImpl: reply({ items: many }) }).sync(
      s.ctx,
      null,
    );
    expect(r.truncated).toBe("entity cap");
    expect(r.itemsUpserted).toBe(BACKSTAGE_MAX_ENTITIES);
    expect(r.itemsDeleted).toBe(0);
    expect(s.items()).toContain("component:default/old");
    expect(s.items()).not.toContain(`component:default/c${BACKSTAGE_MAX_ENTITIES}`);
  });

  test("a catalog that never ends is read for the page cap only, and deletes nothing", async () => {
    const s = seeded();
    await createBackstageSyncable({ fetchImpl: reply({ items: [comp("old")] }) }).sync(s.ctx, null);
    let requests = 0;
    const endless = createBackstageSyncable({
      fetchImpl: async () => {
        requests += 1;
        const body = {
          items: [comp(`p${requests}`)],
          pageInfo: { nextCursor: `after-${requests}` },
        };
        return new Response(JSON.stringify(body), { status: 200 });
      },
    });
    const r = await endless.sync(s.ctx, null);
    expect(requests).toBe(BACKSTAGE_MAX_PAGES);
    expect(r.truncated).toBe("page cap");
    expect(r.itemsDeleted).toBe(0);
    expect(s.items()).toContain("component:default/old");
  });
});
