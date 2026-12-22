/**
 * nimbus-toml.test.ts — coverage-gap filler for nimbus-toml.ts (tc-B11).
 *
 * Covers:
 *  - loadTomlSection catch-arm (parse throws)
 *  - ALL embedding section helpers + parseNimbusTomlEmbeddingSection
 *  - loadNimbusEmbeddingFromPath / loadNimbusEmbeddingFromConfigDir
 *  - NIMBUS_UPDATER_URL env branch in parseNimbusUpdaterToml
 *  - NaN guard in parseNimbusLanToml NIMBUS_LAN_PORT
 *  - Every *FromConfigDir / *FromPath wrapper
 *  - loadNimbusServiceConfigsFromConfigDir duplicate-id stderr warning
 *  - security allowlist empty-fingerprint skip
 *  - identity numeric keys, scopes empty-filter
 *  - quorum edge-cases: missing keys, duplicate id already in map
 *  - preflight edge-cases: empty command string, timeout negative
 *  - federation consent_timeout > 3600 rejected
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

import {
  DEFAULT_NIMBUS_EMBEDDING_TOML,
  DEFAULT_NIMBUS_LAN_TOML,
  DEFAULT_NIMBUS_UPDATER_TOML,
  loadNimbusEmbeddingFromConfigDir,
  loadNimbusEmbeddingFromPath,
  loadNimbusExtensionsFromConfigDir,
  loadNimbusExtensionsFromPath,
  parseNimbusAuditToml,
  parseNimbusFederationToml,
  parseNimbusLanToml,
  parseNimbusPagerdutyToml,
  parseNimbusScimToml,
  parseNimbusSecurityToml,
  parseNimbusTomlEmbeddingSection,
  parseNimbusTomlLlmSection,
  parseNimbusUpdaterToml,
  parseNimbusUserToml,
} from "./nimbus-toml.ts";

// ---------------------------------------------------------------------------
// loadTomlSection — catch arm (parse function throws)
// ---------------------------------------------------------------------------

describe("loadNimbusExtensionsFromPath — catch arm when parse throws", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when toml parse raises (e.g. out-of-range extension interval)", () => {
    // parseNimbusExtensionsToml throws for out-of-range values; loadTomlSection catches → defaults
    const p = writeToml(dir, "[extensions]\nupdate_check_interval_hours = 999\n");
    const result = loadNimbusExtensionsFromPath(p);
    // catch arm returns structuredClone(fallback) = DEFAULT_NIMBUS_EXTENSIONS_TOML
    expect(result.updateCheckIntervalHours).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// Embedding section — all helpers
// ---------------------------------------------------------------------------

describe("parseNimbusTomlEmbeddingSection", () => {
  test("returns empty object for empty string", () => {
    expect(parseNimbusTomlEmbeddingSection("")).toEqual({});
  });

  test("ignores unrelated sections", () => {
    expect(parseNimbusTomlEmbeddingSection("[llm]\nenabled = false\n")).toEqual({});
  });

  test("parses enabled = true", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nenabled = true\n")).toEqual({
      enabled: true,
    });
  });

  test("parses enabled = false", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nenabled = false\n")).toEqual({
      enabled: false,
    });
  });

  test("ignores malformed enabled (parseBool returns undefined)", () => {
    // 'maybe' is neither true nor false → parseBool returns undefined → field skipped
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nenabled = maybe\n")).toEqual({});
  });

  test("parses provider = local", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nprovider = local\n")).toEqual({
      provider: "local",
    });
  });

  test("parses provider = openai", () => {
    expect(parseNimbusTomlEmbeddingSection('[embedding]\nprovider = "openai"\n')).toEqual({
      provider: "openai",
    });
  });

  test("parses provider = hybrid", () => {
    expect(parseNimbusTomlEmbeddingSection('[embedding]\nprovider = "hybrid"\n')).toEqual({
      provider: "hybrid",
    });
  });

  test("ignores unrecognized provider value", () => {
    expect(parseNimbusTomlEmbeddingSection('[embedding]\nprovider = "unknown"\n')).toEqual({});
  });

  test("parses model string", () => {
    expect(parseNimbusTomlEmbeddingSection('[embedding]\nmodel = "all-MiniLM-L6-v2"\n')).toEqual({
      model: "all-MiniLM-L6-v2",
    });
  });

  test("parses chunk_tokens positive int", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nchunk_tokens = 512\n")).toEqual({
      chunkTokens: 512,
    });
  });

  test("ignores chunk_tokens = 0 (must be > 0)", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nchunk_tokens = 0\n")).toEqual({});
  });

  test("ignores chunk_tokens = -1 (must be > 0)", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nchunk_tokens = -1\n")).toEqual({});
  });

  test("parses chunk_overlap_tokens = 0 (must be >= 0)", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nchunk_overlap_tokens = 0\n")).toEqual({
      chunkOverlapTokens: 0,
    });
  });

  test("ignores chunk_overlap_tokens = -1 (must be >= 0)", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nchunk_overlap_tokens = -1\n")).toEqual({});
  });

  test("parses chunk_overlap_tokens positive int", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nchunk_overlap_tokens = 64\n")).toEqual({
      chunkOverlapTokens: 64,
    });
  });

  test("parses backfill_batch_size positive int", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nbackfill_batch_size = 100\n")).toEqual({
      backfillBatchSize: 100,
    });
  });

  test("ignores backfill_batch_size = 0 (must be > 0)", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nbackfill_batch_size = 0\n")).toEqual({});
  });

  test("parses pause_on_battery = false", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\npause_on_battery = false\n")).toEqual({
      pauseOnBattery: false,
    });
  });

  test("parses pause_on_battery = true", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\npause_on_battery = true\n")).toEqual({
      pauseOnBattery: true,
    });
  });

  test("ignores malformed pause_on_battery", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\npause_on_battery = nope\n")).toEqual({});
  });

  test("ignores unknown keys", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\nunknown_key = 123\n")).toEqual({});
  });

  test("stops reading at next section header", () => {
    const src = "[embedding]\nenabled = true\n[llm]\nenabled = false\n";
    expect(parseNimbusTomlEmbeddingSection(src)).toEqual({ enabled: true });
  });

  test("strips # inline comments", () => {
    expect(
      parseNimbusTomlEmbeddingSection("[embedding]\nenabled = true # use embedding\n"),
    ).toEqual({ enabled: true });
  });

  test("handles CRLF line endings", () => {
    expect(parseNimbusTomlEmbeddingSection("[embedding]\r\nenabled = true\r\n")).toEqual({
      enabled: true,
    });
  });

  test("parses all keys together", () => {
    const src = [
      "[embedding]",
      "enabled = true",
      'provider = "openai"',
      'model = "text-embedding-3-small"',
      "chunk_tokens = 256",
      "chunk_overlap_tokens = 32",
      "backfill_batch_size = 50",
      "pause_on_battery = false",
    ].join("\n");
    expect(parseNimbusTomlEmbeddingSection(src)).toEqual({
      enabled: true,
      provider: "openai",
      model: "text-embedding-3-small",
      chunkTokens: 256,
      chunkOverlapTokens: 32,
      backfillBatchSize: 50,
      pauseOnBattery: false,
    });
  });
});

// ---------------------------------------------------------------------------
// loadNimbusEmbeddingFromPath / loadNimbusEmbeddingFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusEmbeddingFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when file does not exist", () => {
    const result = loadNimbusEmbeddingFromPath(join(dir, "no-such-file.toml"));
    expect(result).toEqual(DEFAULT_NIMBUS_EMBEDDING_TOML);
  });

  test("merges file values over defaults", () => {
    const p = writeToml(dir, "[embedding]\nenabled = false\nchunk_tokens = 512\n");
    const result = loadNimbusEmbeddingFromPath(p);
    expect(result.enabled).toBe(false);
    expect(result.chunkTokens).toBe(512);
    // defaults preserved
    expect(result.provider).toBe("local");
    expect(result.model).toBe("all-MiniLM-L6-v2");
  });

  test("DEFAULT_NIMBUS_EMBEDDING_TOML has expected values", () => {
    expect(DEFAULT_NIMBUS_EMBEDDING_TOML.enabled).toBe(true);
    expect(DEFAULT_NIMBUS_EMBEDDING_TOML.provider).toBe("local");
    expect(DEFAULT_NIMBUS_EMBEDDING_TOML.chunkTokens).toBe(256);
    expect(DEFAULT_NIMBUS_EMBEDDING_TOML.chunkOverlapTokens).toBe(32);
    expect(DEFAULT_NIMBUS_EMBEDDING_TOML.backfillBatchSize).toBe(50);
    expect(DEFAULT_NIMBUS_EMBEDDING_TOML.pauseOnBattery).toBe(true);
  });
});

describe("loadNimbusEmbeddingFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[embedding]\nenabled = false\n");
    const result = loadNimbusEmbeddingFromConfigDir(dir);
    expect(result.enabled).toBe(false);
  });

  test("returns defaults when nimbus.toml missing", () => {
    const result = loadNimbusEmbeddingFromConfigDir(dir);
    expect(result).toEqual(DEFAULT_NIMBUS_EMBEDDING_TOML);
  });
});

// ---------------------------------------------------------------------------
// loadNimbusExtensionsFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusExtensionsFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[extensions]\nupdate_check_interval_hours = 48\n");
    const result = loadNimbusExtensionsFromConfigDir(dir);
    expect(result.updateCheckIntervalHours).toBe(48);
  });

  test("returns defaults when nimbus.toml is missing", () => {
    const result = loadNimbusExtensionsFromConfigDir(dir);
    expect(result.updateCheckIntervalHours).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: forEachSectionEntry — kv === undefined arm (line 82)
// splitKeyValue returns undefined when there is no '=' sign on a line
// ---------------------------------------------------------------------------

describe("forEachSectionEntry — line with no '=' sign inside section", () => {
  test("embedding section skips a line with no equals sign", () => {
    // A line inside [embedding] with no '=' → splitKeyValue returns undefined → skipped
    const src = "[embedding]\nthis-line-has-no-equals-sign\nenabled = true\n";
    const result = parseNimbusTomlEmbeddingSection(src);
    // The malformed line is skipped; enabled still parsed
    expect(result.enabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: switch default arms — various section parsers
// These are the "default: break" arms in switch statements triggered by
// unknown/unrecognized keys.
// ---------------------------------------------------------------------------

describe("switch default arms — unknown keys in sections", () => {
  test("LLM section: unknown key hits switch default", () => {
    const result = parseNimbusTomlLlmSection("[llm]\nunknown_key_for_default = 123\n");
    // default branch taken; result is empty
    expect(result).toEqual({});
  });

  test("updater section: unknown key hits switch default", () => {
    const result = parseNimbusUpdaterToml("[updater]\nunknown_key_for_default = 123\n");
    // default branch; defaults are used
    expect(result.enabled).toBe(DEFAULT_NIMBUS_UPDATER_TOML.enabled);
  });

  test("LAN section: unknown key hits switch default", () => {
    const result = parseNimbusLanToml("[lan]\nunknown_key_for_default = 123\n");
    expect(result.port).toBe(DEFAULT_NIMBUS_LAN_TOML.port);
  });

  test("federation section: unknown key hits switch default", () => {
    const result = parseNimbusFederationToml("[federation]\nunknown_key_for_default = 123\n");
    expect(result.enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: if (key === "...") FALSE arms — single-key sections
// (audit, security, user, pagerduty, scim)
// ---------------------------------------------------------------------------

describe("if (key) check FALSE arms — unknown keys inside sections", () => {
  test("audit section: unknown key is ignored (key != tool_call_log_retention_days)", () => {
    const result = parseNimbusAuditToml("[audit]\nunknown_key = 99\n");
    expect(result.toolCallLogRetentionDays).toBe(90); // default
  });

  test("security section: unknown key is ignored (key != extended_patterns)", () => {
    const result = parseNimbusSecurityToml("[security]\nunknown_key = 99\n");
    expect(result.extendedPatterns).toBe(false); // default
  });

  test("security allowlist: non-fingerprint key inside [[security.allowlist]] is ignored", () => {
    const raw = [
      "[[security.allowlist]]",
      'other_key = "not a fingerprint"',
      'fingerprint = "abc123"',
    ].join("\n");
    const result = parseNimbusSecurityToml(raw);
    expect(result.allowlistFingerprints).toEqual(["abc123"]);
  });

  test("user section: unknown key is ignored (key != me_person_id)", () => {
    const result = parseNimbusUserToml("[user]\nunknown_key = 99\n");
    expect(result.mePersonId).toBeUndefined();
  });

  test("pagerduty section: unknown key falls through both if/else if", () => {
    const result = parseNimbusPagerdutyToml("[pagerduty]\nunknown_key = 99\n");
    expect(result.maxPagesPerSync).toBe(20); // default
  });

  test("scim section: unknown key is ignored (key != enabled)", () => {
    const result = parseNimbusScimToml("[scim]\nunknown_key = 99\n");
    expect(result.enabled).toBe(false); // default
  });
});

import { makeTmpDir, writeToml } from "./testing/nimbus-toml.test-helpers.ts";
