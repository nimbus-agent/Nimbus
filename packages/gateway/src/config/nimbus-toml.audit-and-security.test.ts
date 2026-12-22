import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_NIMBUS_AUTOMATION_TOML,
  loadNimbusAuditFromConfigDir,
  loadNimbusAuditFromPath,
  loadNimbusAutomationFromConfigDir,
  loadNimbusAutomationFromPath,
  loadNimbusSecurityFromConfigDir,
  loadNimbusSecurityFromPath,
  parseNimbusAutomationToml,
  parseNimbusSecurityToml,
} from "./nimbus-toml.ts";
import { makeTmpDir, writeToml } from "./testing/nimbus-toml.test-helpers.ts";

// ---------------------------------------------------------------------------
// loadNimbusAutomationFromPath / loadNimbusAutomationFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusAutomationFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when file does not exist", () => {
    const result = loadNimbusAutomationFromPath(join(dir, "nope.toml"));
    expect(result.graphConditions).toBe(true);
  });

  test("reads from disk", () => {
    const p = writeToml(dir, "[automation]\ngraph_conditions = false\n");
    const result = loadNimbusAutomationFromPath(p);
    expect(result.graphConditions).toBe(false);
  });
});

describe("loadNimbusAutomationFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[automation]\ngraph_conditions = false\n");
    const result = loadNimbusAutomationFromConfigDir(dir);
    expect(result.graphConditions).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadNimbusAuditFromPath / loadNimbusAuditFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusAuditFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when file does not exist", () => {
    const result = loadNimbusAuditFromPath(join(dir, "nope.toml"));
    expect(result.toolCallLogRetentionDays).toBe(90);
  });

  test("reads from disk", () => {
    const p = writeToml(dir, "[audit]\ntool_call_log_retention_days = 30\n");
    const result = loadNimbusAuditFromPath(p);
    expect(result.toolCallLogRetentionDays).toBe(30);
  });

  test("catch arm: returns defaults when parse throws (out-of-range value)", () => {
    const p = writeToml(dir, "[audit]\ntool_call_log_retention_days = -1\n");
    const result = loadNimbusAuditFromPath(p);
    expect(result.toolCallLogRetentionDays).toBe(90);
  });
});

describe("loadNimbusAuditFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[audit]\ntool_call_log_retention_days = 60\n");
    const result = loadNimbusAuditFromConfigDir(dir);
    expect(result.toolCallLogRetentionDays).toBe(60);
  });
});

// ---------------------------------------------------------------------------
// loadNimbusSecurityFromPath / loadNimbusSecurityFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusSecurityFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when file does not exist", () => {
    const result = loadNimbusSecurityFromPath(join(dir, "nope.toml"));
    expect(result.extendedPatterns).toBe(false);
    expect(result.allowlistFingerprints).toEqual([]);
  });

  test("reads from disk", () => {
    const p = writeToml(
      dir,
      '[security]\nextended_patterns = true\n\n[[security.allowlist]]\nfingerprint = "abc123"\n',
    );
    const result = loadNimbusSecurityFromPath(p);
    expect(result.extendedPatterns).toBe(true);
    expect(result.allowlistFingerprints).toEqual(["abc123"]);
  });
});

describe("loadNimbusSecurityFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[security]\nextended_patterns = true\n");
    const result = loadNimbusSecurityFromConfigDir(dir);
    expect(result.extendedPatterns).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// security allowlist — empty fingerprint skip
// ---------------------------------------------------------------------------

describe("parseNimbusSecurityToml — empty fingerprint skipped", () => {
  test("skips empty fingerprint strings", () => {
    const raw = [
      "[[security.allowlist]]",
      'fingerprint = ""',
      "[[security.allowlist]]",
      'fingerprint = "abc"',
    ].join("\n");
    const result = parseNimbusSecurityToml(raw);
    expect(result.allowlistFingerprints).toEqual(["abc"]);
  });
});

describe("parseBool undefined arm — automation section", () => {
  test("graph_conditions = invalid keeps default", () => {
    const result = parseNimbusAutomationToml("[automation]\ngraph_conditions = notabool\n");
    expect(result.graphConditions).toBe(DEFAULT_NIMBUS_AUTOMATION_TOML.graphConditions);
  });
});

describe("parseBool undefined arm — security section", () => {
  test("extended_patterns = invalid keeps default", () => {
    const result = parseNimbusSecurityToml("[security]\nextended_patterns = notabool\n");
    expect(result.extendedPatterns).toBe(false);
  });
});
