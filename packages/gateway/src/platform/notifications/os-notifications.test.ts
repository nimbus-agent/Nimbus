import { describe, expect, test } from "bun:test";
import pino from "pino";
import {
  createOsNotifications,
  createPlatformNotificationBackend,
  type NotificationLogger,
  NotificationUnavailableError,
  PROBE_RETRY_MS,
  TITLE_ONLY_BODY,
} from "./os-notifications.ts";
import {
  BODY_SENTINEL,
  fakeBackend,
  fakeClock,
  ON,
  recordingLogger,
} from "./testing/os-notifications.test-helpers.ts";
import {
  type NotificationBackend,
  type NotificationProbeResult,
  NotificationSendError,
} from "./types.ts";

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("delivers getter across probe states", () => {
  test("disabled by config: false, nothing probed or sent, show() resolves", async () => {
    const { backend, sent, probeCount } = fakeBackend();
    const svc = createOsNotifications({
      backend,
      config: { enabled: false, content: "full" },
      logger: recordingLogger().logger,
    });
    expect(svc.delivers).toBe(false);
    await expect(svc.show("t", "b")).resolves.toBeUndefined();
    expect(await svc.ready()).toEqual({
      backend: "windows-toast",
      enabled: false,
      content: "full",
      available: null,
      reason: "disabled by [notifications] enabled = false",
      rateLimitedTotal: 0,
    });
    expect(probeCount()).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("before and during the probe: true; then follows the probe result", async () => {
    const d = deferred<NotificationProbeResult>();
    const { backend, sent } = fakeBackend({ probe: () => d.promise });
    const svc = createOsNotifications({ backend, config: ON, logger: recordingLogger().logger });
    expect(svc.delivers).toBe(true); // idle
    expect(svc.status().available).toBeNull();
    const shown = svc.show("t", "b");
    expect(svc.delivers).toBe(true); // pending
    expect(svc.status()).toMatchObject({ available: null, reason: "probe pending" });
    d.resolve({ available: true });
    await shown;
    expect(svc.delivers).toBe(true);
    expect(svc.status()).toMatchObject({ available: true });
    expect(sent).toEqual([{ title: "t", body: "b" }]);
  });

  test("unavailable: false, show() rejects, status carries the reason", async () => {
    const { backend, sent } = fakeBackend({
      probe: () => Promise.resolve({ available: false, reason: "DisabledForUser" }),
    });
    const { logger, lines } = recordingLogger();
    const svc = createOsNotifications({ backend, config: ON, logger });
    const err = await svc.show("t", BODY_SENTINEL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationUnavailableError);
    expect((err as Error).message).toBe("DisabledForUser");
    expect(svc.delivers).toBe(false);
    expect(svc.status()).toMatchObject({ available: false, reason: "DisabledForUser" });
    expect(sent).toHaveLength(0);
    expect(lines.map((l) => l.obj["event"])).toEqual(["notification.unavailable"]);
    expect(JSON.stringify(lines)).not.toContain(BODY_SENTINEL);
  });

  test("a rejecting probe counts as unavailable", async () => {
    const { backend } = fakeBackend({ probe: () => Promise.reject(new Error("x")) });
    const svc = createOsNotifications({ backend, config: ON, logger: recordingLogger().logger });
    const st = await svc.ready();
    expect(st.available).toBe(false);
    expect(svc.delivers).toBe(false);
  });

  test("an unavailable probe is retried after PROBE_RETRY_MS, not before", async () => {
    let available = false;
    const clock = fakeClock();
    const { backend, probeCount } = fakeBackend({
      probe: () => Promise.resolve(available ? { available: true } : { available: false }),
    });
    const svc = createOsNotifications({
      backend,
      config: ON,
      logger: recordingLogger().logger,
      now: clock.now,
      setTimer: clock.setTimer,
    });
    await svc.ready();
    expect(probeCount()).toBe(1);
    available = true;
    clock.advance(PROBE_RETRY_MS - 1);
    await svc.ready();
    expect(probeCount()).toBe(1);
    expect(svc.delivers).toBe(false);
    clock.advance(1);
    expect((await svc.ready()).available).toBe(true);
    expect(probeCount()).toBe(2);
    expect(svc.delivers).toBe(true);
  });

  test("delivers turns true once the retry interval passes, so a delivers-gated consumer retries", async () => {
    // The on-call push records `skipped` while delivers is false and never calls show() itself, so
    // without this a gateway autostarted before the desktop session would skip every pushed toast.
    let available = false;
    const clock = fakeClock();
    const { backend, probeCount, sent } = fakeBackend({
      probe: () => Promise.resolve(available ? { available: true } : { available: false }),
    });
    const svc = createOsNotifications({
      backend,
      config: ON,
      logger: recordingLogger().logger,
      now: clock.now,
      setTimer: clock.setTimer,
    });
    await svc.ready();
    expect(svc.delivers).toBe(false);
    clock.advance(PROBE_RETRY_MS);
    expect(svc.delivers).toBe(true); // nothing called show() or ready() in between
    available = true;
    await svc.show("t", "b");
    expect(probeCount()).toBe(2);
    expect(sent).toHaveLength(1);
  });

  test("a probe that throws SYNCHRONOUSLY settles as unavailable, never stuck at pending", async () => {
    const backend: NotificationBackend = {
      id: "windows-toast",
      probe: () => {
        throw new Error("boom");
      },
      send: () => Promise.resolve(),
    };
    const svc = createOsNotifications({ backend, config: ON, logger: recordingLogger().logger });
    const st = await svc.ready();
    expect(st.available).toBe(false);
    expect(st.reason).toBe("notification probe failed");
    expect(svc.status().reason).not.toBe("probe pending");
  });

  test("an AVAILABLE result is never re-probed", async () => {
    const clock = fakeClock();
    const { backend, probeCount } = fakeBackend();
    const svc = createOsNotifications({
      backend,
      config: ON,
      logger: recordingLogger().logger,
      now: clock.now,
    });
    await svc.ready();
    clock.advance(PROBE_RETRY_MS * 10);
    await svc.show("t", "b");
    expect(probeCount()).toBe(1);
  });

  test("concurrent shows share one probe", async () => {
    const d = deferred<NotificationProbeResult>();
    const { backend, probeCount, sent } = fakeBackend({ probe: () => d.promise });
    const svc = createOsNotifications({ backend, config: ON, logger: recordingLogger().logger });
    const a = svc.show("a", "1");
    const b = svc.show("b", "2");
    d.resolve({ available: true });
    await Promise.all([a, b]);
    expect(probeCount()).toBe(1);
    expect(sent.map((s) => s.title)).toEqual(["a", "b"]);
  });
});

describe("content = title_only", () => {
  test("replaces every body with the fixed string and keeps the title", async () => {
    const { backend, sent } = fakeBackend();
    const svc = createOsNotifications({
      backend,
      config: { enabled: true, content: "title_only" },
      logger: recordingLogger().logger,
    });
    await svc.show("Nimbus watcher", BODY_SENTINEL);
    await svc.show("Nimbus sync failed", "");
    expect(sent).toEqual([
      { title: "Nimbus watcher", body: TITLE_ONLY_BODY },
      { title: "Nimbus sync failed", body: TITLE_ONLY_BODY },
    ]);
    expect(svc.status().content).toBe("title_only");
  });
});

describe("failures, logging and synchronous safety", () => {
  test("a send failure rejects and logs title + reason, never the body", async () => {
    const { backend } = fakeBackend({
      send: () => Promise.reject(new NotificationSendError("powershell.exe exited with code 1")),
    });
    const { logger, lines } = recordingLogger();
    const svc = createOsNotifications({ backend, config: ON, logger });
    const err = await svc.show("Nimbus watcher", BODY_SENTINEL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationSendError);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("warn");
    expect(lines[0]?.obj).toEqual({
      event: "notification.failed",
      backend: "windows-toast",
      title: "Nimbus watcher",
      reason: "powershell.exe exited with code 1",
    });
    expect(JSON.stringify(lines)).not.toContain(BODY_SENTINEL);
  });

  test("a foreign error from the backend is normalised to NotificationSendError", async () => {
    const { backend } = fakeBackend({ send: () => Promise.reject("not an Error") });
    const svc = createOsNotifications({ backend, config: ON, logger: recordingLogger().logger });
    const err = await svc.show("t", "b").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotificationSendError);
  });

  test("show() never throws synchronously — even with a throwing backend and logger", async () => {
    const backend: NotificationBackend = {
      id: "linux-libnotify",
      probe: () => {
        throw new Error("sync probe throw");
      },
      send: () => {
        throw new Error("sync send throw");
      },
    };
    const logger: NotificationLogger = {
      info: () => {
        throw new Error("logger throw");
      },
      warn: () => {
        throw new Error("logger throw");
      },
    };
    const svc = createOsNotifications({ backend, config: ON, logger });
    let p: Promise<void> | undefined;
    expect(() => {
      p = svc.show("t", BODY_SENTINEL);
    }).not.toThrow();
    await expect(p).rejects.toBeInstanceOf(NotificationUnavailableError);

    const svc2 = createOsNotifications({
      backend: { ...backend, probe: () => Promise.resolve({ available: true }) },
      config: ON,
      logger,
    });
    let p2: Promise<void> | undefined;
    expect(() => {
      p2 = svc2.show("t", BODY_SENTINEL);
    }).not.toThrow();
    await expect(p2).rejects.toBeInstanceOf(NotificationSendError);
  });

  test("a long title is capped in the log line", async () => {
    const { backend } = fakeBackend({ send: () => Promise.reject(new Error("x")) });
    const { logger, lines } = recordingLogger();
    const svc = createOsNotifications({ backend, config: ON, logger });
    await svc.show("T".repeat(5000), "b").catch(() => {});
    expect(String(lines[0]?.obj["title"]).length).toBeLessThanOrEqual(128);
  });
});

describe("wiring helpers", () => {
  test("the pino logger satisfies NotificationLogger without a cast", () => {
    const logger: NotificationLogger = pino({ enabled: false });
    expect(typeof logger.warn).toBe("function");
  });

  test("createPlatformNotificationBackend picks a backend per platform", () => {
    expect(createPlatformNotificationBackend("win32", { env: {} })?.id).toBe("windows-toast");
    expect(createPlatformNotificationBackend("darwin", { env: {} })?.id).toBe("macos-osascript");
    expect(createPlatformNotificationBackend("linux", { env: {} })?.id).toBe("linux-libnotify");
    expect(createPlatformNotificationBackend("aix")).toBeUndefined();
  });
});
