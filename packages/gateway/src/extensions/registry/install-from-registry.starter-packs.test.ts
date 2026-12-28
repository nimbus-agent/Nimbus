import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIVENESS_FILE, signLivenessFile } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { isInstalledAsDependency, listExtensions } from "../../automation/extension-store.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { encodeBase64 } from "../../util/base64.ts";
import { forwardDeps } from "../dependency-store.ts";
import { resignIndex } from "./__fixtures__/build-test-registry.ts";
import { installFromRegistry } from "./install-from-registry.ts";
import {
  DEP,
  DEP2,
  setupDependencyPlan,
  setupInstallFromRegistryTests,
} from "./testing/install-from-registry.test-helpers.ts";

const fixture = setupInstallFromRegistryTests();

describe("installFromRegistry installs a dependency plan", () => {
  const suite = setupDependencyPlan(fixture);
  const { addRemote, planDeps, installedIds } = suite;

  const PACK = "com.example.pack";
  const SUBPACK = "com.example.subpack";

  function kindOf(id: string): string | undefined {
    return listExtensions(fixture.db).find((r) => r.id === id)?.kind;
  }

  test("a starter pack install makes no liveness request, where a plain extension does", async () => {
    runIndexedSchemaMigrations(fixture.db, 80);
    const SOLO = "com.example.solo";
    const dir = await addRemote("main", {
      [PACK]: [{ version: "1.0.0", starterPack: true, dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
      [SOLO]: [{ version: "1.0.0" }],
    });
    const lseed = Uint8Array.from({ length: 32 }, (_, i) => 150 + i);
    const lkey = encodeBase64(nacl.sign.keyPair.fromSeed(lseed).publicKey);
    const path = join(dir, "index.json");
    resignIndex(path, {
      ...(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>),
      livenessKey: lkey,
    });
    const doc = await signLivenessFile(
      {
        format: 1,
        livenessKey: lkey,
        sequence: 1,
        generatedAt: "2026-10-18T00:00:00Z",
        nimbusVersion: "10.15.0",
        extensions: {
          [`${SOLO}@1.0.0`]: {
            checkedAt: "2026-10-17T00:00:00Z",
            hosts: { declared: 1, answered: 1 },
          },
          [`${PACK}@1.0.0`]: {
            checkedAt: "2026-10-17T00:00:00Z",
            hosts: { declared: 1, answered: 1 },
          },
        },
      },
      lseed,
    );
    writeFileSync(join(dir, LIVENESS_FILE), JSON.stringify(doc));
    const rows = (): number =>
      (
        fixture.db
          .query("SELECT COUNT(*) AS n FROM egress_ledger WHERE method = 'registry.liveness'")
          .get() as { n: number }
      ).n;

    await installFromRegistry(planDeps(), { id: SOLO, registry: "main" });
    expect(suite.urls.some((u) => u.endsWith(LIVENESS_FILE))).toBe(true);
    expect(rows()).toBe(1);

    suite.urls.length = 0;
    await installFromRegistry(planDeps(), { id: PACK, registry: "main" });
    expect(kindOf(PACK)).toBe("starter-pack");
    expect(suite.urls.some((u) => u.endsWith(LIVENESS_FILE))).toBe(false);
    expect(rows()).toBe(1);
    expect(String((fixture.asked.at(-1) as unknown as Record<string, unknown>)["checked"])).toBe(
      "not checked (a starter pack runs nothing)",
    );
  });

  test("a registry starter pack installs with its members in one approval", async () => {
    const dir = await addRemote("main", {
      [PACK]: [
        {
          version: "1.0.0",
          starterPack: true,
          dependsOn: { [DEP]: "^1.0.0", [DEP2]: "^1.0.0" },
        },
      ],
      [DEP]: [{ version: "1.0.0" }],
      [DEP2]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(planDeps(), { id: PACK, registry: "main" });
    expect(fixture.asked).toHaveLength(1);
    expect(fixture.asked[0]?.plan?.map((p) => p.id).sort()).toEqual([DEP, DEP2, PACK].sort());
    expect(fixture.asked[0]?.plan?.at(-1)?.id).toBe(PACK);
    expect(installedIds()).toEqual([DEP, DEP2, PACK]);
    expect(kindOf(PACK)).toBe("starter-pack");
    expect(kindOf(DEP)).toBe("extension");
    expect(kindOf(DEP2)).toBe("extension");
    expect(isInstalledAsDependency(fixture.db, PACK)).toBe(false);
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
    expect(isInstalledAsDependency(fixture.db, DEP2)).toBe(true);
    const manifestBytes = readFileSync(join(dir, "extensions", PACK, "1.0.0", "manifest.json"));
    const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
    expect(listExtensions(fixture.db).find((r) => r.id === PACK)?.entry_hash).toBe(manifestSha);
    expect(forwardDeps(fixture.db, PACK).map((d) => d.id)).toEqual([DEP, DEP2]);
    expect(existsSync(join(fixture.extensionsDir, PACK, "dist"))).toBe(false);
  });

  test("pack of packs", async () => {
    await addRemote("main", {
      [PACK]: [{ version: "1.0.0", starterPack: true, dependsOn: { [SUBPACK]: "^1.0.0" } }],
      [SUBPACK]: [{ version: "1.0.0", starterPack: true, dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(planDeps(), { id: PACK, registry: "main" });
    expect(fixture.asked).toHaveLength(1);
    // Topological: every dependency is listed (and installed) before what needs it.
    expect(fixture.asked[0]?.plan?.map((p) => p.id)).toEqual([DEP, SUBPACK, PACK]);
    expect(installedIds()).toEqual([DEP, PACK, SUBPACK]);
    expect(kindOf(PACK)).toBe("starter-pack");
    expect(kindOf(SUBPACK)).toBe("starter-pack");
    expect(kindOf(DEP)).toBe("extension");
    expect(isInstalledAsDependency(fixture.db, PACK)).toBe(false);
    expect(isInstalledAsDependency(fixture.db, SUBPACK)).toBe(true);
    expect(isInstalledAsDependency(fixture.db, DEP)).toBe(true);
    expect(forwardDeps(fixture.db, PACK).map((d) => d.id)).toEqual([SUBPACK]);
    expect(forwardDeps(fixture.db, SUBPACK).map((d) => d.id)).toEqual([DEP]);
  });
});
