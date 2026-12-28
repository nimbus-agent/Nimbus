import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dirname } from "node:path";
import pino from "pino";
import { startTelemetryFlushScheduler } from "./flush-scheduler.ts";
import {
  type Harness,
  installFakeTimers,
  installFetchSpy,
  makeHarness,
  yieldMs,
} from "./testing/flush-scheduler.test-helpers.ts";

describe("startTelemetryFlushScheduler — HTTP error response", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;
  let harness: Harness;
  const warnMessages: string[] = [];

  beforeEach(() => {
    warnMessages.length = 0;
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: false, status: 500 });
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
    harness.cleanup();
  });

  it("logs a warn when the telemetry endpoint returns a non-OK status", async () => {
    const warnLogger = pino(
      { level: "warn" },
      {
        write(chunk: string) {
          try {
            const j = JSON.parse(chunk) as { msg?: string };
            if (typeof j.msg === "string") {
              warnMessages.push(j.msg);
            }
          } catch {
            /* skip non-JSON */
          }
        },
      },
    );

    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: warnLogger,
    });

    await yieldMs(150);
    handle.stop();

    expect(warnMessages.some((m) => m.includes("telemetry POST failed"))).toBe(true);
  });
});

describe("startTelemetryFlushScheduler — fetch throws network error", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let fetchSpy: ReturnType<typeof installFetchSpy>;
  let harness: Harness;
  const warnMessages: string[] = [];

  beforeEach(() => {
    warnMessages.length = 0;
    fakeTimers = installFakeTimers();
    fetchSpy = installFetchSpy({ ok: true, throws: "network unreachable" });
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    fetchSpy.restore();
    harness.cleanup();
  });

  it("logs a warn when fetch throws a network error", async () => {
    const warnLogger = pino(
      { level: "warn" },
      {
        write(chunk: string) {
          try {
            const j = JSON.parse(chunk) as { msg?: string };
            if (typeof j.msg === "string") {
              warnMessages.push(j.msg);
            }
          } catch {
            /* skip non-JSON */
          }
        },
      },
    );

    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => harness.db,
      gatewayVersion: "0.1.0-test",
      logger: warnLogger,
    });

    await yieldMs(150);
    handle.stop();

    expect(warnMessages.some((m) => m.includes("telemetry POST threw"))).toBe(true);
  });
});

describe("startTelemetryFlushScheduler — tick error outer catch", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let harness: Harness;
  const warnMessages: string[] = [];

  beforeEach(() => {
    warnMessages.length = 0;
    fakeTimers = installFakeTimers();
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    harness.cleanup();
  });

  it("catches synchronous errors from getDatabase() and logs telemetry flush tick failed", async () => {
    const origFetch = globalThis.fetch;
    // biome-ignore lint/suspicious/noExplicitAny: stubbing a global for this test
    (globalThis as any).fetch = async () => ({ ok: true, status: 200 });

    const warnLogger = pino(
      { level: "warn" },
      {
        write(chunk: string) {
          try {
            const j = JSON.parse(chunk) as { msg?: string };
            if (typeof j.msg === "string") {
              warnMessages.push(j.msg);
            }
          } catch {
            /* skip non-JSON */
          }
        },
      },
    );

    const handle = startTelemetryFlushScheduler({
      dataDir: harness.dataDir,
      configDir: dirname(harness.tomlPath),
      getDatabase: () => {
        throw new Error("synthetic db error");
      },
      gatewayVersion: "0.1.0-test",
      logger: warnLogger,
    });

    await yieldMs(80);
    handle.stop();

    // biome-ignore lint/suspicious/noExplicitAny: restoring a global
    (globalThis as any).fetch = origFetch;

    expect(warnMessages.some((m) => m.includes("telemetry flush tick failed"))).toBe(true);
  });
});

describe("startTelemetryFlushScheduler — fetch throws a non-Error value", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let harness: Harness;
  const warnMessages: string[] = [];

  beforeEach(() => {
    warnMessages.length = 0;
    fakeTimers = installFakeTimers();
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    harness.cleanup();
  });

  it("logs warn via String(err) when fetch rejects with a non-Error value", async () => {
    const origFetch = globalThis.fetch;
    // Reject with a plain string — exercises the `String(err)` branch in the .catch handler
    (globalThis as unknown as Record<string, unknown>)["fetch"] = async () => {
      return Promise.reject("plain-string-rejection");
    };
    try {
      const warnLogger = pino(
        { level: "warn" },
        {
          write(chunk: string) {
            try {
              const j = JSON.parse(chunk) as { msg?: string };
              if (typeof j.msg === "string") {
                warnMessages.push(j.msg);
              }
            } catch {
              /* skip non-JSON */
            }
          },
        },
      );

      const handle = startTelemetryFlushScheduler({
        dataDir: harness.dataDir,
        configDir: dirname(harness.tomlPath),
        getDatabase: () => harness.db,
        gatewayVersion: "0.1.0-test",
        logger: warnLogger,
      });

      await yieldMs(150);
      handle.stop();

      expect(warnMessages.some((m) => m.includes("telemetry POST threw"))).toBe(true);
    } finally {
      (globalThis as unknown as Record<string, unknown>)["fetch"] = origFetch;
    }
  });
});

describe("startTelemetryFlushScheduler — outer tick catch with non-Error thrown", () => {
  let fakeTimers: ReturnType<typeof installFakeTimers>;
  let harness: Harness;
  const warnMessages: string[] = [];

  beforeEach(() => {
    warnMessages.length = 0;
    fakeTimers = installFakeTimers();
    harness = makeHarness();
  });

  afterEach(() => {
    fakeTimers.restore();
    harness.cleanup();
  });

  it("logs tick error via String(e) when getDatabase throws a non-Error value", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as unknown as Record<string, unknown>)["fetch"] = async () => ({
      ok: true,
      status: 200,
    });
    try {
      const warnLogger = pino(
        { level: "warn" },
        {
          write(chunk: string) {
            try {
              const j = JSON.parse(chunk) as { msg?: string };
              if (typeof j.msg === "string") {
                warnMessages.push(j.msg);
              }
            } catch {
              /* skip non-JSON */
            }
          },
        },
      );

      // Throw a non-Error value to exercise the `String(e)` branch in outer catch
      const handle = startTelemetryFlushScheduler({
        dataDir: harness.dataDir,
        configDir: dirname(harness.tomlPath),
        getDatabase: () => {
          throw "synthetic-string-error";
        },
        gatewayVersion: "0.1.0-test",
        logger: warnLogger,
      });

      await yieldMs(80);
      handle.stop();

      expect(warnMessages.some((m) => m.includes("telemetry flush tick failed"))).toBe(true);
    } finally {
      (globalThis as unknown as Record<string, unknown>)["fetch"] = origFetch;
    }
  });
});
