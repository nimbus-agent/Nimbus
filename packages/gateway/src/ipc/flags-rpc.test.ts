import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { dispatchFlagsRpc, type FlagsListResult, FlagsRpcError } from "./flags-rpc.ts";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const dirs: string[] = [];
const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function seed(): Database {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const put = (service: string, key: string, metadata: Record<string, unknown>) =>
    upsertIndexedItem(db, {
      service,
      type: "feature_flag",
      externalId: key,
      title: key,
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata,
    });
  put("launchdarkly", "proj:old", {
    env_states: { prod: true },
    environments: ["prod"],
    updated_at: NOW - 200 * DAY,
  });
  put("launchdarkly", "proj:new", {
    env_states: { prod: true },
    environments: ["prod"],
    updated_at: NOW - DAY,
  });
  put("split", "ws:a", { environments: ["prod"] });
  put("unleash", "proj:old", { stale: true, environments: ["dev"] });
  return db;
}

function configDir(toml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-flags-rpc-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return dir;
}

async function call(method: string, params: unknown, db: Database, dir?: string): Promise<unknown> {
  const out = await dispatchFlagsRpc(method, params, {
    db,
    now: () => NOW,
    ...(dir === undefined ? {} : { configDir: dir }),
  });
  if (out.kind !== "hit") throw new Error("miss");
  return out.value;
}

describe("flags.list", () => {
  test("lists every flag with its verdict and the report", async () => {
    const r = (await call("flags.list", {}, seed())) as FlagsListResult;
    expect(r.flags).toHaveLength(4);
    expect(r.report.stale).toBe(2);
    expect(r.report.cannotJudge).toEqual({ split: 1 });
    expect(r.staleAfterDays).toBe(90);
  });

  test("stale: true keeps only stale flags, with their rules", async () => {
    const r = (await call("flags.list", { stale: true }, seed())) as FlagsListResult;
    expect(r.flags.map((f) => `${f.service}:${f.key}:${f.rules.join("+")}`)).toEqual([
      "launchdarkly:proj:old:on-everywhere-unchanged",
      "unleash:proj:old:unleash-stale",
    ]);
  });

  test("environment filter", async () => {
    const r = (await call("flags.list", { environment: "dev" }, seed())) as FlagsListResult;
    expect(r.flags.map((f) => f.service)).toEqual(["unleash"]);
  });

  test("matched counts every flag before the limit", async () => {
    const r = (await call("flags.list", { limit: 1 }, seed())) as FlagsListResult;
    expect(r.flags).toHaveLength(1);
    expect(r.matched).toBe(4);
  });

  test("rejects unknown params and a bad limit", async () => {
    await expect(call("flags.list", { nope: 1 }, seed())).rejects.toBeInstanceOf(FlagsRpcError);
    await expect(call("flags.list", { limit: 0 }, seed())).rejects.toBeInstanceOf(FlagsRpcError);
    await expect(call("flags.list", { limit: 501 }, seed())).rejects.toBeInstanceOf(FlagsRpcError);
  });

  test("an unknown service is an error", async () => {
    const dir = configDir(`[ci.service.payments]\nrepos = ["github:acme/pay"]\n`);
    await expect(call("flags.list", { service: "nope" }, seed(), dir)).rejects.toThrow(
      /ERR_FLAGS_UNKNOWN_SERVICE/,
    );
  });

  test("a service without bindings answers a note, not a silent empty list", async () => {
    const dir = configDir(`[ci.service.payments]\nrepos = ["github:acme/pay"]\n`);
    const r = (await call("flags.list", { service: "payments" }, seed(), dir)) as FlagsListResult;
    expect(r.flags).toEqual([]);
    expect(r.note).toContain("binds no feature flags");
  });

  test("a bound service lists its flags", async () => {
    const dir = configDir(
      `[ci.service.payments]\nrepos = ["github:acme/pay"]\nfeature_flags = ["launchdarkly:proj"]\n`,
    );
    const r = (await call("flags.list", { service: "payments" }, seed(), dir)) as FlagsListResult;
    expect(r.flags.map((f) => f.key).sort()).toEqual(["proj:new", "proj:old"]);
  });

  test("[flags] stale_after_days is honoured", async () => {
    const dir = configDir(`[flags]\nstale_after_days = 365\n`);
    const r = (await call("flags.list", { stale: true }, seed(), dir)) as FlagsListResult;
    expect(r.staleAfterDays).toBe(365);
    expect(r.flags.map((f) => f.service)).toEqual(["unleash"]);
  });
});

describe("flags.show", () => {
  test("by qualified key", async () => {
    const r = (await call("flags.show", { key: "launchdarkly:proj:old" }, seed())) as {
      flag: { key: string; verdict: string; envStates: unknown } | null;
    };
    expect(r.flag?.key).toBe("proj:old");
    expect(r.flag?.verdict).toBe("stale");
    expect(r.flag?.envStates).toEqual({ prod: true });
  });

  test("a missing key is null", async () => {
    expect(await call("flags.show", { key: "launchdarkly:proj:none" }, seed())).toEqual({
      flag: null,
    });
  });

  test("an ambiguous bare key is an error", async () => {
    await expect(call("flags.show", { key: "proj:old" }, seed())).rejects.toThrow(
      /ERR_FLAGS_AMBIGUOUS/,
    );
  });

  test("an unambiguous bare key resolves", async () => {
    const r = (await call("flags.show", { key: "ws:a" }, seed())) as { flag: { service: string } };
    expect(r.flag.service).toBe("split");
  });
});
