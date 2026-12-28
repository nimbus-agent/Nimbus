import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import { MockVault } from "../../../vault/mock.ts";
import { verifyManifestSignature } from "../../verify-signature.ts";
import {
  buildMultiExtensionRegistry,
  type buildTestRegistry,
  type TestVersion,
} from "../__fixtures__/build-test-registry.ts";
import type { RegistryFetchDeps } from "../registry-fetch.ts";
import { insertRegistry } from "../registry-store.ts";
import type { InstalledRegistryRow, RegistryUpdateSourceDeps } from "../registry-update-source.ts";
export const signal = new AbortController().signal;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegistryUpdateSourceTests() {
  let db: Database;

  let tmp: string;

  let vault: MockVault;

  let rootKey: string;

  /** Remote registries are served from these folders by a fake `fetchFn`: `https://<name>.test/`. */
  const served = new Map<string, string>();

  let failing: Set<string>;

  /** Registries whose index is served but every other file (manifests, packages) is not. */
  let indexOnly: Set<string>;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 77);
    tmp = mkdtempSync(join(tmpdir(), "nimbus-regupd-"));
    vault = new MockVault();
    served.clear();
    failing = new Set();
    indexOnly = new Set();
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  /** One registry folder carrying several extensions. */
  async function buildRegistry(
    name: string,
    exts: Record<string, TestVersion[]>,
    extra: Partial<Parameters<typeof buildTestRegistry>[1]> = {},
  ): Promise<string> {
    const dir = join(tmp, name);
    rootKey = (await buildMultiExtensionRegistry(dir, exts, extra)).rootKey;
    return dir;
  }

  function addRegistry(name: string, dir: string, remote: boolean): void {
    if (remote) served.set(name, dir);
    insertRegistry(db, {
      name,
      url: remote ? `https://${name}.test/` : dir,
      rootKey,
      rootFingerprint: publisherKeyFingerprint(rootKey),
      lastSequence: 0,
      lastGeneratedAt: "2026-10-01T00:00:00Z",
      addedAt: 1,
      lastIndexSha256: null,
    });
  }

  function fetchDeps(): RegistryFetchDeps {
    return {
      db,
      fetchFn: async (url) => {
        const u = new URL(url);
        const name = u.hostname.replace(/\.test$/, "");
        const dir = served.get(name);
        if (dir === undefined || failing.has(name)) return new Response("down", { status: 503 });
        if (indexOnly.has(name) && !u.pathname.endsWith("/index.json")) {
          return new Response("down", { status: 503 });
        }
        try {
          return new Response(readFileSync(join(dir, ...u.pathname.split("/").filter(Boolean))));
        } catch {
          return new Response("missing", { status: 404 });
        }
      },
      enforceAirGap: () => false,
      now: () => 1000,
      production: false,
    };
  }

  function deps(): RegistryUpdateSourceDeps {
    return {
      db,
      fetch: fetchDeps(),
      vault,
      verifyManifestSignature: (m, k) =>
        verifyManifestSignature(m as Parameters<typeof verifyManifestSignature>[0], k),
      now: () => 42,
    };
  }

  function row(
    id: string,
    registry: string,
    over: Partial<InstalledRegistryRow> & { channel?: "stable" | "beta" } = {},
  ): InstalledRegistryRow {
    const { channel, ...rest } = over;
    return {
      id,
      version: "1.0.0",
      enabled: 1,
      source: {
        registry,
        rootFingerprint: publisherKeyFingerprint(rootKey),
        channel: channel ?? "stable",
      },
      publisherId: "acme",
      manifest: {
        id,
        version: "1.0.0",
        updateChannel: "stable",
        permissions: { network: [], filesystem: { read: [], write: [] } },
      },
      ...rest,
    };
  }

  function ledger(method: string): number {
    return (
      db.query("SELECT COUNT(*) AS n FROM egress_ledger WHERE method = ?").get(method) as {
        n: number;
      }
    ).n;
  }

  return {
    get db() {
      return db;
    },
    get vault() {
      return vault;
    },
    get rootKey() {
      return rootKey;
    },
    get failing() {
      return failing;
    },
    get indexOnly() {
      return indexOnly;
    },
    buildRegistry,
    addRegistry,
    deps,
    row,
    ledger,
  };
}
