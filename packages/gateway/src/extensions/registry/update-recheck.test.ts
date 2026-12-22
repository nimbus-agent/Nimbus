import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseRegistryIndex,
  publisherKeyFingerprint,
  type RegistryVersionEntry,
} from "@nimbus-dev/registry-format";
import { dbRun } from "../../db/write.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { MockVault } from "../../vault/mock.ts";
import type { UpdatePlan } from "../auto-update-types.ts";
import { buildMultiExtensionRegistry } from "./__fixtures__/build-test-registry.ts";
import { installUpdateDependencies } from "./install-from-registry.ts";
import type { InstallFromRegistryDeps } from "./install-types.ts";
import type { VerifiedDependency } from "./registry-dependency-fetcher.ts";
import { insertRegistry, type RegistryRow } from "./registry-store.ts";
import { assertPlanIsApproved, recheckApprovedPackages } from "./update-recheck.ts";

const ROOT = "com.example.root";
const DEP = "com.example.dep";

let db: Database;
let tmp: string;
let rootKey: string;
let publisherKey: string;
let listed: { entry: RegistryVersionEntry; publisherId: string };

beforeEach(async () => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  tmp = mkdtempSync(join(tmpdir(), "nimbus-recheck-"));
  const built = await buildMultiExtensionRegistry(tmp, { [DEP]: [{ version: "1.0.0" }] });
  rootKey = built.rootKey;
  publisherKey = built.publisherKey;
  const extension = parseRegistryIndex(readFileSync(join(tmp, "index.json"))).extensions[DEP];
  const entry = extension?.versions["1.0.0"];
  if (extension === undefined || entry === undefined) throw new Error(`no ${DEP} in the index`);
  listed = { entry, publisherId: extension.publisher.id };
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

function addRegistry(url: string): RegistryRow {
  const row = {
    name: "main",
    url,
    rootKey,
    rootFingerprint: publisherKeyFingerprint(rootKey),
    lastSequence: 0,
    lastGeneratedAt: "2026-10-01T00:00:00Z",
    addedAt: 1,
    lastIndexSha256: null,
  };
  insertRegistry(db, row);
  return { ...row, lastFetchedAt: null, builtin: false } as unknown as RegistryRow;
}

function verified(reg: RegistryRow, patch: Partial<RegistryVersionEntry> = {}): VerifiedDependency {
  return {
    id: DEP,
    version: "1.0.0",
    reg,
    vEntry: { ...listed.entry, ...patch },
    manifest: {
      publisher: { id: listed.publisherId, key: publisherKey },
    } as unknown as VerifiedDependency["manifest"],
    publisherKey,
    publisherChange: null,
    verifiedPublisher: null,
  };
}

function plan(dep: VerifiedDependency | undefined): UpdatePlan {
  return {
    addedPackages: [{ id: DEP, version: "1.0.0", registry: "main", registryUrl: null }],
    plan: {
      nodes: [
        { id: ROOT, version: "2.0.0", newlyInstalled: true },
        { id: DEP, version: "1.0.0", newlyInstalled: true },
      ],
    },
    resolver: { verified: () => dep },
  } as unknown as UpdatePlan;
}

function deps(status = 200): InstallFromRegistryDeps {
  return {
    db,
    extensionsDir: join(tmp, "extensions"),
    vault: new MockVault(),
    fetch: {
      fetchFn: async () => new Response("down", { status }),
      enforceAirGap: () => false,
      now: () => Date.parse("2026-10-29T12:00:00Z"),
      production: false,
      builtin: null,
    },
    approve: async () => false,
  };
}

describe("assertPlanIsApproved", () => {
  test("a plan installing what the approval did not list is refused, naming both sides", () => {
    const approved = { ...plan(undefined), addedPackages: [] };
    expect(() => assertPlanIsApproved(ROOT, approved)).toThrow(
      `update_conflicts: the plan installs ${DEP}@1.0.0 but the approval listed nothing`,
    );
  });

  test("an approval listing a package the plan does not install is refused", () => {
    const approved = { ...plan(undefined), plan: { nodes: [] } } as unknown as UpdatePlan;
    expect(() => assertPlanIsApproved(ROOT, approved)).toThrow(
      `the plan installs nothing but the approval listed ${DEP}@1.0.0`,
    );
  });
});

describe("recheckApprovedPackages", () => {
  test("passes while the current index still lists the approved bytes", async () => {
    const reg = addRegistry(tmp);
    await expect(
      recheckApprovedPackages(deps(), plan(verified(reg)), undefined),
    ).resolves.toBeUndefined();
  });

  test("an added package with no verified manifest is refused", async () => {
    await expect(recheckApprovedPackages(deps(), plan(undefined), undefined)).rejects.toThrow(
      "has no verified manifest in the approved plan",
    );
  });

  test("a registry removed since the approval is refused", async () => {
    const reg = addRegistry(tmp);
    dbRun(db, "DELETE FROM extension_registry");
    await expect(recheckApprovedPackages(deps(), plan(verified(reg)), undefined)).rejects.toThrow(
      'source_registry_changed: registry "main"',
    );
  });

  test("an index that no longer lists the approved package hash is refused", async () => {
    const reg = addRegistry(tmp);
    const stale = verified(reg, { packageSha256: "0".repeat(64) });
    await expect(recheckApprovedPackages(deps(), plan(stale), undefined)).rejects.toThrow(
      `signature_failed: the index of main no longer lists the approved ${DEP}@1.0.0`,
    );
  });

  test("an index that cannot be read is reported as a download failure", async () => {
    const reg = addRegistry("https://main.test/");
    await expect(
      recheckApprovedPackages(deps(503), plan(verified(reg)), undefined),
    ).rejects.toThrow(/^download_failed: /);
  });
});

describe("installUpdateDependencies", () => {
  test("refuses a plan the approval did not list before it re-checks or stages any package", async () => {
    // The dependency has no verified manifest either, so a later step would refuse differently.
    const approved = { ...plan(undefined), addedPackages: [] };
    await expect(
      installUpdateDependencies(
        deps(),
        { id: ROOT, toVersion: "2.0.0", channel: "stable" },
        approved,
      ),
    ).rejects.toThrow("but the approval listed nothing");
  });
});
