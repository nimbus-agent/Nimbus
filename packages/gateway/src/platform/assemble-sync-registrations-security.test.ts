import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import pino from "pino";

import { LocalIndex } from "../index/local-index.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../sync/sync-capabilities.ts";
import type { Syncable, SyncContext } from "../sync/types.ts";
import { createMockVault } from "../vault/mock.ts";
import { registerSecuritySyncables } from "./assemble-sync-registrations-security.ts";

const ORG = "https://acme.okta.com";

const event = {
  uuid: "u1",
  // The sync forgets old events by the real clock.
  published: new Date(Date.now() - 3_600_000).toISOString(),
  eventType: "user.account.lock",
  actor: { id: "00u1", type: "User", alternateId: "dana@acme.example" },
  client: { ipAddress: "203.0.113.7" },
};

const count = (db: Database, table: "identity_event" | "item"): number =>
  db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? -1;

test("the registered Okta connector stores its events in their own table of the gateway's database, never as items (I73)", async () => {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const vault = createMockVault();
  await vault.set("okta.org_url", ORG);
  await vault.set("okta.token", "tok-1");
  const ctx: SyncContext = {
    ...buildSyncCapabilities({ vault, db, depth: "full" }, "okta"),
    logger: pino({ level: "silent" }),
    rateLimiter: new ProviderRateLimiter(),
    depth: "full",
    sandboxCwd: "",
    credentialFor: () => ({ credential: "personal" }),
    runTeamList: async () => [],
  };
  const pages = [[event], []];
  const answer = async (): Promise<Response> =>
    Response.json(pages.shift() ?? [], {
      headers: { link: `<${ORG}/api/v1/logs?after=1>; rel="next"` },
    });
  const fetched = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(answer, { preconnect: () => undefined }),
  );
  try {
    const registered: Syncable[] = [];
    registerSecuritySyncables({ register: (s) => void registered.push(s) }, db);
    await registered.find((s) => s.serviceId === "okta")?.sync(ctx, null);
    expect(fetched).toHaveBeenCalledTimes(2);
    expect(count(db, "identity_event")).toBe(1);
    expect(count(db, "item")).toBe(0);
  } finally {
    fetched.mockRestore();
    db.close();
  }
});
