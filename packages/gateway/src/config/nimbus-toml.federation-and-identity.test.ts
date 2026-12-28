import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  loadNimbusFederationFromConfigDir,
  loadNimbusFederationFromPath,
  loadNimbusIdentityFromConfigDir,
  loadNimbusQuorumFromConfigDir,
  loadNimbusQuorumFromPath,
  loadNimbusScimFromConfigDir,
  parseNimbusFederationToml,
  parseNimbusIdentityToml,
  parseNimbusScimToml,
  parseQuorumConfig,
} from "./nimbus-toml.ts";
import { makeTmpDir, writeToml } from "./testing/nimbus-toml.test-helpers.ts";

// ---------------------------------------------------------------------------
// loadNimbusFederationFromPath / loadNimbusFederationFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusFederationFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when file does not exist", () => {
    const result = loadNimbusFederationFromPath(join(dir, "nope.toml"));
    expect(result.enabled).toBe(false);
  });

  test("reads from disk", () => {
    const p = writeToml(dir, "[federation]\nenabled = true\nconsent_timeout_seconds = 60\n");
    const result = loadNimbusFederationFromPath(p);
    expect(result.enabled).toBe(true);
    expect(result.consentTimeoutSeconds).toBe(60);
  });
});

describe("loadNimbusFederationFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[federation]\nenabled = true\n");
    const result = loadNimbusFederationFromConfigDir(dir);
    expect(result.enabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// federation consent_timeout_seconds > 3600 rejected
// ---------------------------------------------------------------------------

describe("parseNimbusFederationToml — consent_timeout > 3600 rejected", () => {
  test("ignores consent_timeout_seconds > 3600 (keeps default)", () => {
    const result = parseNimbusFederationToml("[federation]\nconsent_timeout_seconds = 9999\n");
    expect(result.consentTimeoutSeconds).toBe(30);
  });
});

// ---------------------------------------------------------------------------
// identity — numeric keys, scopes empty filter
// ---------------------------------------------------------------------------

describe("parseNimbusIdentityToml — extended coverage", () => {
  test("parses revalidate_interval_seconds (min=1)", () => {
    const out = parseNimbusIdentityToml("[identity]\nrevalidate_interval_seconds = 7200\n");
    expect(out.revalidateIntervalSeconds).toBe(7200);
  });

  test("ignores revalidate_interval_seconds = 0 (min=1)", () => {
    const out = parseNimbusIdentityToml("[identity]\nrevalidate_interval_seconds = 0\n");
    expect(out.revalidateIntervalSeconds).toBe(3600); // default
  });

  test("parses token_refresh_skew_seconds (min=0)", () => {
    const out = parseNimbusIdentityToml("[identity]\ntoken_refresh_skew_seconds = 0\n");
    expect(out.tokenRefreshSkewSeconds).toBe(0);
  });

  test("parses session_grace_seconds = 0 (min=0)", () => {
    const out = parseNimbusIdentityToml("[identity]\nsession_grace_seconds = 0\n");
    expect(out.sessionGraceSeconds).toBe(0);
  });

  test("parses jwks_max_age_seconds (min=1)", () => {
    const out = parseNimbusIdentityToml("[identity]\njwks_max_age_seconds = 1\n");
    expect(out.jwksMaxAgeSeconds).toBe(1);
  });

  test("ignores jwks_max_age_seconds = 0 (min=1)", () => {
    const out = parseNimbusIdentityToml("[identity]\njwks_max_age_seconds = 0\n");
    expect(out.jwksMaxAgeSeconds).toBe(86400); // default
  });

  test("scopes with empty entries filtered out", () => {
    // parseStringArray filters empty from array; then arr.filter(s => s.length > 0)
    const out = parseNimbusIdentityToml('[identity]\nscopes = ["openid", "", "email"]\n');
    expect(out.scopes).toEqual(["openid", "email"]);
  });

  test("scopes empty array (all filtered) → default scopes kept", () => {
    // If arr.length === 0 after filtering, out.scopes is not set; defaults prevail
    const out = parseNimbusIdentityToml('[identity]\nscopes = ["", ""]\n');
    expect(out.scopes).toEqual(["openid", "email", "profile"]); // default
  });

  test("ignores unknown keys in [identity]", () => {
    const out = parseNimbusIdentityToml("[identity]\nunknown_key = 123\n");
    // applyNimbusIdentityNumericKey returns false → no effect
    expect(out).toMatchObject({ enabled: false });
  });
});

describe("loadNimbusIdentityFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[identity]\nenabled = true\n");
    const result = loadNimbusIdentityFromConfigDir(dir);
    expect(result.enabled).toBe(true);
  });

  test("returns defaults when nimbus.toml is missing", () => {
    const result = loadNimbusIdentityFromConfigDir(dir);
    expect(result.enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// quorum — missing window_seconds, already-in-map id
// ---------------------------------------------------------------------------

describe("parseQuorumConfig — additional edge cases", () => {
  test("ignores sub-table with missing window_seconds", () => {
    const raw = ['[hitl.quorum."x.y"]', "approvers = 2"].join("\n");
    expect(parseQuorumConfig(raw).has("x.y")).toBe(false);
  });

  test("ignores sub-table with missing approvers", () => {
    const raw = ['[hitl.quorum."x.y"]', "window_seconds = 300"].join("\n");
    expect(parseQuorumConfig(raw).has("x.y")).toBe(false);
  });

  test("second sub-table with same id overwrites first (map semantics)", () => {
    const raw = [
      '[hitl.quorum."x.y"]',
      "approvers = 1",
      "window_seconds = 100",
      '[hitl.quorum."x.y"]',
      "approvers = 3",
      "window_seconds = 200",
    ].join("\n");
    const cfg = parseQuorumConfig(raw);
    // Map is built by iterating accum; second entry for same id overwrites it in accum
    const rule = cfg.get("x.y");
    expect(rule).toBeDefined();
  });

  test("empty table id is not added to map", () => {
    // beginQuotedIdTable: id.length === 0 → return undefined
    const raw = ['[hitl.quorum.""]', "approvers = 2", "window_seconds = 300"].join("\n");
    expect(parseQuorumConfig(raw).size).toBe(0);
  });

  test("non-numeric window_seconds is ignored", () => {
    const raw = ['[hitl.quorum."x.y"]', "approvers = 2", "window_seconds = bad"].join("\n");
    expect(parseQuorumConfig(raw).has("x.y")).toBe(false);
  });
});

describe("loadNimbusQuorumFromPath / loadNimbusQuorumFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("loadNimbusQuorumFromPath returns empty map when file does not exist", () => {
    const result = loadNimbusQuorumFromPath(join(dir, "nope.toml"));
    expect(result.size).toBe(0);
  });

  test("loadNimbusQuorumFromPath reads from disk", () => {
    const p = writeToml(dir, '[hitl.quorum."iac.destroy"]\napprovers = 2\nwindow_seconds = 300\n');
    const result = loadNimbusQuorumFromPath(p);
    expect(result.get("iac.destroy")).toEqual({ approvers: 2, windowSeconds: 300 });
  });

  test("loadNimbusQuorumFromConfigDir resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, '[hitl.quorum."db.drop"]\napprovers = 1\nwindow_seconds = 60\n');
    const result = loadNimbusQuorumFromConfigDir(dir);
    expect(result.get("db.drop")).toEqual({ approvers: 1, windowSeconds: 60 });
  });
});

// ---------------------------------------------------------------------------
// SCIM — loadNimbusScimFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusScimFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[scim]\nenabled = true\n");
    const result = loadNimbusScimFromConfigDir(dir);
    expect(result.enabled).toBe(true);
  });

  test("returns defaults when nimbus.toml is missing", () => {
    const result = loadNimbusScimFromConfigDir(dir);
    expect(result.enabled).toBe(false);
  });
});

describe("parseBool undefined arm — federation section", () => {
  test("enabled = invalid keeps default", () => {
    const result = parseNimbusFederationToml("[federation]\nenabled = notabool\n");
    expect(result.enabled).toBe(false);
  });

  test("mdns_enabled = invalid keeps default", () => {
    const result = parseNimbusFederationToml("[federation]\nmdns_enabled = notabool\n");
    expect(result.mdnsEnabled).toBe(true);
  });
});

describe("parseBool undefined arm — SCIM section", () => {
  test("enabled = invalid keeps default", () => {
    const result = parseNimbusScimToml("[scim]\nenabled = notabool\n");
    expect(result.enabled).toBe(false);
  });
});

describe("parseBool undefined arm — identity section", () => {
  test("enabled = invalid keeps default", () => {
    const result = parseNimbusIdentityToml("[identity]\nenabled = notabool\n");
    expect(result.enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: quorum — applyQuorumKvLine with undefined bucket
// and kv === undefined path
// ---------------------------------------------------------------------------

describe("parseQuorumConfig — kv-line edge cases", () => {
  test("line-with-no-equals inside a quorum table is skipped", () => {
    const raw = [
      '[hitl.quorum."x.y"]',
      "no-equals-here",
      "approvers = 2",
      "window_seconds = 100",
    ].join("\n");
    const cfg = parseQuorumConfig(raw);
    expect(cfg.get("x.y")).toEqual({ approvers: 2, windowSeconds: 100 });
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: quorum — accum.has(id) true path (duplicate quorum id)
// ---------------------------------------------------------------------------

describe("parseQuorumConfig — duplicate quorum id table (id already in map)", () => {
  test("second table with same action-type id overwrites the first", () => {
    const raw = [
      '[hitl.quorum."a.b"]',
      "approvers = 1",
      "window_seconds = 60",
      '[hitl.quorum."a.b"]',
      "approvers = 2",
      "window_seconds = 120",
    ].join("\n");
    const cfg = parseQuorumConfig(raw);
    const rule = cfg.get("a.b");
    expect(rule).toBeDefined();
    // Second entry values
    expect(rule?.approvers).toBe(2);
    expect(rule?.windowSeconds).toBe(120);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: federation — consent_timeout_seconds n <= 0 rejected
// ---------------------------------------------------------------------------

describe("parseNimbusFederationToml — consent_timeout non-numeric is rejected", () => {
  test("consent_timeout_seconds = abc is rejected", () => {
    const result = parseNimbusFederationToml("[federation]\nconsent_timeout_seconds = abc\n");
    expect(result.consentTimeoutSeconds).toBe(30); // default
  });
});
