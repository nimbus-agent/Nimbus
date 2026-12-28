import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AgentLatencyRecorder } from "./agent-latency.ts";
import { startTelemetryFlushScheduler } from "./flush-scheduler.ts";
import {
  type Harness,
  installFakeTimers,
  installFetchSpy,
  makeHarness,
  silentLogger,
  yieldMs,
} from "./testing/flush-scheduler.test-helpers.ts";

describe("startTelemetryFlushScheduler — initial tick on start", () => {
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

  it("calls fetch immediately on start (initial tick fires synchronously)", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);

    expect(fetchSpy.callCount()).toBeGreaterThan(0);
    handle.stop();
  });

  it("registers an interval with the configured flush interval ms", () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    const ms = fakeTimers.capturedIntervalMs();
    expect(ms).toBe(60_000);
    handle.stop();
  });
});

describe("startTelemetryFlushScheduler — agent-invocation latency in the POSTed payload", () => {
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

  it("posts the injected recorder's p50/p95", async () => {
    const recorder = new AgentLatencyRecorder();
    for (const ms of [100, 200, 300]) recorder.record(ms);
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
      agentLatencyRecorder: recorder,
    });
    await yieldMs(80);
    const body = fetchSpy.lastBody() as {
      agent_invocation_latency_p50_ms?: unknown;
      agent_invocation_latency_p95_ms?: unknown;
    };
    expect(body.agent_invocation_latency_p50_ms).toBe(200);
    expect(body.agent_invocation_latency_p95_ms).toBe(290);
    handle.stop();
  });
});

describe("startTelemetryFlushScheduler — timer-driven subsequent tick (re-arm)", () => {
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

  it("invokes fetch again when the captured interval callback fires", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);
    const callsAfterStart = fetchSpy.callCount();
    expect(callsAfterStart).toBeGreaterThan(0);

    const tick = fakeTimers.capturedTick();
    expect(tick).toBeDefined();
    tick?.();

    await yieldMs(80);

    expect(fetchSpy.callCount()).toBeGreaterThan(callsAfterStart);
    handle.stop();
  });
});

describe("startTelemetryFlushScheduler — disabled telemetry marker file", () => {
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

  it("skips fetch when .nimbus-telemetry-disabled marker file exists", async () => {
    writeFileSync(join(harness.dataDir, ".nimbus-telemetry-disabled"), "", "utf8");

    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);

    expect(fetchSpy.callCount()).toBe(0);
    handle.stop();
  });
});

describe("startTelemetryFlushScheduler — cfg.enabled = false", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;
  let harness: Harness;

  beforeEach(() => {
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: true });
    harness = makeHarness(
      `[telemetry]\nenabled = false\nflush_interval_seconds = 60\nendpoint = "https://example.com/ingest"\n`,
    );
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
    harness.cleanup();
  });

  it("skips fetch when telemetry enabled = false in TOML", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);

    expect(fetchSpy.callCount()).toBe(0);
    handle.stop();
  });
});

describe("startTelemetryFlushScheduler — stop / shutdown", () => {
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

  it("stop() calls clearInterval and subsequent tick() calls are no-ops", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);
    handle.stop();

    expect(fakeTimers.clearIntervalMock.mock.calls.length).toBeGreaterThan(0);

    const callsBefore = fetchSpy.callCount();
    const tick = fakeTimers.capturedTick();
    tick?.();
    await yieldMs(80);
    expect(fetchSpy.callCount()).toBe(callsBefore);
  });

  it("stop() is idempotent — calling twice does not throw", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });
    await yieldMs(30);
    expect(() => {
      handle.stop();
      handle.stop();
    }).not.toThrow();
  });
});

describe("startTelemetryFlushScheduler — disabled marker file unreadable (non-ENOENT)", () => {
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

  it("proceeds to fetch when the disabled marker check throws a non-ENOENT error", async () => {
    // Simulate by stubbing readFileSync to throw EACCES for the disabled-marker path
    // but still allow other files to be read normally.
    // We cannot use mock.module so we exercise via an OS-level trick:
    // On any platform, reading a directory as a file gives a different error than ENOENT.
    // Create a directory named ".nimbus-telemetry-disabled" instead of a file.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(harness.dataDir, ".nimbus-telemetry-disabled"), { recursive: true });

    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(80);
    handle.stop();

    // The "ignore unreadable marker" branch is hit; telemetry proceeds to fetch
    expect(fetchSpy.callCount()).toBeGreaterThan(0);
  });
});

describe("startTelemetryFlushScheduler — stop() with handle already null (second call)", () => {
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

  it("second stop() does not call clearInterval again (handle is null)", async () => {
    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: silentLogger,
    });

    await yieldMs(30);
    handle.stop(); // first: clearInterval called, handle set to null
    const callsAfterFirst = fakeTimers.clearIntervalMock.mock.calls.length;
    handle.stop(); // second: handle is null, clearInterval NOT called again
    const callsAfterSecond = fakeTimers.clearIntervalMock.mock.calls.length;

    expect(callsAfterSecond).toBe(callsAfterFirst); // no extra clearInterval call
  });
});
