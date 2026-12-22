import { beforeEach, describe, expect, it, mock } from "bun:test";
import { AutoUpdateCache } from "./auto-update-cache.ts";
import { _resetAutoUpdateMutexForTests, dispatchAutoUpdateRpc } from "./auto-update-rpc.ts";
import type { AvailableUpdate } from "./auto-update-types.ts";
import { baseDeps, type Deps } from "./testing/auto-update-rpc.test-helpers.ts";

beforeEach(() => {
  _resetAutoUpdateMutexForTests();
});

describe("dispatchAutoUpdateRpc extension.checkForUpdates", () => {
  it("returns cache list when force is absent or false", async () => {
    const deps = baseDeps();
    const res = (await dispatchAutoUpdateRpc(
      "extension.checkForUpdates",
      {},
      deps,
    )) as AvailableUpdate[];
    expect(res).toHaveLength(1);
    expect(res[0]?.id).toBe("com.example.a");
  });

  it("triggers force poll when force=true", async () => {
    const deps = baseDeps();
    const forcePoll = mock(async () => {});
    deps.forcePoll = forcePoll;
    await dispatchAutoUpdateRpc("extension.checkForUpdates", { force: true }, deps);
    expect(forcePoll).toHaveBeenCalled();
  });
});

describe("dispatchAutoUpdateRpc extension.update", () => {
  it("rejects cache_miss when no entry exists", async () => {
    const deps = baseDeps();
    deps.cache = new AutoUpdateCache();
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.nope", toVersion: "1.0.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "cache_miss" });
  });

  it("rejects cache_miss when id/toVersion mismatch", async () => {
    const deps = baseDeps();
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "9.9.9" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res.reason).toBe("cache_miss");
  });

  it("rejects publisher_key_conflict, naming the source registry", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, verificationStatus: "publisher_key_conflict" });
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string; hint?: string };
    expect(res.applied).toBe(false);
    expect(res.reason).toBe("publisher_key_conflict");
    expect(res.hint).toContain("registry main");
    expect(res.hint).not.toMatch(/extension sync/);
  });

  it("--accept-publisher-key with the update's exact fingerprint proceeds, stating the change", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({
      ...cur,
      verificationStatus: "publisher_key_conflict",
      publisherKeyFingerprint: "b".repeat(32),
      publisherKeyChange: { from: ["a".repeat(32)], to: "b".repeat(32) },
    });
    const prompts: Array<Record<string, unknown>> = [];
    deps.gate = async (a) => {
      prompts.push(a.payload);
      return "proceed" as const;
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0", acceptPublisherKey: "b".repeat(32) },
      deps,
    )) as { applied: boolean };
    expect(res.applied).toBe(true);
    expect(prompts[0]?.["publisherChange"]).toEqual({
      from: ["a".repeat(32)],
      to: "b".repeat(32),
      via: "owner",
    });
    expect(prompts[0]?.["publisherChangeNote"]).toContain(
      "not vouched for by any rotation or by Nimbus",
    );
    // The apply carries the accepted fingerprint, so its re-verification decides with it.
    const applied = (deps.performUpgrade as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
      acceptedPublisherKey?: string;
    };
    expect(applied.acceptedPublisherKey).toBe("b".repeat(32));
  });

  it("--accept-publisher-key naming another fingerprint is refused, not treated as acceptance", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({
      ...cur,
      verificationStatus: "publisher_key_conflict",
      publisherKeyFingerprint: "b".repeat(32),
    });
    await expect(
      dispatchAutoUpdateRpc(
        "extension.update",
        { id: "com.example.a", toVersion: "1.1.0", acceptPublisherKey: "0".repeat(32) },
        deps,
      ),
    ).rejects.toThrow(/must name the key this update is signed with/);
    expect(deps.performUpgrade).not.toHaveBeenCalled();
  });

  it("an acceptance on an already-vouched update keeps saying what vouched for it", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({
      ...cur,
      publisherKeyFingerprint: "b".repeat(32),
      publisherKeyChange: { from: ["a".repeat(32)], to: "b".repeat(32), via: "rotation" },
    });
    const prompts: Array<Record<string, unknown>> = [];
    deps.gate = async (a) => {
      prompts.push(a.payload);
      return "proceed" as const;
    };
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0", acceptPublisherKey: "b".repeat(32) },
      deps,
    );
    expect(prompts[0]?.["publisherChange"]).toMatchObject({ via: "rotation" });
    const applied = (deps.performUpgrade as ReturnType<typeof mock>).mock.calls[0]?.[0] as {
      acceptedPublisherKey?: string;
    };
    expect(applied.acceptedPublisherKey).toBeUndefined();
  });

  it("a rotation-vouched change is stated in the prompt without any flag", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({
      ...cur,
      publisherKeyFingerprint: "b".repeat(32),
      publisherKeyChange: { from: ["a".repeat(32)], to: "b".repeat(32), via: "nimbus" },
    });
    const prompts: Array<Record<string, unknown>> = [];
    deps.gate = async (a) => {
      prompts.push(a.payload);
      return "proceed" as const;
    };
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    expect(prompts[0]?.["publisherChangeNote"]).toContain("vouched for by Nimbus");
  });

  it("rejects signature_failed", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, verificationStatus: "signature_failed" });
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res.reason).toBe("signature_failed");
  });

  it("rejects same_version", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res.reason).toBe("same_version");
  });

  it("rejects downgrade_unavailable", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "0.9.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => false;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "0.9.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res.reason).toBe("downgrade_unavailable");
  });
});

// lines 188-192: extension.update branch + unknown method throw
describe("dispatchAutoUpdateRpc unknown method", () => {
  it("throws an error containing 'unknown method:' for an unrecognized method", async () => {
    const deps = baseDeps();
    await expect(dispatchAutoUpdateRpc("extension.bogus", {}, deps)).rejects.toThrow(
      /unknown method:/,
    );
  });
});

// extension.checkForUpdates with force=false (explicit false, not just absent)
describe("dispatchAutoUpdateRpc extension.checkForUpdates force=false", () => {
  it("does not call forcePoll when force is explicitly false", async () => {
    let pollCalled = false;
    const deps = baseDeps();
    deps.forcePoll = async () => {
      pollCalled = true;
    };
    await dispatchAutoUpdateRpc("extension.checkForUpdates", { force: false }, deps);
    expect(pollCalled).toBe(false);
  });
});

describe("the verified-publisher badge on updates (R6, trust layer PR 3c)", () => {
  const BADGE = { github: "acme-dev", verifiedAt: "2026-10-20T00:00:00Z" };

  async function askedPayload(deps: Deps): Promise<Record<string, unknown>> {
    const asked: Array<Record<string, unknown>> = [];
    deps.gate = async (a) => {
      asked.push(a.payload);
      return { status: "rejected" };
    };
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    return asked[0] ?? {};
  }

  it("the listing and the prompt carry the badge, computed at read time — never cached", async () => {
    const deps = baseDeps();
    let current: typeof BADGE | null = BADGE;
    deps.verifiedPublisherOf = () => current;
    const list = (await dispatchAutoUpdateRpc("extension.checkForUpdates", {}, deps)) as Array<{
      verifiedPublisher: unknown;
    }>;
    expect(list[0]?.verifiedPublisher).toEqual(BADGE);
    const p = await askedPayload(deps);
    expect(p["verifiedPublisher"]).toEqual(BADGE);
    expect(p["publisherBadge"]).toBe("Verified publisher: @acme-dev (verified 2026-10-20)");
    // The verification is replaced (or the key revoked) after detection: no re-detection needed.
    current = null;
    const after = (await dispatchAutoUpdateRpc("extension.checkForUpdates", {}, deps)) as Array<{
      verifiedPublisher: unknown;
    }>;
    expect(after[0]?.verifiedPublisher).toBeNull();
    expect((await askedPayload(deps))["publisherBadge"]).toBe("Unverified publisher");
    expect("verifiedPublisher" in (deps.cache.get("com.example.a") ?? {})).toBe(false);
  });

  it("no badge unless the update's signature verified", async () => {
    for (const status of ["signature_failed", "publisher_key_conflict"] as const) {
      const deps = baseDeps();
      const u = deps.cache.get("com.example.a");
      if (u === undefined) throw new Error("fixture");
      deps.cache.upsert({ ...u, verificationStatus: status, publisherStatus: "unverified" });
      deps.verifiedPublisherOf = () => BADGE;
      const list = (await dispatchAutoUpdateRpc("extension.checkForUpdates", {}, deps)) as Array<{
        verifiedPublisher: unknown;
      }>;
      expect(list[0]?.verifiedPublisher).toBeNull();
    }
  });

  it("the prompt carries the signature status, so the desktop labels the signature, not the publisher", async () => {
    expect((await askedPayload(baseDeps()))["verificationStatus"]).toBe("verified");
  });

  it("without a way to ask, an update is shown as from an unverified publisher", async () => {
    const p = await askedPayload(baseDeps());
    expect(p["verifiedPublisher"]).toBeNull();
    expect(p["publisherBadge"]).toBe("Unverified publisher");
  });
});
