import { beforeEach, describe, expect, it, mock } from "bun:test";
import { codeUnitCompare } from "@nimbus-dev/registry-format";
import { consentDisplayPayload } from "../engine/executor.ts";
import { _resetAutoUpdateMutexForTests, dispatchAutoUpdateRpc } from "./auto-update-rpc.ts";
import type { AddedPackage, AvailableUpdate, UpdatePlan } from "./auto-update-types.ts";
import type { QualityChange } from "./registry/version-evidence.ts";
import { baseDeps, type Deps, fakePlan } from "./testing/auto-update-rpc.test-helpers.ts";

beforeEach(() => {
  _resetAutoUpdateMutexForTests();
});

describe("the update approval states reach and the file outcome", () => {
  const evidence = (text: string) => ({
    networkReach: text,
    reachKind: "hosts" as const,
    fileAccess: "reads none · writes none",
    canRunHere: true,
    checked: true,
  });

  async function ask(
    deps: Deps,
    params: Record<string, unknown> = { id: "com.example.a", toVersion: "1.1.0" },
  ): Promise<Record<string, unknown> | undefined> {
    let payload: Record<string, unknown> | undefined;
    const gate = deps.gate;
    deps.gate = async (a) => {
      payload = a.payload;
      return gate(a);
    };
    await dispatchAutoUpdateRpc("extension.update", params, deps);
    return payload;
  }

  it("the reach covers the version after the diff, and the plan's added permissions", async () => {
    const deps = baseDeps();
    const seen: Array<[AvailableUpdate, unknown]> = [];
    deps.updateAccess = (cached, added) => {
      seen.push([cached, added]);
      return evidence("network access to b.com");
    };
    const payload = await ask(deps);
    expect(payload?.["networkReach"]).toBe("network access to b.com");
    expect(payload?.["fileAccess"]).toBe("reads none · writes none");
    expect(seen[0]?.[1]).toBeUndefined();
  });

  it("the payload's field set is the one the desktop preview fixture is built from", async () => {
    const deps = baseDeps();
    deps.updateAccess = () => evidence("network access to b.com");
    const payload = await ask(deps);
    // `packages/ui/test/components/hitl/StructuredPreview.test.tsx` builds its update fixture
    // from these keys: a change here means that fixture must change with it.
    expect(Object.keys(payload ?? {}).sort(codeUnitCompare)).toEqual(
      [
        "addedPermissions",
        "changelog",
        "channel",
        "displayName",
        "fileAccess",
        "fromVersion",
        "id",
        "manifestHash",
        "networkReach",
        "publisherBadge",
        "publisherStatus",
        "removedPermissions",
        "rootFingerprint",
        "signatureB64",
        "sourceRegistry",
        "toVersion",
        "verificationStatus",
        "verifiedPublisher",
      ].sort(codeUnitCompare),
    );
  });

  it("an update that adds packages hands their union to updateAccess", async () => {
    const deps = baseDeps();
    deps.planUpdate = async () =>
      fakePlan(
        [
          {
            id: "com.example.dep",
            version: "1.0.0",
            registry: "main",
            registryUrl: "u",
          } as AddedPackage,
        ],
        {
          "com.example.dep": {
            permissions: { network: ["dep.com"], filesystem: { read: [], write: [] } },
          },
        },
      );
    let added: unknown;
    deps.updateAccess = (_c, a) => {
      added = a;
      return evidence("x");
    };
    await ask(deps);
    expect(added).toEqual({ network: ["dep.com"], filesystem: { read: [], write: [] } });
  });

  it("downgrade carries it too", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.2.0";
    deps.hasPrevVersion = async () => true;
    let type: string | undefined;
    const gate = deps.gate;
    deps.gate = async (a) => {
      type = a.type;
      expect(a.payload["networkReach"]).toBe("network access to b.com");
      return gate(a);
    };
    deps.updateAccess = () => evidence("network access to b.com");
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    expect(type).toBe("extension.downgrade");
  });

  it("an unreadable installed manifest states so and never fails the approval", async () => {
    const deps = baseDeps();
    deps.updateAccess = () => undefined;
    const payload = await ask(deps);
    expect(payload?.["networkReach"]).toBe("not known here (the manifest could not be read)");
    expect(payload?.["fileAccess"]).toBe("not known here (the manifest could not be read)");
  });

  it("a throwing updateAccess is the same as an unreadable manifest", async () => {
    const deps = baseDeps();
    deps.updateAccess = () => {
      throw new Error("boom");
    };
    const payload = await ask(deps);
    expect(String(payload?.["networkReach"])).toContain("could not be read");
  });
});

describe("the update approval states how the score changes (quality layer PR 2)", () => {
  const change = (text: string): QualityChange => ({
    state: "compared",
    from: { score: 92, cases: 100, passed: 92 },
    to: { score: 90, cases: 100, passed: 90 },
    delta: -2,
    text,
  });

  async function ask(deps: Deps, toVersion = "1.1.0"): Promise<Record<string, unknown>[]> {
    const payloads: Record<string, unknown>[] = [];
    const gate = deps.gate;
    deps.gate = async (a) => {
      payloads.push(a.payload);
      return gate(a);
    };
    await dispatchAutoUpdateRpc("extension.update", { id: "com.example.a", toVersion }, deps);
    return payloads;
  }

  it("states the RE-READ comparison, not the cached one from detection", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, qualityChange: change("quality 92 → 71 (-21)") });
    deps.qualityChangeNow = async () => change("quality 92 → 90 (-2)");
    const payloads = await ask(deps);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.["qualityChange"]).toBe("quality 92 → 90 (-2)");
  });

  it("hands the dep the plan the approval is built from", async () => {
    const deps = baseDeps();
    const plan = fakePlan();
    deps.planUpdate = async () => plan;
    let seen: UpdatePlan | undefined;
    deps.qualityChangeNow = async (_c, p) => {
      seen = p;
      return change("quality unchanged at 92/100");
    };
    await ask(deps);
    expect(seen).toBe(plan);
  });

  it("a drop of any size is asked once and applied when approved: it never blocks", async () => {
    const deps = baseDeps();
    deps.qualityChangeNow = async () => ({
      ...change("quality 100 → 0 (-100)"),
      delta: -100,
    });
    const res = await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    expect(res).toMatchObject({ applied: true });
    expect(deps.performUpgrade).toHaveBeenCalledTimes(1);
  });

  it("a rejected re-read states the registry could not be read, and the approval still proceeds", async () => {
    const deps = baseDeps();
    deps.qualityChangeNow = () => Promise.reject(new Error("boom: secret detail"));
    const payloads = await ask(deps);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.["qualityChange"]).toBe(
      "quality not compared: the registry could not be read or verified just now",
    );
    expect(deps.performUpgrade).toHaveBeenCalledTimes(1);
  });

  it("an owner's refusal is honoured whatever the comparison says", async () => {
    const deps = baseDeps();
    deps.qualityChangeNow = async () => change("quality 92 → 90 (-2)");
    deps.gate = async () => ({ status: "rejected" as const });
    const res = await dispatchAutoUpdateRpc(
      "extension.update",
      { id: "com.example.a", toVersion: "1.1.0" },
      deps,
    );
    expect(res).toEqual({ applied: false, reason: "user_rejected" });
    expect(deps.performUpgrade).not.toHaveBeenCalled();
  });

  it("an undefined dep leaves the field out", async () => {
    const payloads = await ask(baseDeps());
    expect("qualityChange" in (payloads[0] ?? {})).toBe(false);
  });

  it("a downgrade carries no comparison and never asks for one", async () => {
    const deps = baseDeps();
    deps.getInstalledVersion = async () => "1.1.0";
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, toVersion: "1.0.0", fromVersion: "1.1.0" });
    deps.hasPrevVersion = async () => true;
    const asked = mock(async () => change("never"));
    deps.qualityChangeNow = asked;
    const payloads = await ask(deps, "1.0.0");
    expect(payloads).toHaveLength(1);
    expect("qualityChange" in (payloads[0] ?? {})).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });

  it("the field name survives the consent redaction (by value)", () => {
    const shown = consentDisplayPayload({
      type: "extension.autoUpdate",
      payload: { qualityChange: "quality 92 → 90 (-2)" },
    }) as Record<string, unknown>;
    expect(shown["qualityChange"]).toBe("quality 92 → 90 (-2)");
  });

  it("extension.checkForUpdates passes the structured comparison through", async () => {
    const deps = baseDeps();
    const cur = deps.cache.get("com.example.a")!;
    deps.cache.upsert({ ...cur, qualityChange: LIST_QUALITY_CHANGE });
    const res = (await dispatchAutoUpdateRpc("extension.checkForUpdates", {}, deps)) as Array<
      Record<string, unknown>
    >;
    // `packages/cli/src/commands/extension.test.ts` copies this literal for its list fixture:
    // a change here means that fixture must change with it.
    expect(res[0]?.["qualityChange"]).toEqual(LIST_QUALITY_CHANGE);
  });
});

const LIST_QUALITY_CHANGE: QualityChange = {
  state: "compared",
  from: { score: 92, cases: 100, passed: 92 },
  to: { score: 71, cases: 100, passed: 71 },
  delta: -21,
  text: "quality 92 → 71 (-21)",
};
