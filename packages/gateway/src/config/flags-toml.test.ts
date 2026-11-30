import { describe, expect, test } from "bun:test";

import { DEFAULT_NIMBUS_FLAGS_TOML, parseNimbusFlagsToml } from "./flags-toml.ts";

function parse(raw: string): { cfg: ReturnType<typeof parseNimbusFlagsToml>; reports: string[] } {
  const reports: string[] = [];
  const cfg = parseNimbusFlagsToml(raw, (m) => reports.push(m));
  return { cfg, reports };
}

describe("[flags]", () => {
  test("absent section is the default", () => {
    expect(parse("").cfg).toEqual({ staleAfterDays: 90 });
    expect(DEFAULT_NIMBUS_FLAGS_TOML.staleAfterDays).toBe(90);
  });

  test("a valid stale_after_days is used", () => {
    expect(parse("[flags]\nstale_after_days = 30\n").cfg.staleAfterDays).toBe(30);
  });

  test("an invalid value falls back to 90 and is reported once", () => {
    for (const v of ["0", "-5", "3651", '"x"']) {
      const { cfg, reports } = parse(`[flags]\nstale_after_days = ${v}\n`);
      expect(cfg.staleAfterDays).toBe(90);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain("stale_after_days");
    }
  });

  test("an unknown key is reported, not thrown", () => {
    const { cfg, reports } = parse("[flags]\nstale_days = 30\n");
    expect(cfg.staleAfterDays).toBe(90);
    expect(reports[0]).toContain("stale_days");
  });

  test("keys outside [flags] are ignored", () => {
    expect(
      parse("[index]\nstale_after_days = 5\n[flags.x]\nstale_after_days = 5\n").cfg.staleAfterDays,
    ).toBe(90);
  });
});
