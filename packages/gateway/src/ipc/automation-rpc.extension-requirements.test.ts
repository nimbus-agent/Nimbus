import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { insertExtensionRow } from "../automation/extension-store.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { MockVault } from "../vault/mock.ts";
import { dispatchAutomationRpc } from "./automation-rpc.ts";
import { seededDb } from "./testing/index-db.test-helpers.ts";

/** Stands in for `connectorRequirementStatuses` and always throws. */
const failingStatuses = (): Promise<never> => Promise.reject(new Error("requirements unavailable"));

/** Counts reads per key. */
class CountingVault extends MockVault {
  private readonly counts = new Map<string, number>();
  override get(key: string): Promise<string | null> {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    return super.get(key);
  }
  reads(key: string): number {
    return this.counts.get(key) ?? 0;
  }
}

/** A Vault whose every read fails, as a locked keychain does. */
class ThrowingVault extends MockVault {
  override get(_key: string): Promise<string | null> {
    return Promise.reject(new Error("vault locked"));
  }
}

describe("extension.info / extension.list — connector requirements", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-ext-requires-"));
  });
  afterEach(() => {
    rmDirWithRetry(tmp);
  });

  /** An installed row whose on-disk manifest hashes to the recorded `manifest_hash`. */
  function installWithManifest(db: Database, id: string, requires?: string[]): void {
    const dir = join(tmp, id);
    mkdirSync(dir, { recursive: true });
    const bytes = JSON.stringify({
      id,
      version: "1.0.0",
      entry: "dist/index.js",
      ...(requires === undefined ? {} : { requires: { connectors: requires } }),
    });
    writeFileSync(join(dir, "nimbus.extension.json"), bytes);
    insertExtensionRow(db, {
      id,
      version: "1.0.0",
      install_path: dir,
      manifest_hash: createHash("sha256").update(bytes).digest("hex"),
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
    });
  }

  test("requires is computed only when asked, so a poller reads nothing from the Vault", async () => {
    const db = seededDb();
    installWithManifest(db, "com.example.a", ["github"]);
    const vault = new MockVault();
    let reads = 0;
    const get = vault.get.bind(vault);
    vault.get = async (key: string) => {
      reads += 1;
      return get(key);
    };
    const list = (await dispatchAutomationRpc({
      method: "extension.list",
      params: {},
      db,
      vault,
    })) as { value: { extensions: Array<{ requires?: unknown }> } };
    const info = (await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.a" },
      db,
      vault,
    })) as { value: { extension: { requires?: unknown } } };
    expect(list.value.extensions[0]?.requires).toBeUndefined();
    expect(info.value.extension.requires).toBeUndefined();
    expect(reads).toBe(0);
  });

  type Req = { connector: string; state: string; requiredBy: string[]; fix: string[] };

  test("extension.info shows requires", async () => {
    const db = seededDb();
    installWithManifest(db, "com.example.a", ["github"]);
    installWithManifest(db, "com.example.none");
    const vault = new MockVault();
    const info = async (id: string) =>
      (
        (await dispatchAutomationRpc({
          method: "extension.info",
          params: { id, includeRequires: true },
          db,
          vault,
        })) as {
          value: { extension: { requires?: unknown[] } };
        }
      ).value.extension.requires;
    expect(await info("com.example.a")).toEqual([
      {
        connector: "github",
        state: "not_connected",
        owner: { kind: "bundled" },
        fix: ["nimbus connector auth github --token <token>"],
        // github connects with a token, not OAuth: its fix is not interactive.
        interactive: false,
        requiredBy: ["com.example.a"],
      },
    ]);
    expect(await info("com.example.none")).toEqual([]);
  });

  test("extension.info omits requires without a Vault", async () => {
    const db = seededDb();
    installWithManifest(db, "com.example.a", ["github"]);
    const out = (await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.a", includeRequires: true },
      db,
    })) as { value: { extension: Record<string, unknown> } };
    expect("requires" in out.value.extension).toBe(false);
  });

  test("extension.list items carry requires", async () => {
    const db = seededDb();
    installWithManifest(db, "com.example.a", ["github"]);
    installWithManifest(db, "com.example.b", ["slack", "github"]);
    installWithManifest(db, "com.example.c");
    const out = (await dispatchAutomationRpc({
      method: "extension.list",
      params: { includeRequires: true },
      db,
      vault: new MockVault(),
    })) as { value: { extensions: Array<{ id: string; requires?: Req[] }> } };
    expect(
      out.value.extensions.map((e) => [
        e.id,
        e.requires?.map((r) => [r.connector, r.state, r.requiredBy]),
      ]),
    ).toEqual([
      ["com.example.a", [["github", "not_connected", ["com.example.a"]]]],
      [
        "com.example.b",
        [
          ["github", "not_connected", ["com.example.b"]],
          ["slack", "not_connected", ["com.example.b"]],
        ],
      ],
      ["com.example.c", []],
    ]);
  });

  test("extension.install reports the root's connector requirements", async () => {
    const src = join(tmp, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "com.example.needs",
        version: "1.0.0",
        entry: "dist/index.js",
        requires: { connectors: ["slack"] },
      }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    const install = (vault: MockVault | undefined, extensionsDir: string) =>
      dispatchAutomationRpc({
        method: "extension.install",
        params: { sourcePath: src },
        db: seededDb(),
        extensionsDir,
        ownerGate: async () => true,
        ...(vault === undefined ? {} : { vault }),
      }) as Promise<{ value: Record<string, unknown> }>;
    const out = await install(new MockVault(), join(tmp, "installed"));
    expect(out.value["kind"]).toBe("extension");
    expect(
      (out.value["connectorRequirements"] as Req[]).map((r) => [
        r.connector,
        r.state,
        r.requiredBy,
      ]),
    ).toEqual([["slack", "not_connected", ["com.example.needs"]]]);

    const bare = await install(undefined, join(tmp, "installed-novault"));
    expect("connectorRequirements" in bare.value).toBe(false);
  });

  test("a throwing vault read yields unknown, list still returns", async () => {
    const db = seededDb();
    installWithManifest(db, "com.example.a", ["github"]);
    installWithManifest(db, "com.example.b", ["slack"]);
    const out = (await dispatchAutomationRpc({
      method: "extension.list",
      params: { includeRequires: true },
      db,
      vault: new ThrowingVault(),
    })) as { value: { extensions: Array<{ id: string; requires?: Req[] }> } };
    expect(
      out.value.extensions.map((e) => [
        e.id,
        e.requires?.map((r) => [r.connector, r.state, r.fix]),
      ]),
    ).toEqual([
      ["com.example.a", [["github", "unknown", []]]],
      ["com.example.b", [["slack", "unknown", []]]],
    ]);
  });

  test("extension.list reads a connector shared by two extensions from the Vault once", async () => {
    const db = seededDb();
    installWithManifest(db, "com.example.a", ["github"]);
    installWithManifest(db, "com.example.b", ["github"]);
    const vault = new CountingVault();
    const out = (await dispatchAutomationRpc({
      method: "extension.list",
      params: { includeRequires: true },
      db,
      vault,
    })) as { value: { extensions: Array<{ id: string; requires?: Req[] }> } };
    expect(out.value.extensions.map((e) => e.requires?.map((r) => r.requiredBy))).toEqual([
      [["com.example.a"]],
      [["com.example.b"]],
    ]);
    const githubKeys = CONNECTOR_VAULT_SECRET_KEYS.github;
    expect(githubKeys.length).toBeGreaterThan(0);
    for (const key of githubKeys) expect(vault.reads(key)).toBeLessThanOrEqual(1);
    expect(githubKeys.some((key) => vault.reads(key) === 1)).toBe(true);
  });

  test("a failing requirement computation omits requires and never fails the list", async () => {
    const db = seededDb();
    installWithManifest(db, "com.example.a", ["github"]);
    installWithManifest(db, "com.example.none");
    const out = (await dispatchAutomationRpc({
      method: "extension.list",
      params: { includeRequires: true },
      db,
      vault: new MockVault(),
      requirementStatuses: failingStatuses,
    })) as { value: { extensions: Array<Record<string, unknown>> } };
    expect(out.value.extensions.map((e) => [e["id"], "requires" in e])).toEqual([
      ["com.example.a", false],
      ["com.example.none", true],
    ]);
  });

  test("a failing requirement computation never fails a local install", async () => {
    const src = join(tmp, "src-fail");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "com.example.needs",
        version: "1.0.0",
        entry: "dist/index.js",
        requires: { connectors: ["slack"] },
      }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    const db = seededDb();
    const asked: Array<Record<string, unknown>> = [];
    const out = (await dispatchAutomationRpc({
      method: "extension.install",
      params: { sourcePath: src },
      db,
      extensionsDir: join(tmp, "installed-fail"),
      ownerGate: async (a) => {
        asked.push(a.payload);
        return true;
      },
      vault: new MockVault(),
      requirementStatuses: failingStatuses,
    })) as { value: Record<string, unknown> };
    expect(out.value["id"]).toBe("com.example.needs");
    expect("connectorRequirements" in out.value).toBe(false);
    expect(asked).toHaveLength(1);
    expect("connectorRequirements" in (asked[0] ?? {})).toBe(false);
    expect(asked[0]?.["planText"]).toBeUndefined();
  });
});
