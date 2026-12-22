import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { rmDirWithRetry } from "../../../../test/helpers/rm-dir-with-retry.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import { MockVault } from "../../../vault/mock.ts";
import { resolveClosure } from "../../dependency-graph.ts";
import type {
  ExtensionManifestForSolver,
  InstalledForSolver,
  InstallPlan,
} from "../../dependency-types.ts";
import type { TestVersion } from "../__fixtures__/build-test-registry.ts";
import { buildMultiExtensionRegistry } from "../__fixtures__/build-test-registry.ts";
import type { BuiltinRegistryConfig } from "../builtin-registry.ts";
import type { InstallFromRegistryDeps } from "../install-from-registry.ts";
import type { RegistryDependencyResolver } from "../registry-dependency-fetcher.ts";
import { createRegistryDependencyResolver } from "../registry-dependency-fetcher.ts";
import { getRegistry, insertRegistry } from "../registry-store.ts";

export const NOW = Date.parse("2026-10-28T12:00:00Z");
export const ROOT_ID = "com.example.root";

export function rootNeeding(
  dependsOn: ExtensionManifestForSolver["dependsOn"],
): ExtensionManifestForSolver {
  return { id: ROOT_ID, version: "1.0.0", ...(dependsOn === undefined ? {} : { dependsOn }) };
}

export function solve(
  r: RegistryDependencyResolver,
  root: ExtensionManifestForSolver,
  installed: ReadonlyMap<string, InstalledForSolver> = new Map(),
): Promise<InstallPlan> {
  return resolveClosure(root, r.rootSource, r.fetcher, { installed, activeConstraints: new Map() });
}

export async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

export const ONE: TestVersion[] = [{ version: "1.0.0" }];

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegistryDependencyFetcherTests() {
  let db: Database;

  let tmp: string;

  let vault: MockVault;

  let rootKey: string;

  /** Remote registries are served from these folders by a fake `fetchFn`: `https://<name>.test/`. */
  const served = new Map<string, string>();

  /** Whether the fake gateway is air-gapped: remote registries are then refused before any request. */
  let airGapped = false;

  /** The built-in registry these deps carry (none unless a test serves one). */
  let builtin: BuiltinRegistryConfig | null = null;

  /** Every request the harness `fetchFn` was asked to make. */
  let fetchCalls = 0;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 78);
    tmp = mkdtempSync(join(tmpdir(), "nimbus-depfetch-"));
    vault = new MockVault();
    served.clear();
    airGapped = false;
    builtin = null;
    fetchCalls = 0;
  });

  afterEach(() => {
    db.close();
    rmDirWithRetry(tmp);
  });

  /**
   * A registry carrying `exts`, added as an owner registry: remote (`https://<name>.test/`, served
   * from its folder) unless `local`, whose URL is the folder itself.
   */
  async function addRegistry(
    name: string,
    exts: Record<string, TestVersion[]>,
    extra: Parameters<typeof buildMultiExtensionRegistry>[2] = {},
    { local = false }: { local?: boolean } = {},
  ): Promise<string> {
    const dir = join(tmp, name);
    rootKey = (await buildMultiExtensionRegistry(dir, exts, extra)).rootKey;
    if (!local) served.set(name, dir);
    insertRegistry(db, {
      name,
      url: local ? dir : `https://${name}.test/`,
      rootKey,
      rootFingerprint: publisherKeyFingerprint(rootKey),
      lastSequence: 0,
      lastGeneratedAt: "2026-10-01T00:00:00Z",
      addedAt: 1,
      lastIndexSha256: null,
    });
    return dir;
  }

  function deps(): InstallFromRegistryDeps {
    return {
      db,
      extensionsDir: join(tmp, "extensions"),
      vault,
      fetch: {
        fetchFn: async (url) => {
          fetchCalls++;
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
        builtin,
      },
      approve: async () => true,
    };
  }

  function ledger(method?: string): number {
    const row =
      method === undefined
        ? db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()
        : db.query("SELECT COUNT(*) AS n FROM egress_ledger WHERE method = ?").get(method);
    return (row as { n: number }).n;
  }

  function resolverFor(name: string, channel: "stable" | "beta" = "stable") {
    const reg = getRegistry(db, name);
    if (reg === undefined) throw new Error(`no registry ${name}`);
    return createRegistryDependencyResolver(deps(), { reg, channel });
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
    served,
    get airGapped() {
      return airGapped;
    },
    set airGapped(value: typeof airGapped) {
      airGapped = value;
    },
    get builtin() {
      return builtin;
    },
    set builtin(value: typeof builtin) {
      builtin = value;
    },
    get fetchCalls() {
      return fetchCalls;
    },
    set fetchCalls(value: typeof fetchCalls) {
      fetchCalls = value;
    },
    addRegistry,
    deps,
    ledger,
    resolverFor,
  };
}
