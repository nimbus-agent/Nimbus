import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  TEAM_CREDENTIAL_CONNECTORS,
  TEAM_CREDENTIAL_SYNC_CONNECTORS,
} from "../config/nimbus-toml-connectors.ts";
import { DEFAULT_NIMBUS_WORKDAY_TOML } from "../config/nimbus-toml-workday.ts";
import { isWarehouseListSyncable } from "../connectors/warehouse-sync-transport.ts";
import type { Syncable } from "../sync/types.ts";
import { registerConnectorMeshSyncables } from "./assemble-sync-registrations.ts";

/** Every syncable the production registration wires. */
function registeredSyncables(): Syncable[] {
  const out: Syncable[] = [];
  registerConnectorMeshSyncables(
    { register: (s) => void out.push(s) },
    {
      db: new Database(":memory:"),
      pagerdutyMaxPagesPerSync: 1,
      workdayConfig: DEFAULT_NIMBUS_WORKDAY_TOML,
      discordHistoryDays: 30,
      azureDevopsConfig: () => ({ kind: "ok", config: { projects: null } }),
    },
  );
  return out;
}

describe("TEAM_CREDENTIAL_SYNC_CONNECTORS", () => {
  // `isConnectorConfigured` judges a team-pinned id by its team entry only for these ids, because
  // only their sync drains through the team credential. If a connector moves onto (or off) the
  // warehouse transport without this set following, a team pin would skip a valid sync or
  // fabricate a `sync.run` row — so the set is checked against what is actually registered.
  test("equals the ids registered on the warehouse list transport", () => {
    const syncables = registeredSyncables();
    expect(syncables.length).toBeGreaterThan(80);
    const warehouseIds = syncables
      .filter(isWarehouseListSyncable)
      .map((s) => s.serviceId)
      .sort();
    expect(warehouseIds).toEqual([...TEAM_CREDENTIAL_SYNC_CONNECTORS].sort());
  });

  test("is a subset of the team-credential connectors", () => {
    for (const id of TEAM_CREDENTIAL_SYNC_CONNECTORS) {
      expect(TEAM_CREDENTIAL_CONNECTORS as readonly string[]).toContain(id);
    }
  });
});

test("[connectors.discord] history_days reaches the Discord sync", () => {
  const discord = registeredSyncables().find((s) => s.serviceId === "discord");
  expect(discord?.initialSyncDepthDays).toBe(30);
});

describe("Vantage registration (Phase 10 FO2)", () => {
  test("is registered once, on its own transport (not the warehouse one), at 6 hours", () => {
    const vantage = registeredSyncables().filter((s) => s.serviceId === "vantage");
    expect(vantage).toHaveLength(1);
    expect(isWarehouseListSyncable(vantage[0] as Syncable)).toBe(false);
    expect(vantage[0]?.defaultIntervalMs).toBe(6 * 60 * 60 * 1000);
    expect(TEAM_CREDENTIAL_SYNC_CONNECTORS as readonly string[]).not.toContain("vantage");
  });
});

describe("the wiring of the built-in syncs", () => {
  const root = join(import.meta.dir, "..");
  const files = [
    ...new Bun.Glob("platform/assemble-sync-registrations*.ts").scanSync(root),
    "connectors/flag-syncables.ts",
  ].filter((file) => !file.endsWith(".test.ts"));

  // A sync that starts its connector's program, or pushes its idle time-out back, keeps it running.
  test("hands no sync a way to the connectors' programs", async () => {
    expect(files.length).toBeGreaterThan(5);
    const hooks: string[] = [];
    for (const file of files) {
      const code = await Bun.file(join(root, file)).text();
      expect(code).not.toMatch(/lazy-mesh|connectorMesh|phase3/);
      hooks.push(
        ...[...code.matchAll(/\bensure\w+:\s*([^,}\n]+)/g)].map((m) => m[1]?.trim() ?? ""),
      );
    }
    expect(hooks.length).toBeGreaterThan(80);
    expect([...new Set(hooks)]).toEqual(["syncNeedsNoChild"]);
  });
});
