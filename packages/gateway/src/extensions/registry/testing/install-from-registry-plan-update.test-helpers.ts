import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { rmDirWithRetry } from "../../../../test/helpers/rm-dir-with-retry.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import { MockVault } from "../../../vault/mock.ts";
import { createAutoUpdateRuntime } from "../../auto-update-init.ts";
import { _resetAutoUpdateMutexForTests, dispatchAutoUpdateRpc } from "../../auto-update-rpc.ts";
import { forwardDeps } from "../../dependency-store.ts";
import {
  buildMultiExtensionRegistry,
  type TestVersion,
} from "../__fixtures__/build-test-registry.ts";
import { type InstallFromRegistryDeps, installFromRegistry } from "../install-from-registry.ts";
import { insertRegistry } from "../registry-store.ts";
export const NOW = Date.parse("2026-10-29T12:00:00Z");

export const ROOT = "com.example.root";
export const DEP = "com.example.dep";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupInstallFromRegistryPlanUpdateTests() {
  let db: Database;

  let tmp: string;

  let vault: MockVault;

  let rootKey: string;

  /** Remote registries are served from these folders by a fake `fetchFn`: `https://<name>.test/`. */
  const served = new Map<string, string>();

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 78);
    tmp = mkdtempSync(join(tmpdir(), "nimbus-planupd-"));
    vault = new MockVault();
    served.clear();
    airGapped = false;
    beforeServe = undefined;
  });

  function ledger(method: string): number {
    const row = db.query("SELECT COUNT(*) AS n FROM egress_ledger WHERE method = ?").get(method);
    return (row as { n: number }).n;
  }

  afterEach(() => {
    db.close();
    rmDirWithRetry(tmp);
  });

  /** Whether the fake gateway is air-gapped: remote registries are then refused before any request. */
  let airGapped = false;

  /** Runs before the fake network serves each request (a test may change the disk underneath). */
  let beforeServe: ((url: string) => void) | undefined;

  /**
   * A registry carrying `exts`, added as an owner registry: remote (`https://<name>.test/`, served
   * from its folder) unless `local`, whose URL is the folder itself.
   */
  async function addRegistry(
    name: string,
    exts: Record<string, TestVersion[]>,
    opts: { local?: boolean; extra?: Parameters<typeof buildMultiExtensionRegistry>[2] } = {},
  ): Promise<void> {
    const dir = join(tmp, name);
    rootKey = (await buildMultiExtensionRegistry(dir, exts, opts.extra)).rootKey;
    if (opts.local !== true) served.set(name, dir);
    insertRegistry(db, {
      name,
      url: opts.local === true ? dir : `https://${name}.test/`,
      rootKey,
      rootFingerprint: publisherKeyFingerprint(rootKey),
      lastSequence: 0,
      lastGeneratedAt: "2026-10-01T00:00:00Z",
      addedAt: 1,
      lastIndexSha256: null,
    });
  }

  function fetchBag(): InstallFromRegistryDeps["fetch"] {
    return {
      fetchFn: async (url) => {
        beforeServe?.(url);
        const u = new URL(url);
        const dir = served.get(u.hostname.replace(/\.test$/, ""));
        if (dir === undefined) return new Response("down", { status: 503 });
        try {
          return new Response(readFileSync(join(dir, ...u.pathname.split("/").filter(Boolean))));
        } catch {
          return new Response("missing", { status: 404 });
        }
      },
      enforceAirGap: () => airGapped,
      now: () => NOW,
      production: false,
      builtin: null,
    };
  }

  function deps(): InstallFromRegistryDeps {
    return {
      db,
      extensionsDir: join(tmp, "extensions"),
      vault,
      fetch: fetchBag(),
      approve: async () => true,
      planStagingRoot: tmp,
    };
  }

  return {
    get db() {
      return db;
    },
    get tmp() {
      return tmp;
    },
    get vault() {
      return vault;
    },
    get rootKey() {
      return rootKey;
    },
    ledger,
    get airGapped() {
      return airGapped;
    },
    set airGapped(value: typeof airGapped) {
      airGapped = value;
    },
    get beforeServe() {
      return beforeServe;
    },
    set beforeServe(value: typeof beforeServe) {
      beforeServe = value;
    },
    addRegistry,
    fetchBag,
    deps,
  };
}

/** The state each file's "an approved update installs the packages it adds (production wiring)" block starts with. Call it once, first in the block. */
export function setupApprovedUpdate(
  fixture: ReturnType<typeof setupInstallFromRegistryPlanUpdateTests>,
) {
  const { addRegistry, deps, fetchBag } = fixture;

  function runtime() {
    return createAutoUpdateRuntime({
      db: fixture.db,
      vault: fixture.vault,
      extensionsDir: join(fixture.tmp, "extensions"),
      dataDir: join(fixture.tmp, "data"),
      fetch: fetchBag(),
      intervalHours: 24,
    });
  }

  /** ROOT 1.0.0 installed from `main`, whose 1.2.0 adds DEP (unless `rootVersions` says otherwise). */
  async function installedRoot(
    rootVersions: TestVersion[] = [
      { version: "1.0.0" },
      { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } },
    ],
    extra: Record<string, TestVersion[]> = {},
  ): Promise<void> {
    await addRegistry("main", {
      [ROOT]: rootVersions,
      [DEP]: [{ version: "1.0.0" }],
      ...extra,
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
  }

  /** Detects, then applies ROOT@1.2.0 through `extension.update`; `beforeApply` runs at the gate. */
  async function update(beforeApply: () => void | Promise<void> = () => {}) {
    _resetAutoUpdateMutexForTests();
    const rt = runtime();
    await rt.deps.forcePoll();
    let asked = 0;
    const result = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: ROOT, toVersion: "1.2.0" },
      {
        ...rt.deps,
        gate: async () => {
          asked++;
          await beforeApply();
          return "proceed" as const;
        },
      },
    )) as Record<string, unknown>;
    return { result, asked };
  }

  function versionOf(id: string): string | undefined {
    return (
      fixture.db.query("SELECT version FROM extension WHERE id = ?").get(id) as {
        version: string;
      } | null
    )?.version;
  }

  function packageRowsFor(id: string): number {
    const row = fixture.db
      .query(
        "SELECT COUNT(*) AS n FROM egress_ledger WHERE method = 'registry.package' AND payload_summary LIKE ?",
      )
      .get(`%${id}%`) as { n: number };
    return row.n;
  }

  /** The installed root's entry file: which code is on disk. */
  function rootCode(): string {
    return readFileSync(join(fixture.tmp, "extensions", ROOT, "dist", "index.js"), "utf8");
  }

  function expectNothingAdded(): void {
    expect(versionOf(ROOT)).toBe("1.0.0");
    expect(rootCode()).toContain("1.0.0");
    expect(versionOf(DEP)).toBeUndefined();
    expect(existsSync(join(fixture.tmp, "extensions", DEP))).toBe(false);
    expect(forwardDeps(fixture.db, ROOT)).toEqual([]);
  }

  return {
    runtime,
    installedRoot,
    update,
    versionOf,
    packageRowsFor,
    rootCode,
    expectNothingAdded,
  };
}
