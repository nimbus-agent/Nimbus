import { describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { buildFlagsReport, type FlagRow, judgeFlag, selectFlagRows } from "./stale-flags.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const N = 90;

function row(service: string, metadata: Record<string, unknown>, key = "p:f"): FlagRow {
  return { id: `${service}:${key}`, service, externalId: key, title: key, url: null, metadata };
}
const ld = (m: Record<string, unknown>) => row("launchdarkly", m);
const ago = (days: number) => NOW - days * DAY;

describe("judgeFlag", () => {
  test("LaunchDarkly on everywhere and unchanged past N days is stale", () => {
    expect(
      judgeFlag(ld({ env_states: { prod: true, dev: true }, updated_at: ago(91) }), NOW, N),
    ).toEqual({
      kind: "stale",
      rules: ["on-everywhere-unchanged"],
    });
  });

  test("changed within N days is fresh", () => {
    expect(judgeFlag(ld({ env_states: { prod: true }, updated_at: ago(89) }), NOW, N)).toEqual({
      kind: "fresh",
    });
  });

  test("on in some environments only is fresh", () => {
    expect(
      judgeFlag(ld({ env_states: { prod: true, staging: false }, updated_at: ago(200) }), NOW, N)
        .kind,
    ).toBe("fresh");
    expect(
      judgeFlag(
        ld({ env_states: { prod: true, staging: true, dev: false }, updated_at: ago(200) }),
        NOW,
        N,
      ).kind,
    ).toBe("fresh");
  });

  test("temporary and unchanged past N days is stale", () => {
    expect(
      judgeFlag(
        ld({ env_states: { prod: true, dev: false }, temporary: true, updated_at: ago(91) }),
        NOW,
        N,
      ),
    ).toEqual({ kind: "stale", rules: ["launchdarkly-temporary"] });
  });

  test("both LaunchDarkly rules can fire", () => {
    expect(
      judgeFlag(ld({ env_states: { prod: true }, temporary: true, updated_at: ago(120) }), NOW, N),
    ).toEqual({ kind: "stale", rules: ["on-everywhere-unchanged", "launchdarkly-temporary"] });
  });

  test("LaunchDarkly with no change time is unverifiable", () => {
    expect(judgeFlag(ld({ env_states: { prod: true }, temporary: true }), NOW, N)).toEqual({
      kind: "unverifiable",
    });
  });

  test("no environments is not on everywhere", () => {
    expect(judgeFlag(ld({ env_states: {}, updated_at: ago(500) }), NOW, N)).toEqual({
      kind: "fresh",
    });
  });

  test("Unleash stale marker", () => {
    expect(judgeFlag(row("unleash", { stale: true }), NOW, N)).toEqual({
      kind: "stale",
      rules: ["unleash-stale"],
    });
    expect(judgeFlag(row("unleash", { stale: false, updated_at: ago(500) }), NOW, N)).toEqual({
      kind: "fresh",
    });
  });

  test("Flagsmith and Split without per-environment state cannot be judged, however old", () => {
    for (const m of [
      row("flagsmith", { default_enabled: true, updated_at: ago(365) }),
      row("split", { updated_at: ago(365) }),
    ]) {
      expect(judgeFlag(m, NOW, N)).toEqual({
        kind: "cannot_judge",
        reason: "no_environment_state",
      });
    }
  });

  test("archived flags are excluded", () => {
    expect(
      judgeFlag(ld({ archived: true, env_states: { prod: true }, updated_at: ago(500) }), NOW, N),
    ).toEqual({
      kind: "archived",
    });
    expect(judgeFlag(row("flagsmith", { is_archived: true }), NOW, N)).toEqual({
      kind: "archived",
    });
  });
});

describe("buildFlagsReport", () => {
  test("counts every verdict", () => {
    const r = buildFlagsReport(
      [
        ld({ env_states: { prod: true }, updated_at: ago(100) }),
        ld({ env_states: { prod: true }, updated_at: ago(1) }),
        ld({ env_states: { prod: true } }),
        row("flagsmith", { default_enabled: true, updated_at: ago(365) }),
        row("split", { updated_at: ago(365) }),
        row("split", {}, "p:g"),
        row("unleash", { archived: true }),
      ],
      NOW,
      N,
    );
    expect(r.stale.map((s) => s.rules)).toEqual([["on-everywhere-unchanged"]]);
    expect(r.fresh).toBe(1);
    expect(r.unverifiable).toBe(1);
    expect(r.cannotJudge).toEqual({ flagsmith: 1, split: 2 });
    expect(r.archived).toBe(1);
  });
});

describe("selectFlagRows", () => {
  function seed() {
    const db = createMemoryIndexDb();
    const put = (service: string, externalId: string, environments: string[]) =>
      upsertIndexedItem(db, {
        service,
        type: "feature_flag",
        externalId,
        title: externalId,
        modifiedAt: NOW,
        syncedAt: NOW,
        metadata: { environments },
      });
    put("launchdarkly", "proj:checkout", ["prod"]);
    put("launchdarkly", "proj:search", ["prod", "staging"]);
    put("launchdarkly", "other:x", ["staging"]);
    put("unleash", "proj:checkout", ["prod"]);
    return db;
  }

  test("no filter returns every flag", () => {
    expect(selectFlagRows(seed(), {})).toHaveLength(4);
  });

  test("an empty binding list returns nothing", () => {
    expect(selectFlagRows(seed(), { bindings: [] })).toEqual([]);
  });

  test("exact and prefix bindings", () => {
    const db = seed();
    const exact = selectFlagRows(db, {
      bindings: [{ service: "launchdarkly", project: "proj", flag: "checkout" }],
    });
    expect(exact.map((r) => `${r.service}:${r.externalId}`)).toEqual([
      "launchdarkly:proj:checkout",
    ]);
    const prefix = selectFlagRows(db, {
      bindings: [{ service: "launchdarkly", project: "proj", flag: null }],
    });
    expect(prefix.map((r) => r.externalId).sort()).toEqual(["proj:checkout", "proj:search"]);
  });

  test("environment filter", () => {
    expect(
      selectFlagRows(seed(), { environment: "staging" })
        .map((r) => r.externalId)
        .sort(),
    ).toEqual(["other:x", "proj:search"]);
  });
});
