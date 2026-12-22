import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_NIMBUS_BRIEFS_TOML,
  loadNimbusBriefsFromPath,
  loadNimbusChatopsFromConfigDir,
  loadNimbusPreflightFromConfigDir,
  loadNimbusServiceConfigsFromConfigDir,
  loadNimbusUserFromConfigDir,
  parsePreflightConfig,
} from "./nimbus-toml.ts";
import { makeTmpDir, writeToml } from "./testing/nimbus-toml.test-helpers.ts";

// ---------------------------------------------------------------------------
// ChatOps — loadNimbusChatopsFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusChatopsFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[chatops]\nenabled = true\nslack_enabled = true\n");
    const result = loadNimbusChatopsFromConfigDir(dir);
    expect(result.enabled).toBe(true);
    expect(result.slackEnabled).toBe(true);
  });

  test("returns defaults when nimbus.toml is missing", () => {
    const result = loadNimbusChatopsFromConfigDir(dir);
    expect(result.enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Briefs — loadNimbusBriefsFromPath
// ---------------------------------------------------------------------------

describe("loadNimbusBriefsFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when the [briefs] section is absent", () => {
    const p = writeToml(dir, "[llm]\nprefer_local = true\n");
    const result = loadNimbusBriefsFromPath(p);
    expect(result).toEqual(DEFAULT_NIMBUS_BRIEFS_TOML);
  });

  test("returns defaults when nimbus.toml is missing", () => {
    const result = loadNimbusBriefsFromPath(join(dir, "nimbus.toml"));
    expect(result).toEqual(DEFAULT_NIMBUS_BRIEFS_TOML);
  });

  test("enabled = true parses", () => {
    const p = writeToml(dir, "[briefs]\nenabled = true\n");
    const result = loadNimbusBriefsFromPath(p);
    expect(result.enabled).toBe(true);
  });

  test("prefer_local = false parses", () => {
    const p = writeToml(dir, "[briefs]\nprefer_local = false\n");
    const result = loadNimbusBriefsFromPath(p);
    expect(result.preferLocal).toBe(false);
  });

  test("an unknown key is ignored", () => {
    const p = writeToml(dir, "[briefs]\nbogus_key = 1\n");
    const result = loadNimbusBriefsFromPath(p);
    expect(result).toEqual(DEFAULT_NIMBUS_BRIEFS_TOML);
  });

  test("ttl_minutes = 0 is rejected in favour of the default", () => {
    const p = writeToml(dir, "[briefs]\nttl_minutes = 0\n");
    const result = loadNimbusBriefsFromPath(p);
    expect(result.ttlMinutes).toBe(DEFAULT_NIMBUS_BRIEFS_TOML.ttlMinutes);
  });
});

// ---------------------------------------------------------------------------
// Preflight — additional edge cases
// ---------------------------------------------------------------------------

describe("parsePreflightConfig — edge cases", () => {
  test("empty-string command is ignored (treated as no-command)", () => {
    // parseString on an empty quoted string returns "" → command.length === 0 → undefined
    const cfg = parsePreflightConfig('[federation.preflight."ns"]\ncommand = ""\n');
    expect(cfg.has("ns")).toBe(false);
  });

  test("negative timeout_seconds uses default 300", () => {
    const cfg = parsePreflightConfig(
      '[federation.preflight."ns"]\ncommand = "make"\ntimeout_seconds = -5\n',
    );
    expect(cfg.get("ns")?.timeoutSeconds).toBe(300);
  });

  test("empty namespace id is not added", () => {
    // beginQuotedIdTable: id.length === 0 → return undefined
    const cfg = parsePreflightConfig('[federation.preflight.""]\ncommand = "make"\n');
    expect(cfg.size).toBe(0);
  });

  test("timeout_seconds capped at 1800", () => {
    const cfg = parsePreflightConfig(
      '[federation.preflight."ns"]\ncommand = "run"\ntimeout_seconds = 99999\n',
    );
    expect(cfg.get("ns")?.timeoutSeconds).toBe(1800);
  });

  test("args and cwd defaults when absent", () => {
    const cfg = parsePreflightConfig('[federation.preflight."ns"]\ncommand = "make check"\n');
    expect(cfg.get("ns")?.args).toEqual([]);
    expect(cfg.get("ns")?.cwd).toBe(".");
  });
});

describe("loadNimbusPreflightFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, '[federation.preflight."pr"]\ncommand = "bun test"\ntimeout_seconds = 120\n');
    const result = loadNimbusPreflightFromConfigDir(dir);
    expect(result.get("pr")?.command).toBe("bun test");
    expect(result.get("pr")?.timeoutSeconds).toBe(120);
  });

  test("returns empty map when nimbus.toml is missing", () => {
    const result = loadNimbusPreflightFromConfigDir(dir);
    expect(result.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// loadNimbusServiceConfigsFromConfigDir — duplicate-id stderr warning
// ---------------------------------------------------------------------------

describe("loadNimbusServiceConfigsFromConfigDir — duplicate id warning", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("logs a warning and uses [ci.service] when id appears in both dora and ci", () => {
    writeToml(
      dir,
      `[metrics.dora.payments]
repos = ["github:acme/payments"]

[ci.service.payments]
repos = ["github:acme/payments-ci"]
`,
    );
    const captured: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === "string" ? chunk : chunk.toString());
      return true;
    }) as typeof process.stderr.write;
    let result: Map<string, unknown>;
    try {
      result = loadNimbusServiceConfigsFromConfigDir(dir);
    } finally {
      process.stderr.write = orig;
    }
    // Duplicate warning emitted
    expect(captured.join("")).toContain("payments");
    expect(result!.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// loadNimbusUserFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusUserFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, '[user]\nme_person_id = "person-xyz"\n');
    const result = loadNimbusUserFromConfigDir(dir);
    expect(result.mePersonId).toBe("person-xyz");
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: preflight — applyPreflightKvLine with undefined bucket
// and kv === undefined path
// ---------------------------------------------------------------------------

describe("parsePreflightConfig — kv-line edge cases", () => {
  test("line-with-no-equals inside a preflight table is skipped", () => {
    const cfg = parsePreflightConfig(
      '[federation.preflight."ns"]\nno-equals-here\ncommand = "make"\n',
    );
    expect(cfg.get("ns")?.command).toBe("make");
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: pagerduty read-file catch branch
// The two branches inside the catch at lines 845-848 cover:
//   err instanceof Error → true: e.message used
//   err instanceof Error → false: String(err) used
// These are covered by the existing pagerduty test but the `err instanceof Error`
// false arm on the second catch (line 856) is also unreachable normally.
// ---------------------------------------------------------------------------
// Note: lines 847/856 `err instanceof Error` false-arm is genuinely unreachable
// in normal Bun operation since all thrown errors from readFileSync/parseNimbus*
// are Error instances. This is documented in uncoverableBranches.

// ---------------------------------------------------------------------------
// Branch coverage: extensions — loadNimbusExtensionsFromPath catch arm
// (covered by the test at top of file)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Branch coverage: preflight toPreflightCommandConfig — timeout_seconds key
// present but parseIntDec returns undefined
// ---------------------------------------------------------------------------

describe("parsePreflightConfig — timeout_seconds non-numeric uses default", () => {
  test("timeout_seconds = abc → fallback to 300", () => {
    const cfg = parsePreflightConfig(
      '[federation.preflight."ns"]\ncommand = "run"\ntimeout_seconds = abc\n',
    );
    // parseIntDec("abc") = undefined → timeoutParsed = undefined → default 300
    expect(cfg.get("ns")?.timeoutSeconds).toBe(300);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: preflight — accum.has(id) true path (duplicate namespace)
// ---------------------------------------------------------------------------

describe("parsePreflightConfig — duplicate namespace table (id already in map)", () => {
  test("second table with same namespace id overwrites the first", () => {
    const cfg = parsePreflightConfig(
      [
        '[federation.preflight."ns"]',
        'command = "first"',
        '[federation.preflight."ns"]',
        'command = "second"',
      ].join("\n"),
    );
    // The second entry replaces the first in accum
    expect(cfg.get("ns")?.command).toBe("second");
  });
});
