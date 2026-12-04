import { describe, expect, test } from "bun:test";

import { buildFlagsReport, type FlagRow, judgeFlag } from "./stale-flags.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const OLD = NOW - 200 * DAY;

const split = (metadata: Record<string, unknown>): FlagRow => ({
  id: "split:ws:a",
  service: "split",
  externalId: "ws:a",
  title: "a",
  url: null,
  metadata,
});

const ON = { killed: false, single: "on" };
const both = (a: unknown, b: unknown) => ({ "Prod (e1)": a, "Stg (e2)": b });
const judge = (m: Record<string, unknown>) => judgeFlag(split(m), NOW, 90);

describe("Split in the stale check (Phase 8 S2d)", () => {
  test("one treatment to everyone in every environment, unchanged: split-single-treatment", () => {
    expect(
      judge({ env_rollout: both(ON, ON), env_rollout_complete: true, updated_at: OLD }),
    ).toEqual({ kind: "stale", rules: ["split-single-treatment"] });
  });

  test("killed in every environment, unchanged: split-killed-everywhere", () => {
    const k = { killed: true, single: null };
    expect(judge({ env_rollout: both(k, k), env_rollout_complete: true, updated_at: OLD })).toEqual(
      {
        kind: "stale",
        rules: ["split-killed-everywhere"],
      },
    );
  });

  test("changed recently, targeted somewhere, or different treatments per environment: fresh", () => {
    const targeted = { killed: false, single: null };
    for (const m of [
      { env_rollout: both(ON, ON), env_rollout_complete: true, updated_at: NOW - DAY },
      { env_rollout: both(ON, targeted), env_rollout_complete: true, updated_at: OLD },
      {
        env_rollout: both(ON, { killed: false, single: "off" }),
        env_rollout_complete: true,
        updated_at: OLD,
      },
      {
        env_rollout: both(ON, { killed: true, single: null }),
        env_rollout_complete: true,
        updated_at: OLD,
      },
    ]) {
      expect(judge(m)).toEqual({ kind: "fresh" });
    }
  });

  test("no change time is unverifiable, never fresh", () => {
    expect(
      judge({ env_rollout: both(ON, ON), env_rollout_complete: true, updated_at: null }),
    ).toEqual({
      kind: "unverifiable",
    });
  });

  test("incomplete, missing or malformed state cannot be judged, however old", () => {
    for (const m of [
      { updated_at: OLD },
      { env_rollout: both(ON, ON), env_rollout_complete: false, updated_at: OLD },
      { env_rollout: {}, env_rollout_complete: true, updated_at: OLD },
      { env_rollout: [ON], env_rollout_complete: true, updated_at: OLD },
      {
        env_rollout: both(ON, { killed: "no", single: "on" }),
        env_rollout_complete: true,
        updated_at: OLD,
      },
      {
        env_rollout: both(ON, { killed: false, single: "" }),
        env_rollout_complete: true,
        updated_at: OLD,
      },
      { env_rollout: both(ON, null), env_rollout_complete: true, updated_at: OLD },
    ]) {
      expect(judge(m)).toEqual({ kind: "cannot_judge", reason: "no_environment_state" });
    }
  });

  test("the report counts a Split stale flag with its rule", () => {
    const r = buildFlagsReport(
      [split({ env_rollout: both(ON, ON), env_rollout_complete: true, updated_at: OLD })],
      NOW,
      90,
    );
    expect(r.stale.map((s) => s.rules)).toEqual([["split-single-treatment"]]);
    expect(r.cannotJudge).toEqual({});
  });
});
