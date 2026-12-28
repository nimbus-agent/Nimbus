import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAutoUpdateRuntime } from "../auto-update-init.ts";
import { _resetAutoUpdateMutexForTests, dispatchAutoUpdateRpc } from "../auto-update-rpc.ts";
import { installFromRegistry } from "./install-from-registry.ts";
import {
  DEP,
  ROOT,
  setupInstallFromRegistryPlanUpdateTests,
} from "./testing/install-from-registry-plan-update.test-helpers.ts";

const fixture = setupInstallFromRegistryPlanUpdateTests();
const { ledger, addRegistry, fetchBag, deps } = fixture;

describe("the update approval lists what the update adds (production wiring)", () => {
  type Asked = {
    payload: Record<string, unknown>;
    packageFetches: number;
    manifestFetches: number;
  };

  /** Detects, then asks to apply ROOT@1.2.0; the owner rejects, so nothing is ever applied. */
  async function askToUpdate(): Promise<{ asked: Asked[]; result: Record<string, unknown> }> {
    _resetAutoUpdateMutexForTests();
    const rt = createAutoUpdateRuntime({
      db: fixture.db,
      vault: fixture.vault,
      extensionsDir: join(fixture.tmp, "extensions"),
      dataDir: join(fixture.tmp, "data"),
      fetch: fetchBag(),
      intervalHours: 24,
    });
    await rt.deps.forcePoll();
    const asked: Asked[] = [];
    const result = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: ROOT, toVersion: "1.2.0" },
      {
        ...rt.deps,
        gate: async (action) => {
          asked.push({
            payload: action.payload,
            packageFetches: ledger("registry.package"),
            manifestFetches: ledger("registry.manifest"),
          });
          return { status: "rejected" };
        },
      },
    )) as Record<string, unknown>;
    return { asked, result };
  }

  test("an update adding packages shows them in the approval before anything is fetched", async () => {
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const packagesBefore = ledger("registry.package");
    // The counter is live: the root's own install downloaded its package through the ledger.
    expect(packagesBefore).toBeGreaterThan(0);
    const manifestsBefore = ledger("registry.manifest");
    const { asked, result } = await askToUpdate();
    expect(asked).toHaveLength(1);
    const p = asked[0]?.payload ?? {};
    expect(p["addedPackages"]).toMatchObject([
      { id: DEP, version: "1.0.0", registry: "main", newlyInstalled: true, kind: "extension" },
    ]);
    expect(String(p["planText"])).toStartWith("This update adds 1 package(s):\n");
    expect(String(p["planText"])).toContain(`${DEP}@1.0.0 (${ROOT} needs ^1.0.0)`);
    // Planned from verified manifests only: no package was downloaded before the owner answered.
    expect(asked[0]?.packageFetches).toBe(packagesBefore);
    expect(asked[0]?.manifestFetches).toBeGreaterThan(manifestsBefore);
    expect(result).toEqual({ applied: false, reason: "user_rejected" });
    expect(fixture.db.query("SELECT id FROM extension WHERE id = ?").get(DEP)).toBeNull();
  });

  test("the update approval shows the new connector requirement", async () => {
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0" },
        {
          version: "1.2.0",
          dependsOn: { [DEP]: "^1.0.0" },
          requires: { connectors: ["slack"] },
        },
      ],
      [DEP]: [{ version: "1.0.0", requires: { connectors: ["github"] } }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const { asked } = await askToUpdate();
    const p = asked[0]?.payload ?? {};
    const reqs = p["connectorRequirements"] as Array<{
      connector: string;
      state: string;
      requiredBy: string[];
    }>;
    expect(reqs.map((r) => [r.connector, r.state, r.requiredBy])).toEqual([
      ["github", "not_connected", [DEP]],
      ["slack", "not_connected", [ROOT]],
    ]);
    expect(String(p["planText"])).toContain("\nNeeds:\n  github: not connected");
  });

  test("a planning conflict refuses before the gate with update_conflicts", async () => {
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0" },
        {
          version: "1.2.0",
          dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://elsewhere.test/" } },
        },
      ],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const { asked, result } = await askToUpdate();
    expect(asked).toHaveLength(0);
    expect(result["applied"]).toBe(false);
    expect(result["reason"]).toBe("update_conflicts");
    expect(String(result["hint"])).toStartWith("update_conflicts: ");
    expect(String(result["hint"])).toContain("ERR_DEPENDENCY_REGISTRY_NOT_ADDED");
  });

  test("every conflict is reported, one update_conflicts line each, in the list and the refusal", async () => {
    const OTHER = "com.example.other";
    const PINNER = "com.example.pinner";
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0" },
        {
          version: "1.2.0",
          dependsOn: {
            [DEP]: { range: "^1.0.0", registry: "https://elsewhere.test/" },
            [OTHER]: { range: "^1.0.0", registry: "https://another.test/" },
          },
        },
      ],
      [PINNER]: [{ version: "1.0.0", dependsOn: { [ROOT]: "~1.0.0" } }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    await installFromRegistry(deps(), { id: PINNER });
    const { asked, result } = await askToUpdate();
    expect(asked).toHaveLength(0);
    expect(result["reason"]).toBe("update_conflicts");
    const lines = String(result["hint"]).split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toStartWith("update_conflicts: ");
    // The root's own dependent first, then each unadded registry in declaration order.
    expect(lines[0]).toContain(`${ROOT}: no version satisfies ~1.0.0 (from ${PINNER})`);
    expect(lines[1]).toContain("https://elsewhere.test/");
    expect(lines[2]).toContain("https://another.test/");
    // Detection lists the same three.
    const rt = createAutoUpdateRuntime({
      db: fixture.db,
      vault: fixture.vault,
      extensionsDir: join(fixture.tmp, "extensions"),
      dataDir: join(fixture.tmp, "data"),
      fetch: fetchBag(),
      intervalHours: 24,
    });
    await rt.deps.forcePoll();
    const conflicts = rt.deps.cache.get(ROOT)?.conflicts ?? [];
    expect(conflicts.map((c) => `update_conflicts: ${c.reason}`)).toEqual(lines);
  });
});
