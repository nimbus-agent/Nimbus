import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_NIMBUS_LAN_TOML,
  DEFAULT_NIMBUS_UPDATER_TOML,
  loadNimbusLanFromConfigDir,
  loadNimbusLanFromPath,
  loadNimbusUpdaterFromConfigDir,
  loadNimbusUpdaterFromPath,
  parseNimbusLanToml,
  parseNimbusUpdaterToml,
} from "./nimbus-toml.ts";
import { makeTmpDir, writeToml } from "./testing/nimbus-toml.test-helpers.ts";

// ---------------------------------------------------------------------------
// parseNimbusUpdaterToml — NIMBUS_UPDATER_URL env branch
// ---------------------------------------------------------------------------

describe("parseNimbusUpdaterToml — NIMBUS_UPDATER_URL env override", () => {
  let savedUrl: string | undefined;

  beforeEach(() => {
    savedUrl = process.env["NIMBUS_UPDATER_URL"];
  });

  afterEach(() => {
    if (savedUrl === undefined) {
      delete process.env["NIMBUS_UPDATER_URL"];
    } else {
      process.env["NIMBUS_UPDATER_URL"] = savedUrl;
    }
  });

  test("NIMBUS_UPDATER_URL overrides the url field", () => {
    process.env["NIMBUS_UPDATER_URL"] = "https://example.com/latest.json";
    const out = parseNimbusUpdaterToml("");
    expect(out.url).toBe("https://example.com/latest.json");
  });

  test("NIMBUS_UPDATER_URL absent — url from defaults", () => {
    delete process.env["NIMBUS_UPDATER_URL"];
    delete process.env["NIMBUS_UPDATER_DISABLE"];
    const out = parseNimbusUpdaterToml("");
    expect(out.url).toBe(DEFAULT_NIMBUS_UPDATER_TOML.url);
  });

  test("NIMBUS_UPDATER_URL overrides even when toml also sets url", () => {
    process.env["NIMBUS_UPDATER_URL"] = "https://override.example/v.json";
    const out = parseNimbusUpdaterToml('[updater]\nurl = "https://toml.example/v.json"\n');
    expect(out.url).toBe("https://override.example/v.json");
  });
});

// ---------------------------------------------------------------------------
// loadNimbusUpdaterFromPath / loadNimbusUpdaterFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusUpdaterFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when file does not exist", () => {
    const result = loadNimbusUpdaterFromPath(join(dir, "nope.toml"));
    expect(result.enabled).toBe(DEFAULT_NIMBUS_UPDATER_TOML.enabled);
  });

  test("reads from disk", () => {
    const p = writeToml(dir, "[updater]\nenabled = false\ncheck_on_startup = false\n");
    const result = loadNimbusUpdaterFromPath(p);
    expect(result.enabled).toBe(false);
    expect(result.checkOnStartup).toBe(false);
  });
});

describe("loadNimbusUpdaterFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[updater]\nauto_apply = true\n");
    const result = loadNimbusUpdaterFromConfigDir(dir);
    expect(result.autoApply).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// parseNimbusLanToml — NaN guard for NIMBUS_LAN_PORT
// ---------------------------------------------------------------------------

describe("parseNimbusLanToml — NIMBUS_LAN_PORT NaN guard", () => {
  let savedPort: string | undefined;

  beforeEach(() => {
    savedPort = process.env["NIMBUS_LAN_PORT"];
  });

  afterEach(() => {
    if (savedPort === undefined) {
      delete process.env["NIMBUS_LAN_PORT"];
    } else {
      process.env["NIMBUS_LAN_PORT"] = savedPort;
    }
  });

  test("ignores NIMBUS_LAN_PORT when it is not a valid integer", () => {
    process.env["NIMBUS_LAN_PORT"] = "abc";
    const out = parseNimbusLanToml("");
    // NaN guard: port stays at default
    expect(out.port).toBe(DEFAULT_NIMBUS_LAN_TOML.port);
  });

  test("ignores NIMBUS_LAN_PORT = 'NaN'", () => {
    process.env["NIMBUS_LAN_PORT"] = "NaN";
    const out = parseNimbusLanToml("");
    expect(out.port).toBe(DEFAULT_NIMBUS_LAN_TOML.port);
  });
});

// ---------------------------------------------------------------------------
// LAN section — port = 0 rejected (must be > 0)
// ---------------------------------------------------------------------------

describe("parseNimbusLanToml — port <= 0 rejected", () => {
  test("ignores port = 0", () => {
    const out = parseNimbusLanToml("[lan]\nport = 0\n");
    expect(out.port).toBe(DEFAULT_NIMBUS_LAN_TOML.port);
  });

  test("ignores lockout_seconds = -1 (must be >= 0)", () => {
    const out = parseNimbusLanToml("[lan]\nlockout_seconds = -1\n");
    expect(out.lockoutSeconds).toBe(DEFAULT_NIMBUS_LAN_TOML.lockoutSeconds);
  });

  test("accepts lockout_seconds = 0", () => {
    const out = parseNimbusLanToml("[lan]\nlockout_seconds = 0\n");
    expect(out.lockoutSeconds).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// loadNimbusLanFromPath / loadNimbusLanFromConfigDir
// ---------------------------------------------------------------------------

describe("loadNimbusLanFromPath", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns defaults when file does not exist", () => {
    const result = loadNimbusLanFromPath(join(dir, "nope.toml"));
    expect(result).toEqual(DEFAULT_NIMBUS_LAN_TOML);
  });

  test("reads from disk", () => {
    const p = writeToml(dir, "[lan]\nenabled = true\nport = 9000\n");
    const result = loadNimbusLanFromPath(p);
    expect(result.enabled).toBe(true);
    expect(result.port).toBe(9000);
  });
});

describe("loadNimbusLanFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeTmpDir();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("resolves <configDir>/nimbus.toml", () => {
    writeToml(dir, "[lan]\nenabled = true\n");
    const result = loadNimbusLanFromConfigDir(dir);
    expect(result.enabled).toBe(true);
  });

  test("returns defaults when nimbus.toml is missing", () => {
    const result = loadNimbusLanFromConfigDir(dir);
    expect(result).toEqual(DEFAULT_NIMBUS_LAN_TOML);
  });
});

describe("parseBool undefined arm — updater section", () => {
  test("enabled = invalid keeps default", () => {
    const result = parseNimbusUpdaterToml("[updater]\nenabled = notabool\n");
    // parseBool("notabool") → undefined → field skipped; default used
    expect(result.enabled).toBe(true);
  });

  test("check_on_startup = invalid keeps default", () => {
    const result = parseNimbusUpdaterToml("[updater]\ncheck_on_startup = notabool\n");
    expect(result.checkOnStartup).toBe(true);
  });

  test("auto_apply = invalid keeps default", () => {
    const result = parseNimbusUpdaterToml("[updater]\nauto_apply = notabool\n");
    expect(result.autoApply).toBe(false);
  });
});

describe("parseBool undefined arm — LAN section", () => {
  test("enabled = invalid keeps default", () => {
    const result = parseNimbusLanToml("[lan]\nenabled = notabool\n");
    expect(result.enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: LAN section — pairing_window_seconds and max_failed_attempts
// (n <= 0 rejected arms)
// ---------------------------------------------------------------------------

describe("parseNimbusLanToml — invalid positive-int values rejected", () => {
  test("pairing_window_seconds = 0 is rejected", () => {
    const result = parseNimbusLanToml("[lan]\npairing_window_seconds = 0\n");
    expect(result.pairingWindowSeconds).toBe(300); // default
  });

  test("max_failed_attempts = 0 is rejected", () => {
    const result = parseNimbusLanToml("[lan]\nmax_failed_attempts = 0\n");
    expect(result.maxFailedAttempts).toBe(3); // default
  });

  test("pairing_window_seconds non-numeric is rejected", () => {
    const result = parseNimbusLanToml("[lan]\npairing_window_seconds = abc\n");
    expect(result.pairingWindowSeconds).toBe(300);
  });
});

// ---------------------------------------------------------------------------
// Branch coverage: LAN section — port non-numeric is ignored
// ---------------------------------------------------------------------------

describe("parseNimbusLanToml — port non-numeric is ignored", () => {
  test("port = abc is rejected (parseIntDec returns undefined)", () => {
    const result = parseNimbusLanToml("[lan]\nport = abc\n");
    expect(result.port).toBe(7475); // default
  });
});
