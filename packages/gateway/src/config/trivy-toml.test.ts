import { describe, expect, test } from "bun:test";
import { isAbsolute, join } from "node:path";
import { defaultTrivyConfig, parseNimbusTomlTrivy } from "./trivy-toml.ts";

function parse(src: string): { cfg: ReturnType<typeof parseNimbusTomlTrivy>; notes: string[] } {
  const notes: string[] = [];
  return { cfg: parseNimbusTomlTrivy(src, (m) => notes.push(m)), notes };
}

describe("[trivy] config (Phase 12 slice 3, T1)", () => {
  test("defaults: disabled, no binary, online, 600 s", () => {
    expect(defaultTrivyConfig()).toEqual({
      enabled: false,
      binary: undefined,
      offline: false,
      timeoutSeconds: 600,
    });
    const { cfg, notes } = parse("[other]\nenabled = true\n");
    expect(cfg).toEqual(defaultTrivyConfig());
    expect(notes).toEqual([]);
  });

  test("each key is read", () => {
    const bin = join(process.cwd(), "trivy-bin");
    expect(isAbsolute(bin)).toBe(true);
    const { cfg, notes } = parse(
      `[trivy]\nenabled = true\nbinary = "${bin.replaceAll("\\", "/")}"\noffline = true\ntimeout_seconds = 90 # c\n`,
    );
    expect(cfg.enabled).toBe(true);
    expect(cfg.binary).toBe(bin.replaceAll("\\", "/"));
    expect(cfg.offline).toBe(true);
    expect(cfg.timeoutSeconds).toBe(90);
    expect(notes).toEqual([]);
  });

  test("a bad enabled / offline value falls back with a reason", () => {
    const { cfg, notes } = parse("[trivy]\nenabled = yes\noffline = 1\n");
    expect(cfg.enabled).toBe(false);
    expect(cfg.offline).toBe(false);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("[trivy].enabled");
    expect(notes[1]).toContain("[trivy].offline");
  });

  test("a relative or empty binary falls back to PATH lookup with a reason", () => {
    const rel = parse('[trivy]\nbinary = "bin/trivy"\n');
    expect(rel.cfg.binary).toBeUndefined();
    expect(rel.notes[0]).toContain("[trivy].binary");
    const empty = parse('[trivy]\nbinary = ""\n');
    expect(empty.cfg.binary).toBeUndefined();
    expect(empty.notes).toHaveLength(1);
  });

  test("binary accepts a single-quoted literal string (no escapes) and a double-quoted one", () => {
    const bin = join(process.cwd(), "trivy-bin");
    const literal = parse(`[trivy]\nbinary = '${bin}' # literal\n`);
    expect(literal.cfg.binary).toBe(bin);
    expect(literal.notes).toEqual([]);
    const basic = parse(`[trivy]\nbinary = "${bin.replaceAll("\\", "/")}"\n`);
    expect(basic.cfg.binary).toBe(bin.replaceAll("\\", "/"));
    expect(basic.notes).toEqual([]);
  });

  test("a malformed or relative quoted binary falls back to PATH lookup with a reason", () => {
    const bin = join(process.cwd(), "trivy-bin");
    for (const bad of [`'${bin}`, `${bin}'`, `'${bin}"`, "''", "'bin/trivy'", `'a'b'`]) {
      const { cfg, notes } = parse(`[trivy]\nbinary = ${bad}\n`);
      expect(cfg.binary).toBeUndefined();
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("[trivy].binary");
    }
  });

  test("timeout_seconds is 30..3600; anything else falls back to 600", () => {
    expect(parse("[trivy]\ntimeout_seconds = 30\n").cfg.timeoutSeconds).toBe(30);
    expect(parse("[trivy]\ntimeout_seconds = 3600\n").cfg.timeoutSeconds).toBe(3600);
    for (const bad of ["29", "3601", "abc", "1.5", "10s"]) {
      const { cfg, notes } = parse(`[trivy]\ntimeout_seconds = ${bad}\n`);
      expect(cfg.timeoutSeconds).toBe(600);
      expect(notes[0]).toContain("[trivy].timeout_seconds");
    }
  });

  test("a sibling table does not open [trivy]; unknown keys and no sink are tolerated", () => {
    expect(parse("[trivy.extra]\nenabled = true\n").cfg.enabled).toBe(false);
    expect(parse("[trivy]\nfoo = 1\n").notes).toEqual([]);
    expect(parseNimbusTomlTrivy("[trivy]\nenabled = 3\n").enabled).toBe(false);
    expect(parse("[trivy]\nenabled = true\n[iac]\nenabled = false\n").cfg.enabled).toBe(true);
  });
});
