import { beforeEach, describe, expect, it, mock } from "bun:test";
import {
  _resetAutoUpdateMutexForTests,
  dispatchAutoUpdateRpc,
  runGrantNoteFor,
  STARTER_PACK_UPDATE_NOTE,
} from "./auto-update-rpc.ts";
import { baseDeps } from "./testing/auto-update-rpc.test-helpers.ts";

beforeEach(() => {
  _resetAutoUpdateMutexForTests();
});

describe("dispatchAutoUpdateRpc extension.update", () => {
  it("gates upgrade through extension.autoUpdate", async () => {
    const deps = baseDeps();
    const gate = mock(async () => "proceed" as const);
    deps.gate = gate;
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    const calls = (gate as unknown as { mock: { calls: Array<[unknown]> } }).mock.calls;
    const action = calls[0]?.[0] as { type: string; payload: Record<string, unknown> } | undefined;
    expect(action?.type).toBe("extension.autoUpdate");
    // The prompt names where the update comes from; no field is `*Key`-named (the executor
    // would redact it to [REDACTED]).
    expect(action?.payload).toMatchObject({
      sourceRegistry: "main",
      rootFingerprint: "c".repeat(32),
    });
    expect(Object.keys(action?.payload ?? {}).filter((k) => /key/i.test(k))).toEqual([]);
  });

  it("returns applied=false / reason=user_rejected when gate rejects", async () => {
    const deps = baseDeps();
    deps.gate = async () => ({ status: "rejected" as const });
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "user_rejected" });
  });

  it("calls performUpgrade on approval", async () => {
    const deps = baseDeps();
    const performUpgrade = mock(async () => ({ orphanedDependencies: [] }));
    deps.performUpgrade = performUpgrade;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean };
    expect(performUpgrade).toHaveBeenCalled();
    expect(res.applied).toBe(true);
  });

  it("calls performDowngrade on approval when toVersion < installed", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => true;
    const performDowngrade = mock(async () => ({ orphanedDependencies: [] }));
    deps.performDowngrade = performDowngrade;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.0.0" },
      deps,
    )) as { applied: boolean };
    expect(performDowngrade).toHaveBeenCalled();
    expect(res.applied).toBe(true);
  });

  it("a downgrade result names the dependencies it left orphaned, and the gate shows no plan", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => true;
    const gated: unknown[] = [];
    deps.gate = async (action) => {
      gated.push(action);
      return "proceed" as const;
    };
    deps.performDowngrade = async () => ({ orphanedDependencies: ["dep.new", "dep.child"] });
    const res = await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.0.0" },
      deps,
    );
    expect(res).toEqual({
      applied: true,
      jobId: "d".repeat(16),
      orphanedDependencies: ["dep.new", "dep.child"],
    });
    expect(JSON.stringify(gated)).not.toContain("planText");
  });

  it("a downgrade that orphans nothing carries no orphanedDependencies field", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => true;
    const res = await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.0.0" },
      deps,
    );
    expect(res).toEqual({ applied: true, jobId: "d".repeat(16) });
  });

  it("refuses a forward update whose source registry is gone, before the gate", async () => {
    const deps = baseDeps();
    const gate = mock(async () => "proceed" as const);
    deps.gate = gate;
    deps.isSourceCurrent = async () => false;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean; reason?: string; hint?: string };
    expect(res).toMatchObject({ applied: false, reason: "source_registry_changed" });
    expect(res.hint).toContain("source registry main was removed or re-pinned");
    expect(gate).not.toHaveBeenCalled();
  });

  it("a downgrade from a cached _prev needs no source registry", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => true;
    deps.isSourceCurrent = async () => false;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.0.0" },
      deps,
    )) as { applied: boolean };
    expect(res.applied).toBe(true);
  });

  it("a cached update to a prerelease reaches the gate (SemVer 2.0.0, not x.y.z only)", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.1.0-beta.1" });
    deps.getInstalledVersion = async () => "1.0.0";
    const gated: Array<{ type: string }> = [];
    deps.gate = async (action) => {
      gated.push(action);
      return "proceed";
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0-beta.1" },
      deps,
    )) as { applied: boolean };
    expect(gated.map((g) => g.type)).toEqual(["extension.autoUpdate"]);
    expect(res.applied).toBe(true);
  });

  it("an installed prerelease updates to its release: 1.1.0-beta.1 -> 1.1.0 is an upgrade", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, fromVersion: "1.1.0-beta.1", toVersion: "1.1.0" });
    deps.getInstalledVersion = async () => "1.1.0-beta.1";
    const gated: Array<{ type: string }> = [];
    deps.gate = async (action) => {
      gated.push(action);
      return "proceed";
    };
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    )) as { applied: boolean };
    expect(gated.map((g) => g.type)).toEqual(["extension.autoUpdate"]);
    expect(res.applied).toBe(true);
  });

  it("a release -> its own prerelease is still a downgrade", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, fromVersion: "1.1.0", toVersion: "1.1.0-beta.1" });
    deps.getInstalledVersion = async () => "1.1.0";
    deps.hasPrevVersion = async () => false;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0-beta.1" },
      deps,
    )) as { applied: boolean; reason?: string };
    expect(res).toEqual({ applied: false, reason: "downgrade_unavailable" });
  });

  it("a version that is not strict SemVer is refused via InvalidVersionFormat", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "v1.1" });
    deps.getInstalledVersion = async () => "1.0.0";
    await expect(
      dispatchAutoUpdateRpc("extension.update", { id: "com.example.a", toVersion: "v1.1" }, deps),
    ).rejects.toThrow(/unsupported version format/i);
  });
});

describe("dispatchAutoUpdateRpc extension.update — runGrantNote (extension runtime PR 3)", () => {
  async function askedPayload(hasRunGrant?: (id: string) => Promise<boolean>) {
    const deps = baseDeps();
    const asked: Array<Record<string, unknown>> = [];
    deps.gate = async (a) => {
      asked.push(a.payload);
      return { status: "rejected" };
    };
    if (hasRunGrant !== undefined) deps.hasRunGrant = hasRunGrant;
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    expect(asked).toHaveLength(1);
    return asked[0] ?? {};
  }

  it("carries the re-approve note when the extension holds a run grant", async () => {
    const p = await askedPayload(async (id) => id === "com.example.a");
    expect(p["runGrantNote"]).toBe(
      "Running the new version will need a new `nimbus extension approve com.example.a`.",
    );
  });

  it("an update that turns the extension into a starter pack says so, not approve", async () => {
    const deps = baseDeps();
    const cached = deps.cache.get("com.example.a");
    if (cached === undefined) throw new Error("fixture missing");
    deps.cache.upsert({ ...cached, toStarterPack: true });
    const asked: Array<Record<string, unknown>> = [];
    deps.gate = async (a) => {
      asked.push(a.payload);
      return { status: "rejected" };
    };
    deps.hasRunGrant = async () => true;
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    expect(asked[0]?.["runGrantNote"]).toBe(
      "The new version is a starter pack: it has no code to run, and its approval to run is removed.",
    );
  });

  it("the applied result says the grant was dropped, and the pack case says rootKind", async () => {
    const run = async (grant: boolean, pack: boolean) => {
      const deps = baseDeps();
      const cached = deps.cache.get("com.example.a");
      if (cached === undefined) throw new Error("fixture missing");
      if (pack) deps.cache.upsert({ ...cached, toStarterPack: true });
      deps.hasRunGrant = async () => grant;
      return (await dispatchAutoUpdateRpc(
        "extension.update",
        { id: "com.example.a", toVersion: "1.1.0" },
        deps,
      )) as Record<string, unknown>;
    };
    const dropped = await run(true, false);
    expect(dropped["applied"]).toBe(true);
    expect(dropped["grantDropped"]).toBe(true);
    expect("rootKind" in dropped).toBe(false);
    const none = await run(false, false);
    expect("grantDropped" in none).toBe(false);
    const pack = await run(true, true);
    expect(pack["grantDropped"]).toBe(true);
    expect(pack["rootKind"]).toBe("starter-pack");
  });

  it("omits the note when there is no run grant, or no way to ask", async () => {
    expect("runGrantNote" in (await askedPayload(async () => false))).toBe(false);
    expect("runGrantNote" in (await askedPayload())).toBe(false);
  });

  describe("a grant the owner narrowed (I52)", () => {
    const BASE =
      "Running the new version will need a new `nimbus extension approve com.example.a`.";
    const NARROWED =
      " The earlier network narrowing is not carried over: the new approval starts from everything the new version declares.";

    async function payloadWith(
      grant: boolean,
      narrowed: ((id: string) => Promise<boolean>) | undefined,
      pack = false,
    ) {
      const deps = baseDeps();
      if (pack) {
        const cached = deps.cache.get("com.example.a");
        if (cached === undefined) throw new Error("fixture missing");
        deps.cache.upsert({ ...cached, toStarterPack: true });
      }
      const asked: Array<Record<string, unknown>> = [];
      deps.gate = async (a) => {
        asked.push(a.payload);
        return { status: "rejected" };
      };
      deps.hasRunGrant = async () => grant;
      if (narrowed !== undefined) deps.isRunGrantNarrowed = narrowed;
      await dispatchAutoUpdateRpc(
        "extension.update",
        { id: "com.example.a", toVersion: "1.1.0" },
        deps,
      );
      return asked[0] ?? {};
    }

    it("runGrantNoteFor appends the sentence only when narrowed", () => {
      expect(runGrantNoteFor("com.example.a", true)).toBe(BASE + NARROWED);
      expect(runGrantNoteFor("com.example.a", false)).toBe(BASE);
    });

    it("a narrowed grant: the note says the narrowing is not carried over", async () => {
      const asked: string[] = [];
      const p = await payloadWith(true, async (id) => {
        asked.push(id);
        return true;
      });
      expect(p["runGrantNote"]).toBe(BASE + NARROWED);
      expect(asked).toEqual(["com.example.a"]);
    });

    it("a grant that is not narrowed, or no way to ask, or a throwing reader: no sentence", async () => {
      expect((await payloadWith(true, async () => false))["runGrantNote"]).toBe(BASE);
      expect((await payloadWith(true, undefined))["runGrantNote"]).toBe(BASE);
      const throwing = async (): Promise<boolean> => {
        throw new Error("unreadable");
      };
      expect((await payloadWith(true, throwing))["runGrantNote"]).toBe(BASE);
    });

    it("no grant: no note at all, whatever the narrowing reader says", async () => {
      expect("runGrantNote" in (await payloadWith(false, async () => true))).toBe(false);
    });

    it("an update to a starter pack keeps the starter-pack note (the grant goes anyway)", async () => {
      expect((await payloadWith(true, async () => true, true))["runGrantNote"]).toBe(
        STARTER_PACK_UPDATE_NOTE,
      );
    });
  });
});
