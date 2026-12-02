import { describe, expect, test } from "bun:test";
import { parseNimbusTomlIac } from "./iac-toml.ts";

function parse(src: string): { cfg: ReturnType<typeof parseNimbusTomlIac>; notes: string[] } {
  const notes: string[] = [];
  return { cfg: parseNimbusTomlIac(src, (m) => notes.push(m)), notes };
}

describe("[iac] cost_estimator (Phase 8 S5c)", () => {
  test("absent section: history, no notice", () => {
    const { cfg, notes } = parse('[other]\ncost_estimator = "infracost"\n');
    expect(cfg.costEstimator).toBe("history");
    expect(notes).toEqual([]);
  });

  test("history and infracost are read", () => {
    expect(parse('[iac]\ncost_estimator = "history"\n').cfg.costEstimator).toBe("history");
    expect(parse('[iac]\ncost_estimator = "infracost"\n').cfg.costEstimator).toBe("infracost");
  });

  test("another value falls back to history with a notice", () => {
    const { cfg, notes } = parse('[iac]\ncost_estimator = "magic"\n');
    expect(cfg.costEstimator).toBe("history");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("[iac].cost_estimator");
  });

  test("[iac.drift] is not [iac]", () => {
    const { cfg, notes } = parse('[iac.drift]\ncost_estimator = "infracost"\n');
    expect(cfg.costEstimator).toBe("history");
    expect(notes).toEqual([]);
  });

  test("a later table ends the section", () => {
    const { cfg } = parse('[iac]\n[iac.drift]\ncost_estimator = "infracost"\n');
    expect(cfg.costEstimator).toBe("history");
  });

  test("an unknown key is ignored; no sink does not throw", () => {
    expect(parse("[iac]\nfoo = 1\n").notes).toEqual([]);
    expect(parseNimbusTomlIac("[iac]\ncost_estimator = 3\n").costEstimator).toBe("history");
  });
});
