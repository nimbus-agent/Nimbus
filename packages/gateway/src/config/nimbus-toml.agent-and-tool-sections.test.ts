import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_NIMBUS_PREMORTEM_TOML,
  DEFAULT_NIMBUS_TOOL_GENERATION_TOML,
  loadNimbusCodeExecutionFromConfigDir,
  loadNimbusNegotiateFromConfigDir,
  loadNimbusPremortemFromConfigDir,
  loadNimbusShareHttpSink,
  parseNimbusCodeExecutionToml,
  parseNimbusComputerUseToml,
  parseNimbusNegotiateToml,
  parseNimbusPremortemToml,
  parseNimbusShareHttpSink,
  parseNimbusToolGenerationToml,
} from "./nimbus-toml.ts";
import { makeTmpDir, writeToml } from "./testing/nimbus-toml.test-helpers.ts";

describe("[share.http_sink] (Slice 8)", () => {
  test("parses url + auth_header_name + auth_vault_key (token is the Vault key NAME only)", () => {
    const r = parseNimbusShareHttpSink(
      '[share.http_sink]\nurl = "https://hooks.example.com/share"\nauth_header_name = "authorization"\nauth_vault_key = "share.sink.token"\n',
    );
    expect(r.url).toBe("https://hooks.example.com/share");
    expect(r.authHeaderName).toBe("authorization");
    expect(r.authVaultKey).toBe("share.sink.token");
  });

  test("empty/absent section yields url='' (http sink unconfigured → fail-closed)", () => {
    expect(parseNimbusShareHttpSink("").url).toBe("");
    expect(parseNimbusShareHttpSink("[other]\nx = 1\n").url).toBe("");
    const r = parseNimbusShareHttpSink('[share.http_sink]\nurl = ""\n');
    expect(r.url).toBe("");
    expect(r.authHeaderName).toBeUndefined();
    expect(r.authVaultKey).toBeUndefined();
  });

  test("unknown key is ignored; partial auth (header only) omits the vault key", () => {
    const r = parseNimbusShareHttpSink(
      '[share.http_sink]\nurl = "https://x"\nunknown = 1\nauth_header_name = "x-token"\n',
    );
    expect(r.url).toBe("https://x");
    expect(r.authHeaderName).toBe("x-token");
    expect(r.authVaultKey).toBeUndefined();
  });

  test("loadNimbusShareHttpSink reads <configDir>/nimbus.toml; missing file → default", () => {
    const dir = makeTmpDir();
    try {
      expect(loadNimbusShareHttpSink(dir).url).toBe("");
      writeToml(dir, '[share.http_sink]\nurl = "https://y/share"\n');
      expect(loadNimbusShareHttpSink(dir).url).toBe("https://y/share");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("[premortem] (Spine S1)", () => {
  test("[premortem] defaults are the documented ones", () => {
    expect(parseNimbusPremortemToml("")).toEqual({
      enabled: true,
      debounceMs: 60_000,
      useLlm: true,
      maxLlmCallsPerPass: 25,
      maxCohortSize: 10,
      maxCandidateScan: 200,
    });
  });

  test("[premortem] parses overrides and ignores unknown keys", () => {
    const parsed = parseNimbusPremortemToml(
      "[premortem]\nenabled = false\nmax_cohort_size = 4\nmax_candidate_scan = 50\nnonsense = 99\n",
    );
    expect(parsed.enabled).toBe(false);
    expect(parsed.maxCohortSize).toBe(4);
    expect(parsed.maxCandidateScan).toBe(50);
    // Untouched keys keep their defaults.
    expect(parsed.useLlm).toBe(true);
  });

  test("[premortem] rejects a non-positive bound rather than silently clamping", () => {
    // These bound real work: max_candidate_scan = 0 would silently produce an
    // empty cohort that reads as "no comparable epics" — a wrong answer, not an
    // empty one.
    expect(
      parseNimbusPremortemToml("[premortem]\nmax_candidate_scan = 0\nmax_cohort_size = -3\n")
        .maxCandidateScan,
    ).toBe(200);
    expect(
      parseNimbusPremortemToml("[premortem]\nmax_candidate_scan = 0\nmax_cohort_size = -3\n")
        .maxCohortSize,
    ).toBe(10);
  });

  test("[premortem] loads from configDir with overridden values", () => {
    const dir = makeTmpDir();
    try {
      // Missing file → all defaults
      expect(loadNimbusPremortemFromConfigDir(dir)).toEqual(DEFAULT_NIMBUS_PREMORTEM_TOML);

      // Write a real TOML section and reload
      writeToml(
        dir,
        "[premortem]\nenabled = false\nmax_cohort_size = 4\nmax_candidate_scan = 50\n",
      );
      const loaded = loadNimbusPremortemFromConfigDir(dir);
      expect(loaded.enabled).toBe(false);
      expect(loaded.maxCohortSize).toBe(4);
      expect(loaded.maxCandidateScan).toBe(50);
      // Untouched keys keep their defaults.
      expect(loaded.useLlm).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// [negotiate] — personal-docs opt-in (Task 6)
// ---------------------------------------------------------------------------

describe("parseNimbusNegotiateToml", () => {
  test("[negotiate] personal_sources parses a service list", () => {
    const parsed = parseNimbusNegotiateToml(
      '[negotiate]\npersonal_sources = ["obsidian", "notion"]\n',
    );
    expect(parsed.personalSources).toEqual(["obsidian", "notion"]);
  });

  test("[negotiate] absent yields an empty list, not undefined", () => {
    expect(parseNimbusNegotiateToml("").personalSources).toEqual([]);
  });

  test("blank and non-string entries are dropped at parse time", () => {
    const parsed = parseNimbusNegotiateToml(
      '[negotiate]\npersonal_sources = ["obsidian", "", 42]\n',
    );
    expect(parsed.personalSources).toEqual(["obsidian"]);
  });

  // `item.service` is always a lower-case connector id, and the consumer matches on it
  // exactly. `["Obsidian"]` is a natural thing to write in TOML and matched NOTHING before
  // this fold — an undercount that `nimbus negotiate` reported as configured coverage.
  test("entries are case-folded so a capitalised service name still matches", () => {
    const parsed = parseNimbusNegotiateToml(
      '[negotiate]\npersonal_sources = ["Obsidian", "NOTION"]\n',
    );
    expect(parsed.personalSources).toEqual(["obsidian", "notion"]);
  });

  test("whitespace-only entries are dropped, not folded into a blank service name", () => {
    expect(
      parseNimbusNegotiateToml('[negotiate]\npersonal_sources = ["  ", "obsidian"]\n')
        .personalSources,
    ).toEqual(["obsidian"]);
  });

  test("a malformed (non-array) value falls back to an empty list, never throws", () => {
    expect(() =>
      parseNimbusNegotiateToml("[negotiate]\npersonal_sources = not-an-array\n"),
    ).not.toThrow();
    expect(
      parseNimbusNegotiateToml("[negotiate]\npersonal_sources = not-an-array\n").personalSources,
    ).toEqual([]);
  });
});

describe("loadNimbusNegotiateFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, '[negotiate]\npersonal_sources = ["obsidian"]\n');
    expect(loadNimbusNegotiateFromConfigDir(dir).personalSources).toEqual(["obsidian"]);
  });

  test("a missing file yields the default (empty list)", () => {
    expect(loadNimbusNegotiateFromConfigDir(dir).personalSources).toEqual([]);
  });
});

describe("[code_execution] config", () => {
  test("defaults are off with the documented caps", () => {
    const c = parseNimbusCodeExecutionToml("");
    expect(c.enabled).toBe(false);
    expect(c.maxWallClockMs).toBe(30_000);
    expect(c.maxOutputBytes).toBe(1_048_576);
    expect(c.allowedRuntimes).toEqual(["bun"]);
  });

  test("parses an explicit block", () => {
    const c = parseNimbusCodeExecutionToml(
      '[code_execution]\nenabled = true\nmax_wall_clock_ms = 5000\nmax_output_bytes = 2048\nallowed_runtimes = ["bun"]\n',
    );
    expect(c.enabled).toBe(true);
    expect(c.maxWallClockMs).toBe(5000);
    expect(c.maxOutputBytes).toBe(2048);
  });

  test("rejects non-positive limits rather than accepting them", () => {
    const c = parseNimbusCodeExecutionToml(
      "[code_execution]\nmax_wall_clock_ms = 0\nmax_output_bytes = -1\n",
    );
    expect(c.maxWallClockMs).toBe(30_000);
    expect(c.maxOutputBytes).toBe(1_048_576);
  });

  test("an unknown runtime name in allowed_runtimes is dropped, not carried", () => {
    const c = parseNimbusCodeExecutionToml(
      '[code_execution]\nallowed_runtimes = ["bun", "cobol"]\n',
    );
    expect(c.allowedRuntimes).toEqual(["bun"]);
  });

  test("allowed_runtimes is normalised to lowercase", () => {
    // The gate compares this array against the registry's own lowercase id. If either side stopped
    // normalising, `allowed_runtimes = ["Bun"]` would silently refuse every execution.
    const c = parseNimbusCodeExecutionToml('[code_execution]\nallowed_runtimes = ["BUN"]\n');
    expect(c.allowedRuntimes).toEqual(["bun"]);
  });

  test("a missing file yields the defaults", () => {
    const d = mkdtempSync(join(tmpdir(), "nimbus-cfg-"));
    try {
      expect(loadNimbusCodeExecutionFromConfigDir(d).enabled).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("[computer_use] config", () => {
  test("defaults are off and grant no lane", () => {
    const c = parseNimbusComputerUseToml("");
    expect(c.enabled).toBe(false);
    expect(c.allowedLanes).toEqual([]);
    expect(c.maxActions).toBe(50);
    expect(c.snapshotRetentionDays).toBe(7);
  });

  test("enabling the capability alone still grants no lane", () => {
    // The second lock (spec § 9): `enabled = true` with no lane list actuates nothing.
    const c = parseNimbusComputerUseToml(`[computer_use]\nenabled = true\n`);
    expect(c.enabled).toBe(true);
    expect(c.allowedLanes).toEqual([]);
  });

  test("parses a lane list and drops unknown lanes", () => {
    const c = parseNimbusComputerUseToml(
      `[computer_use]\nenabled = true\nallowed_lanes = ["browser", "telepathy"]\n`,
    );
    expect(c.allowedLanes).toEqual(["browser"]);
  });

  test("normalises lane case", () => {
    // Load-bearing, not cosmetic: the gate compares this array against the lane literal
    // "browser", so without normalisation `["Browser"]` would silently refuse every session.
    const c = parseNimbusComputerUseToml(`[computer_use]\nallowed_lanes = ["Browser"]\n`);
    expect(c.allowedLanes).toEqual(["browser"]);
  });

  test("rejects a non-positive budget rather than accepting it", () => {
    const c = parseNimbusComputerUseToml(`[computer_use]\nmax_actions = 0\n`);
    expect(c.maxActions).toBe(50); // falls back to the default
  });
});

describe("[tool_generation]", () => {
  test("defaults are off and bounded", () => {
    expect(DEFAULT_NIMBUS_TOOL_GENERATION_TOML).toEqual({
      enabled: false,
      drafting: "local",
      maxToolsPerSession: 3,
      maxRequestsPerTool: 50,
      requestTimeoutMs: 10_000,
      modelTools: [],
    });
  });

  test("model_tools keeps exact ids in order, de-duplicated, and drops anything that is not an id", () => {
    const cfg = parseNimbusToolGenerationToml(
      ["[tool_generation]", 'model_tools = ["tg_a", "tg-b", "tg_a", "tg_*", "", "a b"]'].join("\n"),
    );
    expect(cfg.modelTools).toEqual(["tg_a", "tg-b"]);
  });

  test("a bare token in model_tools is never read as an id; a quoted numeric id is", () => {
    const cfg = parseNimbusToolGenerationToml(
      ["[tool_generation]", "model_tools = [123, true, weather, \"456\", 'tg_b']"].join("\n"),
    );
    expect(cfg.modelTools).toEqual(["456", "tg_b"]);
  });

  test("a model_tools value that does not parse offers nothing", () => {
    const cfg = parseNimbusToolGenerationToml(
      ["[tool_generation]", 'model_tools = "tg_a"'].join("\n"),
    );
    expect(cfg.modelTools).toEqual([]);
  });

  test("an absent section yields the defaults", () => {
    expect(parseNimbusToolGenerationToml("")).toEqual(DEFAULT_NIMBUS_TOOL_GENERATION_TOML);
  });

  test("parses enabled and the three bounds", () => {
    const cfg = parseNimbusToolGenerationToml(
      [
        "[tool_generation]",
        "enabled = true",
        "max_tools_per_session = 7",
        "max_requests_per_tool = 9",
        "request_timeout_ms = 250",
      ].join("\n"),
    );
    expect(cfg).toEqual({
      enabled: true,
      drafting: "local",
      maxToolsPerSession: 7,
      maxRequestsPerTool: 9,
      requestTimeoutMs: 250,
      modelTools: [],
    });
  });

  test("a non-positive bound is IGNORED, keeping the default — never zero", () => {
    const cfg = parseNimbusToolGenerationToml(
      ["[tool_generation]", "max_requests_per_tool = 0", "request_timeout_ms = -5"].join("\n"),
    );
    expect(cfg.maxRequestsPerTool).toBe(50);
    expect(cfg.requestTimeoutMs).toBe(10_000);
  });

  test("an unknown key is ignored, not carried", () => {
    const cfg = parseNimbusToolGenerationToml(
      ["[tool_generation]", "allow_agent_initiated = true"].join("\n"),
    );
    expect(Object.keys(cfg).sort()).toEqual([
      "drafting",
      "enabled",
      "maxRequestsPerTool",
      "maxToolsPerSession",
      "modelTools",
      "requestTimeoutMs",
    ]);
  });

  test("[tool_generation] drafting defaults to local and accepts the three modes", () => {
    expect(parseNimbusToolGenerationToml("").drafting).toBe("local");
    expect(parseNimbusToolGenerationToml('[tool_generation]\ndrafting = "off"\n').drafting).toBe(
      "off",
    );
    expect(
      parseNimbusToolGenerationToml('[tool_generation]\ndrafting = "allow-remote"\n').drafting,
    ).toBe("allow-remote");
  });

  test("[tool_generation] drafting keeps the default on an unrecognised value", () => {
    // Mirrors the positive-number keys: a bad value leaves the safer default rather than widening.
    expect(parseNimbusToolGenerationToml('[tool_generation]\ndrafting = "yolo"\n').drafting).toBe(
      "local",
    );
  });
});
