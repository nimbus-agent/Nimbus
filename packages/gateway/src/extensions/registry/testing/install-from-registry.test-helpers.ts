import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { listExtensions } from "../../../automation/extension-store.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import { MockVault } from "../../../vault/mock.ts";
import type { ExtensionInstallApprovalRequest } from "../../install-from-local.ts";
import {
  buildMultiExtensionRegistry,
  buildTestRegistry,
  type TestRegistry,
  type TestVersion,
} from "../__fixtures__/build-test-registry.ts";
import type { InstallFromRegistryDeps } from "../install-from-registry.ts";
import { insertRegistry } from "../registry-store.ts";
export const ID = "com.example.tool";
export const NOW = Date.parse("2026-10-18T12:00:00Z");

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupInstallFromRegistryTests() {
  let db: Database;

  let tmp: string;

  let regDir: string;

  let extensionsDir: string;

  let vault: MockVault;

  let reg: TestRegistry;

  let asked: ExtensionInstallApprovalRequest[];

  let fetchCalls: number;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 77);
    tmp = mkdtempSync(join(tmpdir(), "nimbus-instreg-"));
    regDir = join(tmp, "registry");
    extensionsDir = join(tmp, "extensions");
    vault = new MockVault();
    asked = [];
    fetchCalls = 0;
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function setup(
    versions: Parameters<typeof buildTestRegistry>[1]["versions"],
    extra: Partial<Parameters<typeof buildTestRegistry>[1]> = {},
  ): Promise<void> {
    reg = await buildTestRegistry(regDir, { id: ID, versions, ...extra });
    insertRegistry(db, {
      name: "main",
      url: regDir,
      rootKey: reg.rootKey,
      rootFingerprint: publisherKeyFingerprint(reg.rootKey),
      lastSequence: 0,
      lastGeneratedAt: "2026-10-01T00:00:00Z",
      addedAt: NOW,
      lastIndexSha256: null,
    });
  }

  function deps(approve = true): InstallFromRegistryDeps {
    return {
      db,
      extensionsDir,
      vault,
      fetch: {
        fetchFn: () => {
          fetchCalls += 1;
          return Promise.reject(new Error("unexpected network"));
        },
        enforceAirGap: () => false,
        now: () => NOW,
        production: false,
        // Neutral test default: never reach the real official registry host.
        builtin: null,
      },
      approve: async (r: ExtensionInstallApprovalRequest) => {
        asked.push(r);
        return approve;
      },
    };
  }

  function resetInstalled(): void {
    db.run("DELETE FROM extension");
    rmSync(extensionsDir, { recursive: true, force: true });
  }

  return {
    get db() {
      return db;
    },
    set db(value: typeof db) {
      db = value;
    },
    get tmp() {
      return tmp;
    },
    get regDir() {
      return regDir;
    },
    get extensionsDir() {
      return extensionsDir;
    },
    get vault() {
      return vault;
    },
    get reg() {
      return reg;
    },
    get asked() {
      return asked;
    },
    set asked(value: typeof asked) {
      asked = value;
    },
    get fetchCalls() {
      return fetchCalls;
    },
    setup,
    deps,
    resetInstalled,
  };
}

export const DEP = "com.example.dep";

export const DEP2 = "com.example.dep2";

export async function codeOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: unknown }).code ?? e;
  }
  return undefined;
}

/** The state and hooks each file's "installFromRegistry installs a dependency plan" block starts with. Call it once, first in the block. */
export function setupDependencyPlan(fixture: ReturnType<typeof setupInstallFromRegistryTests>) {
  const { deps } = fixture;

  /** Remote registries served from folders by the fake fetch: `https://<name>.test/`. */
  const served = new Map<string, string>();

  let urls: string[];

  /** This test's own plan staging root: never the shared `os.tmpdir()` other workers write to. */
  let planRoot: string;

  /** The plan staging root's entries when a dependency package was fetched (staging is under way). */
  let stagingWhileFetching: string[][];

  beforeEach(() => {
    // The plan installer records each edge's registry and the dependency marker (V78), and each
    // package's kind (V79).
    fixture.db.close();
    fixture.db = new Database(":memory:");
    runIndexedSchemaMigrations(fixture.db, 79);
    served.clear();
    urls = [];
    planRoot = join(fixture.tmp, "plan-staging");
    mkdirSync(planRoot, { recursive: true });
    stagingWhileFetching = [];
  });

  async function addRemote(name: string, exts: Record<string, TestVersion[]>): Promise<string> {
    const dir = join(fixture.tmp, `reg-${name}`);
    const keys = await buildMultiExtensionRegistry(dir, exts);
    served.set(name, dir);
    insertRegistry(fixture.db, {
      name,
      url: `https://${name}.test/`,
      rootKey: keys.rootKey,
      rootFingerprint: publisherKeyFingerprint(keys.rootKey),
      lastSequence: 0,
      lastGeneratedAt: "2026-10-01T00:00:00Z",
      addedAt: NOW,
      lastIndexSha256: null,
    });
    return dir;
  }

  function planDeps(approve = true): InstallFromRegistryDeps {
    const d = deps(approve);
    d.planStagingRoot = planRoot;
    d.fetch.fetchFn = (url: string) => {
      urls.push(url);
      if (url.endsWith(`/${DEP}/1.0.0/package.tgz`)) {
        stagingWhileFetching.push(readdirSync(planRoot));
      }
      const u = new URL(url);
      const dir = served.get(u.hostname.replace(/\.test$/, ""));
      if (dir === undefined) return Promise.resolve(new Response("down", { status: 503 }));
      try {
        return Promise.resolve(
          new Response(readFileSync(join(dir, ...u.pathname.split("/").filter(Boolean)))),
        );
      } catch {
        return Promise.resolve(new Response("missing", { status: 404 }));
      }
    };
    return d;
  }

  /** Root `com.example.tool` → `com.example.dep`, both in `main`. */
  function mainWithDep(): Promise<string> {
    return addRemote("main", {
      [ID]: [{ version: "1.0.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    });
  }

  function installedIds(): string[] {
    return listExtensions(fixture.db).map((r) => r.id);
  }

  return {
    get urls() {
      return urls;
    },
    set urls(value: typeof urls) {
      urls = value;
    },
    get planRoot() {
      return planRoot;
    },
    get stagingWhileFetching() {
      return stagingWhileFetching;
    },
    addRemote,
    planDeps,
    mainWithDep,
    installedIds,
  };
}
