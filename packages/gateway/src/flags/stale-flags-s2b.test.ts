import { describe, expect, test } from "bun:test";

import { unjudgedNotes } from "../agents/_lib/briefing-flags-section.ts";
import { SECTION_SERVICES } from "../agents/_lib/briefing-sources.ts";
import { parseNimbusCiServiceToml } from "../config/service-config-toml.ts";
import { buildFlagsReport, type FlagRow, judgeFlag } from "./stale-flags.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

const row = (service: string, metadata: Record<string, unknown>, id = "x"): FlagRow => ({
  id: `${service}:${id}`,
  service,
  externalId: id,
  title: id,
  url: null,
  metadata,
});

describe("Statsig in the stale check (Phase 8 S2b)", () => {
  test("a gate Statsig marks STALE is stale under statsig-stale", () => {
    expect(judgeFlag(row("statsig", { kind: "gate", statsig_type: "STALE" }), NOW, 90)).toEqual({
      kind: "stale",
      rules: ["statsig-stale"],
    });
  });

  test("any other gate cannot be judged; a dynamic config is not applicable", () => {
    expect(
      judgeFlag(row("statsig", { kind: "gate", statsig_type: "PERMANENT" }), NOW, 90).kind,
    ).toBe("cannot_judge");
    expect(judgeFlag(row("statsig", { kind: "dynamic_config" }), NOW, 90).kind).toBe(
      "not_applicable",
    );
  });

  test("a dynamic config is in no count, but is reported as not applicable", () => {
    const r = buildFlagsReport([row("statsig", { kind: "dynamic_config" })], NOW, 90);
    expect(r).toMatchObject({
      stale: [],
      fresh: 0,
      unverifiable: 0,
      cannotJudge: {},
      archived: 0,
      notApplicable: 1,
    });
  });

  test("an archived Statsig gate is archived", () => {
    expect(
      judgeFlag(row("statsig", { kind: "gate", archived: true, statsig_type: "STALE" }), NOW, 90)
        .kind,
    ).toBe("archived");
  });
});

describe("Flagsmith with per-environment state (Phase 8 S2b)", () => {
  const old = NOW - 100 * DAY;
  test("on in every environment and unchanged past the threshold: stale", () => {
    expect(
      judgeFlag(
        row("flagsmith", { env_states: { Production: true, Staging: true }, updated_at: old }),
        NOW,
        90,
      ),
    ).toEqual({ kind: "stale", rules: ["on-everywhere-unchanged"] });
  });

  test("off somewhere, or changed recently: fresh; no change time: unverifiable", () => {
    expect(
      judgeFlag(row("flagsmith", { env_states: { P: true, S: false }, updated_at: old }), NOW, 90)
        .kind,
    ).toBe("fresh");
    expect(
      judgeFlag(row("flagsmith", { env_states: { P: true }, updated_at: NOW - DAY }), NOW, 90).kind,
    ).toBe("fresh");
    expect(judgeFlag(row("flagsmith", { env_states: { P: true } }), NOW, 90).kind).toBe(
      "unverifiable",
    );
  });

  test("without env_states a Flagsmith flag stays cannot_judge, never fresh", () => {
    expect(judgeFlag(row("flagsmith", { updated_at: old }), NOW, 90).kind).toBe("cannot_judge");
    expect(judgeFlag(row("flagsmith", { env_states: {}, updated_at: old }), NOW, 90).kind).toBe(
      "cannot_judge",
    );
  });
});

describe("briefing and config", () => {
  test("statsig is a flags source", () => {
    expect(SECTION_SERVICES.flags).toContain("statsig");
  });

  test("the cannot-judge note names the services it counts", () => {
    expect(unjudgedNotes({ split: 2, statsig: 1 }, 0)).toEqual([
      "3 flag(s) could not be judged (split 2, statsig 1): no per-environment state or vendor verdict is indexed for them.",
    ]);
  });

  test('feature_flags = ["statsig:gate:<id>"] parses', () => {
    const cfg = parseNimbusCiServiceToml(
      '[ci.service.pay]\nrepos = ["github:acme/pay"]\nfeature_flags = ["statsig:gate:new_checkout"]\n',
    ).get("pay");
    expect(cfg?.featureFlags.map((f) => f.service)).toEqual(["statsig"]);
  });
});
