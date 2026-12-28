import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRegistryIndex, registryIndexDigest } from "@nimbus-dev/registry-format";
import { getRegistry, insertRegistry } from "../extensions/registry/registry-store.ts";
import type { RegistryFetchBag } from "./registry-rpc.ts";
import {
  FINGERPRINT,
  fetchBag,
  gateRecorder,
  makeRegistry,
  ROOT_KEY,
  setupRegistryRpcTests,
  signedIndex,
} from "./testing/registry-rpc.test-helpers.ts";

const scene = setupRegistryRpcTests();
const { call, pin } = scene;

function ledgerCount(): number {
  return (scene.db.query("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n;
}

describe("registry.add", () => {
  test("pins the key after approval", async () => {
    const g = gateRecorder(true);
    const out = await call("registry.add", { name: "main", url: scene.tmp }, { gate: g.gate });
    expect(out).toEqual({
      kind: "hit",
      value: {
        name: "main",
        url: scene.tmp,
        rootFingerprint: FINGERPRINT,
        extensionCount: 0,
        generatedAt: "2026-10-18T12:00:00Z",
      },
    });
    expect(g.asked).toEqual([
      {
        type: "registry.add",
        payload: {
          name: "main",
          url: scene.tmp,
          rootFingerprint: FINGERPRINT,
          extensionCount: 0,
          generatedAt: "2026-10-18T12:00:00Z",
        },
      },
    ]);
    const row = getRegistry(scene.db, "main");
    expect(row?.rootKey).toBe(ROOT_KEY);
    expect(row?.lastSequence).toBe(3);
    // The add records the document it showed the owner, so a later fetch at sequence 3 must be it.
    const served = parseRegistryIndex(readFileSync(join(scene.tmp, "index.json")));
    expect(row?.lastIndexSha256).toBe(registryIndexDigest(served));
  });

  test("a denial stores nothing and reports ERR_REGISTRY_ADD_NOT_APPROVED", async () => {
    const g = gateRecorder(false);
    await expect(
      call("registry.add", { name: "main", url: scene.tmp }, { gate: g.gate }),
    ).rejects.toThrow("ERR_REGISTRY_ADD_NOT_APPROVED");
    expect(getRegistry(scene.db, "main")).toBeUndefined();
  });

  test("records the index fetch even when denied (remote), but stores no registry row", async () => {
    const g = gateRecorder(false);
    const fetchFn = () => Promise.resolve(new Response(JSON.stringify(signedIndex(1))));
    await expect(
      call(
        "registry.add",
        { name: "main", url: "https://reg.example/r" },
        { gate: g.gate, fetch: fetchBag({ fetchFn }) },
      ),
    ).rejects.toThrow("ERR_REGISTRY_ADD_NOT_APPROVED");
    expect(ledgerCount()).toBe(1);
    expect(
      (scene.db.query("SELECT source_type FROM egress_ledger").get() as { source_type: string })
        .source_type,
    ).toBe("registry");
    expect(getRegistry(scene.db, "main")).toBeUndefined();
  });

  test("a wrong --fingerprint refuses before prompting", async () => {
    const g = gateRecorder(true);
    await expect(
      call(
        "registry.add",
        { name: "main", url: scene.tmp, fingerprint: "0".repeat(32) },
        { gate: g.gate },
      ),
    ).rejects.toThrow("ERR_REGISTRY_FINGERPRINT_MISMATCH");
    expect(g.asked).toEqual([]);
    expect(getRegistry(scene.db, "main")).toBeUndefined();
  });

  test("a matching fingerprint is trimmed and lowercased, then prompts", async () => {
    const g = gateRecorder(true);
    await call(
      "registry.add",
      { name: "main", url: scene.tmp, fingerprint: `  ${FINGERPRINT.toUpperCase()} ` },
      { gate: g.gate },
    );
    expect(g.asked).toHaveLength(1);
  });

  test("a malformed fingerprint is refused with the expected shape, before any fetch", async () => {
    const g = gateRecorder(true);
    await expect(
      call("registry.add", { name: "main", url: scene.tmp, fingerprint: "abc" }, { gate: g.gate }),
    ).rejects.toThrow("must be 32 hex characters");
    expect(g.asked).toEqual([]);
  });

  test("refuses an existing name and an existing url", async () => {
    const g = gateRecorder(true);
    await call("registry.add", { name: "main", url: scene.tmp }, { gate: g.gate });
    await expect(
      call("registry.add", { name: "main", url: "/other" }, { gate: g.gate }),
    ).rejects.toThrow("ERR_REGISTRY_EXISTS");
    await expect(
      call("registry.add", { name: "second", url: scene.tmp }, { gate: g.gate }),
    ).rejects.toThrow("ERR_REGISTRY_EXISTS");
    expect(g.asked).toHaveLength(1);
  });

  test("refuses without an owner gate and for an invalid name", async () => {
    await expect(call("registry.add", { name: "main", url: scene.tmp })).rejects.toThrow(
      "requires the owner's HITL gate",
    );
    const g = gateRecorder(true);
    await expect(
      call("registry.add", { name: "Bad Name", url: scene.tmp }, { gate: g.gate }),
    ).rejects.toThrow("ERR_INVALID_PARAMS");
  });
});

describe("registry.list", () => {
  test("reads the database only and marks an index older than 30 days stale", async () => {
    for (const [name, generatedAt] of [
      ["fresh", "2026-10-10T00:00:00Z"],
      ["old", "2026-08-01T00:00:00Z"],
    ] as const) {
      insertRegistry(scene.db, {
        name,
        url: `/r/${name}`,
        rootKey: ROOT_KEY,
        rootFingerprint: FINGERPRINT,
        lastSequence: 1,
        lastGeneratedAt: generatedAt,
        addedAt: 1,
        lastIndexSha256: null,
      });
    }
    const out = await call("registry.list", {});
    const value = (out as { value: { registries: Array<Record<string, unknown>> } }).value;
    expect(value.registries.map((r) => [r["name"], r["stale"], r["extensionCount"]])).toEqual([
      ["fresh", false, null],
      ["old", true, null],
    ]);
    expect(ledgerCount()).toBe(0);
  });
});

describe("registry.refresh", () => {
  test("reports per-registry results, a failure does not stop the rest", async () => {
    const g = gateRecorder(true);
    await call("registry.add", { name: "main", url: scene.tmp }, { gate: g.gate });
    insertRegistry(scene.db, {
      name: "gone",
      url: join(scene.tmp, "missing"),
      rootKey: ROOT_KEY,
      rootFingerprint: FINGERPRINT,
      lastSequence: 1,
      lastGeneratedAt: "2026-10-01T00:00:00Z",
      addedAt: 1,
      lastIndexSha256: null,
    });
    const out = (await call("registry.refresh", {})) as {
      value: {
        results: Array<{
          name: string;
          ok: boolean;
          error?: string;
          sequence?: number;
          extensionCount?: number;
        }>;
      };
    };
    const byName = Object.fromEntries(out.value.results.map((r) => [r.name, r]));
    expect(byName["main"]).toEqual({ name: "main", ok: true, sequence: 3, extensionCount: 0 });
    expect(byName["gone"]?.ok).toBe(false);
    expect(byName["gone"]?.error).toContain("ERR_REGISTRY_");
  });

  test("an unknown name is ERR_REGISTRY_NOT_FOUND", async () => {
    await expect(call("registry.refresh", { name: "nope" })).rejects.toThrow(
      "ERR_REGISTRY_NOT_FOUND",
    );
  });
});

describe("registry.remove", () => {
  test("returns the ids of extensions installed from it", async () => {
    const g = gateRecorder(true);
    await call("registry.add", { name: "main", url: scene.tmp }, { gate: g.gate });
    scene.db.run(
      "INSERT INTO extension (id, version, install_path, manifest_hash, entry_hash, enabled, installed_at, last_verified_at, source_registry, source_root_fingerprint, source_channel) VALUES ('acme.tool', '1.0.0', '/x', 'h', 'e', 1, 1, 1, 'main', ?, 'stable')",
      [FINGERPRINT],
    );
    const out = await call("registry.remove", { name: "main" });
    expect(out).toEqual({
      kind: "hit",
      value: { removed: true, orphanedExtensions: ["acme.tool"] },
    });
    expect(getRegistry(scene.db, "main")).toBeUndefined();
    expect(await call("registry.remove", { name: "main" })).toEqual({
      kind: "hit",
      value: { removed: false, orphanedExtensions: [] },
    });
  });
});

test("an unknown registry method is a miss", async () => {
  expect(await call("registry.nope", {})).toEqual({ kind: "miss" });
});

describe("the reserved built-in registry name", () => {
  /** A fixture built-in registry: the official root key, served from `tmp`. */
  const builtinBag = (): RegistryFetchBag =>
    fetchBag({ builtin: { url: scene.tmp, rootKey: ROOT_KEY } });

  test("registry add nimbus-trust (the trust feed's ledger name) refused, naming the feed", async () => {
    const g = gateRecorder(true);
    for (const name of ["nimbus-trust", " Nimbus-Trust "]) {
      await expect(
        call("registry.add", { name, url: scene.tmp }, { gate: g.gate }),
      ).rejects.toThrow(/ERR_REGISTRY_NAME_RESERVED.*trust feed/);
    }
    expect(g.asked).toEqual([]);
    expect(ledgerCount()).toBe(0);
  });

  test("registry add nimbus-official refused", async () => {
    const g = gateRecorder(true);
    let fetched = 0;
    const bag = fetchBag({
      builtin: { url: scene.tmp, rootKey: ROOT_KEY },
      fetchFn: () => {
        fetched += 1;
        return Promise.reject(new Error("unexpected network"));
      },
    });
    // Every spelling that would reach the stored name, refused outright: no fetch, no prompt, no
    // row, and no exception for the official URL and key themselves.
    for (const name of [
      "nimbus-official",
      "  nimbus-official ",
      "Nimbus-Official",
      "NIMBUS-OFFICIAL",
    ]) {
      await expect(
        call("registry.add", { name, url: scene.tmp }, { gate: g.gate, fetch: bag }),
      ).rejects.toThrow("ERR_REGISTRY_NAME_RESERVED");
      await expect(
        call(
          "registry.add",
          { name, url: "https://elsewhere.test/", fingerprint: FINGERPRINT },
          { gate: g.gate, fetch: bag },
        ),
      ).rejects.toThrow("ERR_REGISTRY_NAME_RESERVED");
    }
    // Refused with the production default (no builtin configured) too: the name is reserved, full stop.
    await expect(
      call("registry.add", { name: "nimbus-official", url: scene.tmp }, { gate: g.gate }),
    ).rejects.toThrow("ERR_REGISTRY_NAME_RESERVED");
    expect(g.asked).toEqual([]);
    expect(fetched).toBe(0);
    expect(ledgerCount()).toBe(0);
    expect(getRegistry(scene.db, "nimbus-official")).toBeUndefined();
    // The store refuses it too, whoever calls it.
    expect(() =>
      insertRegistry(scene.db, {
        name: "nimbus-official",
        url: scene.tmp,
        rootKey: ROOT_KEY,
        rootFingerprint: FINGERPRINT,
        lastSequence: 0,
        lastGeneratedAt: "2026-10-01T00:00:00Z",
        addedAt: 1,
        lastIndexSha256: null,
      }),
    ).toThrow("ERR_REGISTRY_NAME_RESERVED");
    // The official URL and root key under ANOTHER name stay the owner's HITL decision.
    const out = await call(
      "registry.add",
      { name: "official", url: scene.tmp, fingerprint: FINGERPRINT },
      { gate: g.gate, fetch: builtinBag() },
    );
    expect(out).toMatchObject({
      kind: "hit",
      value: { name: "official", rootFingerprint: FINGERPRINT },
    });
    expect(g.asked).toHaveLength(1);
  });

  test("search reads only the owner's registries unless includeBuiltin is set; then also the built-in one, never when air-gapped", async () => {
    makeRegistry(scene.tmp, {
      "nimbus.reader": {
        publisherId: "nimbus",
        versions: [{ version: "1.0.0", channel: "stable", name: "Reader" }],
      },
    });
    const plain = (await call("registry.search", { query: "reader" }, { fetch: builtinBag() })) as {
      value: { results: Array<{ registry: string; id: string }> };
    };
    // Today's CLI behaviour, unchanged: the built-in registry is not one the owner added.
    expect(plain.value.results).toEqual([]);
    expect(plain.value).not.toHaveProperty("builtinSkippedForAirGap");
    const withBuiltin = (await call(
      "registry.search",
      { query: "reader", includeBuiltin: true },
      { fetch: builtinBag() },
    )) as {
      value: { results: Array<{ registry: string; id: string }>; builtinSkippedForAirGap: boolean };
    };
    expect(withBuiltin.value.results.map((r) => [r.registry, r.id])).toEqual([
      ["nimbus-official", "nimbus.reader"],
    ]);
    expect(withBuiltin.value.builtinSkippedForAirGap).toBe(false);
    const airGapped = (await call(
      "registry.search",
      { query: "reader", includeBuiltin: true },
      {
        fetch: fetchBag({
          builtin: { url: scene.tmp, rootKey: ROOT_KEY },
          enforceAirGap: () => true,
        }),
      },
    )) as { value: { results: unknown[]; builtinSkippedForAirGap: boolean } };
    expect(airGapped.value.results).toEqual([]);
    expect(airGapped.value.builtinSkippedForAirGap).toBe(true);
    await expect(
      call("registry.search", { query: "reader", includeBuiltin: "yes" }, { fetch: builtinBag() }),
    ).rejects.toThrow("ERR_INVALID_PARAMS");
  });

  test("info on a built-in extension falls back to the baked report URL; never for another registry", async () => {
    const ext = {
      "acme.tool": {
        publisherId: "acme",
        versions: [{ version: "1.0.0", channel: "stable" as const, name: "Tool" }],
      },
    };
    makeRegistry(scene.tmp, ext);
    const baked = "https://github.com/nimbus-agent/nimbus-mcp-servers/issues/new";
    const withReport = fetchBag({
      builtin: { url: scene.tmp, rootKey: ROOT_KEY, reportUrl: baked },
    });
    const info = (await call(
      "registry.info",
      { id: "acme.tool", registry: "nimbus-official", reportOnly: true },
      { fetch: withReport },
    )) as { value: Record<string, unknown> };
    expect(info.value).toEqual({ registry: "nimbus-official", id: "acme.tool", reportUrl: baked });
    // A built-in config that names no report URL yields none.
    const none = (await call(
      "registry.info",
      { id: "acme.tool", registry: "nimbus-official", reportOnly: true },
      { fetch: builtinBag() },
    )) as { value: { reportUrl: unknown } };
    expect(none.value.reportUrl).toBeNull();
    // The same index under an owner registry never borrows the official destination.
    pin("main", scene.tmp);
    const owner = (await call(
      "registry.info",
      { id: "acme.tool", registry: "main", reportOnly: true },
      { fetch: withReport },
    )) as { value: { reportUrl: unknown } };
    expect(owner.value.reportUrl).toBeNull();
  });

  test("registry list does not show the builtin", async () => {
    const empty = await call("registry.list", {}, { fetch: builtinBag() });
    expect(empty).toEqual({ kind: "hit", value: { registries: [] } });
    insertRegistry(scene.db, {
      name: "community",
      url: "/r/community",
      rootKey: ROOT_KEY,
      rootFingerprint: FINGERPRINT,
      lastSequence: 1,
      lastGeneratedAt: "2026-10-10T00:00:00Z",
      addedAt: 1,
      lastIndexSha256: null,
    });
    const one = await call("registry.list", {}, { fetch: builtinBag() });
    const value = (one as { value: { registries: Array<Record<string, unknown>> } }).value;
    expect(value.registries.map((r) => r["name"])).toEqual(["community"]);
  });
});
