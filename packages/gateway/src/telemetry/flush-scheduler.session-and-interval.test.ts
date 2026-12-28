import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  parseStoredTelemetrySessionId,
  readErrorCode,
  startTelemetryFlushScheduler,
} from "./flush-scheduler.ts";
import {
  type Harness,
  installFakeTimers,
  installFetchSpy,
  makeHarness,
  silentLogger,
  yieldMs,
} from "./testing/flush-scheduler.test-helpers.ts";

describe("startTelemetryFlushScheduler — cold start attribution", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;
  let harness: Harness;

  beforeEach(() => {
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: true });
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
    harness.cleanup();
  });

  it("includes cold_start_ms in the POST payload when provided", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
      coldStartMs: 250,
    });

    await yieldMs(100);
    handle.stop();

    expect(fetchSpy.callCount()).toBeGreaterThan(0);
    const body = fetchSpy.lastBody() as Record<string, unknown>;
    expect(body["cold_start_ms"]).toBe(250);
  });
});

// ---------------------------------------------------------------------------
// Pure-helper unit tests (visibility-only exports added to cover branches)
// ---------------------------------------------------------------------------

describe("parseStoredTelemetrySessionId — pure helper", () => {
  it("returns undefined for an empty string (fails regex)", () => {
    expect(parseStoredTelemetrySessionId("")).toBeUndefined();
  });

  it("returns undefined for a clearly non-UUID string", () => {
    expect(parseStoredTelemetrySessionId("not-a-uuid")).toBeUndefined();
  });

  it("returns undefined for a UUID that is version 3, not 4", () => {
    // Version 3 UUID: 3rd group starts with '3', not '4'
    expect(parseStoredTelemetrySessionId("550e8400-e29b-31d4-a716-446655440000")).toBeUndefined();
  });

  it("returns lowercase for a valid v4 UUID (uppercase input)", () => {
    const upper = "550E8400-E29B-41D4-A716-446655440000";
    const result = parseStoredTelemetrySessionId(upper);
    expect(result).toBe(upper.toLowerCase());
  });

  it("returns the UUID with leading/trailing whitespace stripped", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(parseStoredTelemetrySessionId(`  ${uuid}  `)).toBe(uuid);
  });
});

describe("readErrorCode — pure helper", () => {
  it("returns the code string when present and is a string", () => {
    const err = { code: "ENOENT" };
    expect(readErrorCode(err)).toBe("ENOENT");
  });

  it("returns undefined when code property exists but is a number, not a string", () => {
    const err = { code: 42 };
    expect(readErrorCode(err)).toBeUndefined();
  });

  it("returns undefined for a plain Error without a code property", () => {
    expect(readErrorCode(new Error("oops"))).toBeUndefined();
  });

  it("returns undefined for null", () => {
    expect(readErrorCode(null)).toBeUndefined();
  });

  it("returns undefined for a primitive string", () => {
    expect(readErrorCode("ENOENT")).toBeUndefined();
  });

  it("returns undefined for a number", () => {
    expect(readErrorCode(404)).toBeUndefined();
  });

  it("returns undefined for undefined", () => {
    expect(readErrorCode(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Session-file state branches exercised through startTelemetryFlushScheduler
// ---------------------------------------------------------------------------

describe("startTelemetryFlushScheduler — corrupt session file", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;
  let harness: Harness;

  beforeEach(() => {
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: true });
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
    harness.cleanup();
  });

  it("proceeds to fetch even when .nimbus-telemetry-session contains garbage", async () => {
    // Write a corrupt (non-UUID) session file — exercises the 'corrupt' branch
    writeFileSync(join(harness.dataDir, ".nimbus-telemetry-session"), "not-a-uuid\n", "utf8");

    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);
    handle.stop();

    // persistCorruptSessionFile is called; a new session id is minted and fetch fires
    expect(fetchSpy.callCount()).toBeGreaterThan(0);
  });
});

describe("startTelemetryFlushScheduler — valid pre-existing session file", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;
  let harness: Harness;

  beforeEach(() => {
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: true });
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
    harness.cleanup();
  });

  it("reuses the session id from an existing valid .nimbus-telemetry-session file", async () => {
    // Pre-populate with a valid v4 UUID — exercises the 'valid' branch in readOrCreateSessionId
    const knownId = "550e8400-e29b-41d4-a716-446655440000";
    writeFileSync(join(harness.dataDir, ".nimbus-telemetry-session"), `${knownId}\n`, "utf8");

    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);
    handle.stop();

    expect(fetchSpy.callCount()).toBeGreaterThan(0);
    const body = fetchSpy.lastBody() as Record<string, unknown>;
    expect(body["session_id"]).toBe(knownId);
  });
});

describe("startTelemetryFlushScheduler — interval clamping", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;

  beforeEach(() => {
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: true });
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
  });

  it("clamps flush_interval_seconds below 60 to exactly 60 000 ms", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "nimbus-flush-clamp-lo-"));
    const tomlPath = join(dataDir, "nimbus.toml");
    writeFileSync(
      tomlPath,
      `[telemetry]\nenabled = true\nflush_interval_seconds = 1\nendpoint = "https://example.com/ingest"\n`,
      "utf8",
    );
    const db = new Database(":memory:");
    db.exec(
      "CREATE TABLE item (id TEXT PRIMARY KEY, service TEXT NOT NULL, body TEXT); CREATE TABLE embedding_chunk (id INTEGER PRIMARY KEY, item_id TEXT NOT NULL); CREATE TABLE sync_state (connector_id TEXT PRIMARY KEY, last_sync_at INTEGER);",
    );

    const handle = startTelemetryFlushScheduler({
      dataDir,
      configDir: dirname(tomlPath),
      getDatabase: () => db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    const ms = fakeTimers.capturedIntervalMs();
    handle.stop();
    db.close();
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }

    expect(ms).toBe(60_000);
  });

  it("clamps flush_interval_seconds above 86400 to exactly 86 400 000 ms", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "nimbus-flush-clamp-hi-"));
    const tomlPath = join(dataDir, "nimbus.toml");
    writeFileSync(
      tomlPath,
      `[telemetry]\nenabled = true\nflush_interval_seconds = 999999\nendpoint = "https://example.com/ingest"\n`,
      "utf8",
    );
    const db = new Database(":memory:");
    db.exec(
      "CREATE TABLE item (id TEXT PRIMARY KEY, service TEXT NOT NULL, body TEXT); CREATE TABLE embedding_chunk (id INTEGER PRIMARY KEY, item_id TEXT NOT NULL); CREATE TABLE sync_state (connector_id TEXT PRIMARY KEY, last_sync_at INTEGER);",
    );

    const handle = startTelemetryFlushScheduler({
      dataDir,
      configDir: dirname(tomlPath),
      getDatabase: () => db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    const ms = fakeTimers.capturedIntervalMs();
    handle.stop();
    db.close();
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }

    expect(ms).toBe(86_400_000);
  });
});

describe("startTelemetryFlushScheduler — no coldStartMs (undefined spread)", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;
  let harness: Harness;

  beforeEach(() => {
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: true });
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
    harness.cleanup();
  });

  it("cold_start_ms defaults to 0 when coldStartMs is not provided", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
      // no coldStartMs
    });

    await yieldMs(100);
    handle.stop();

    expect(fetchSpy.callCount()).toBeGreaterThan(0);
    const body = fetchSpy.lastBody() as Record<string, unknown>;
    expect(body["cold_start_ms"]).toBe(0);
  });
});
