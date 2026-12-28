import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { profileFilePath } from "./active-profile.ts";
import { forgetLayeredConfigForTests, initLayeredConfig } from "./layered-config.ts";

import {
  DEFAULT_MCP_SINK_CONFIG,
  loadNimbusMcpSinkFromConfigDir,
  loadNimbusMcpSinkFromPath,
  McpSinkConfigError,
  parseNimbusTomlMcpSink,
} from "./mcp-sink-toml.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("parseNimbusTomlMcpSink", () => {
  test("defaults: off, all four kinds, 30/h, 100 pending; frozen", () => {
    const c = parseNimbusTomlMcpSink("");
    expect(c).toEqual(DEFAULT_MCP_SINK_CONFIG);
    expect(c).toEqual({
      enabled: false,
      kinds: ["note", "decision", "term", "link"],
      maxPerHour: 30,
      maxPending: 100,
      actionTtlHours: 24,
      actionMaxPending: 10,
      approveIn: "anywhere",
    });
    expect(Object.isFrozen(c)).toBe(true);
  });

  test("reads every key inside [mcp_sink] only", () => {
    const c = parseNimbusTomlMcpSink(
      [
        "[other]",
        "enabled = true",
        "[mcp_sink]",
        "enabled = true # on",
        'kinds = ["note"]',
        "max_per_hour = 5",
        "max_pending = 7",
        "unknown_key = 1",
      ].join("\n"),
    );
    expect(c).toEqual({
      enabled: true,
      kinds: ["note"],
      maxPerHour: 5,
      maxPending: 7,
      actionTtlHours: 24,
      actionMaxPending: 10,
      approveIn: "anywhere",
    });
  });

  test("a header that merely starts with [mcp_sink is not the section", () => {
    expect(parseNimbusTomlMcpSink("[mcp_sink.extra]\nenabled = true").enabled).toBe(false);
  });

  test.each([
    ["max_per_hour = 0", /max_per_hour must be an integer 1\.\.1000 \(got: 0\)/],
    ["max_per_hour = 1001", /max_per_hour/],
    ["max_per_hour = 2.5", /max_per_hour/],
    ["max_pending = 0", /max_pending must be an integer 1\.\.10000/],
    ["max_pending = 10001", /max_pending/],
    ['kinds = ["note", "bogus"]', /kinds: unknown kind "bogus"/],
    ["kinds = []", /kinds must not be empty/],
    ['kinds = "note"', /kinds must be an array/],
    ['enabled = "yes"', /enabled must be true or false/],
  ])("refuses loudly, never clamps: %s", (line, msg) => {
    expect(() => parseNimbusTomlMcpSink(`[mcp_sink]\n${line}`)).toThrow(McpSinkConfigError);
    expect(() => parseNimbusTomlMcpSink(`[mcp_sink]\n${line}`)).toThrow(msg);
  });
});

describe("loadNimbusMcpSinkFromPath", () => {
  test("missing file → defaults; bad file → ok:false with the message", () => {
    const d = mkdtempSync(join(tmpdir(), "mcp-sink-"));
    dirs.push(d);
    expect(loadNimbusMcpSinkFromPath(join(d, "absent.toml"))).toEqual({
      ok: true,
      config: DEFAULT_MCP_SINK_CONFIG,
    });
    const p = join(d, "nimbus.toml");
    writeFileSync(p, "[mcp_sink]\nmax_pending = 0\n");
    const r = loadNimbusMcpSinkFromPath(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("max_pending");
  });
});

describe("[mcp_sink] act door keys (PR 3)", () => {
  const nl = "\n";
  const toml = (...lines: string[]) => ["[mcp_sink]", ...lines].join(nl) + nl;
  test("default kinds do NOT include action; TTL 24, max pending 10", () => {
    const c = parseNimbusTomlMcpSink(toml("enabled = true"));
    expect(c.kinds).toEqual(["note", "decision", "term", "link"]);
    expect(c.actionTtlHours).toBe(24);
    expect(c.actionMaxPending).toBe(10);
  });
  test("action is accepted when listed explicitly", () => {
    const c = parseNimbusTomlMcpSink(toml('kinds = ["note", "action"]'));
    expect(c.kinds).toEqual(["note", "action"]);
  });
  test.each([
    ["action_ttl_hours", "0"],
    ["action_ttl_hours", "169"],
    ["action_ttl_hours", "x"],
    ["action_max_pending", "0"],
    ["action_max_pending", "101"],
  ])("%s = %s refuses loudly", (key, val) => {
    expect(() => parseNimbusTomlMcpSink(toml(`${key} = ${val}`))).toThrow(McpSinkConfigError);
  });
  test("in-range values are read", () => {
    const c = parseNimbusTomlMcpSink(toml("action_ttl_hours = 168", "action_max_pending = 1"));
    expect(c.actionTtlHours).toBe(168);
    expect(c.actionMaxPending).toBe(1);
  });
});

describe("[mcp_sink] approve_in", () => {
  const line = (v: string): string => `[mcp_sink]\napprove_in = ${v}\n`;

  /** A config dir whose active profile is `work`, with the given base and profile files. */
  function load(base: string | null, profile: string | null) {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-approve-in-"));
    dirs.push(dir);
    if (base !== null) writeFileSync(join(dir, "nimbus.toml"), base);
    const profilePath = profileFilePath(dir, "work");
    if (profilePath === null) throw new Error("the profile has no file path");
    mkdirSync(dirname(profilePath), { recursive: true });
    if (profile !== null) writeFileSync(profilePath, profile);
    initLayeredConfig(dir, { explicitProfile: "work" });
    const out = loadNimbusMcpSinkFromConfigDir(dir);
    forgetLayeredConfigForTests(dir);
    return out.ok ? out.config.approveIn : out.error;
  }

  test("a value other than the two refuses at load", () => {
    expect(parseNimbusTomlMcpSink(line('"desktop"')).approveIn).toBe("desktop");
    for (const v of ['"terminal"', '""', "true"]) {
      expect(() => parseNimbusTomlMcpSink(line(v))).toThrow(/approve_in must be/);
    }
  });

  test("a layer can tighten it and none can loosen it", () => {
    const [any, desk] = [line('"anywhere"'), line('"desktop"')];
    expect(load(null, null)).toBe("anywhere");
    expect(load(any, null)).toBe("anywhere");
    expect(load(any, desk)).toBe("desktop");
    expect(load(desk, any)).toBe("desktop");
    expect(load(desk, "[mcp_sink]\nenabled = true\n")).toBe("desktop");
  });

  test("a bad value under a good one is still an error", () => {
    expect(load(line('"dekstop"'), line('"anywhere"'))).toMatch(/approve_in must be/);
  });

  test("a layer that exists and cannot be read counts as desktop", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-approve-in-"));
    dirs.push(dir);
    mkdirSync(join(dir, "nimbus.toml")); // a folder in its place: a read error, not "absent"
    const out = loadNimbusMcpSinkFromConfigDir(dir);
    expect(out.ok && out.config.approveIn).toBe("desktop");
  });
});
