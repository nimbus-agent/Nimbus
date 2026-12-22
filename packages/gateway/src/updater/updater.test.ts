import { afterEach, describe, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { kp, setupUpdaterTests } from "./testing/updater.test-helpers.ts";
import { buildSignedManifest, jsonResponse } from "./testing/updater-test-fixtures.ts";
import type { UpdaterEmit } from "./updater.ts";
import { Updater, UpdaterInstallUnsupportedError } from "./updater.ts";

const scene = setupUpdaterTests();
const { makeUpdater } = scene;

describe("Updater state machine", () => {
  afterEach(() => {
    scene.server?.stop(true);
    scene.downloadServer?.stop(true);
  });

  test("checkNow emits updateAvailable when manifest newer", async () => {
    const binary = new Uint8Array(randomBytes(512));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            `http://127.0.0.1:${scene.downloadServer.port}/bin`,
            "0.2.0",
          ),
        ),
    });
    const events: string[] = [];
    const status = await makeUpdater({ emit: (name) => events.push(name) }).checkNow();
    expect(status.updateAvailable).toBe(true);
    expect(events).toContain("updater.updateAvailable");
  });

  test("checkNow does not emit when versions equal", async () => {
    const binary = new Uint8Array(randomBytes(512));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            `http://127.0.0.1:${scene.downloadServer.port}/bin`,
            "0.1.0",
          ),
        ),
    });
    const events: string[] = [];
    const status = await makeUpdater({ emit: (name) => events.push(name) }).checkNow();
    expect(status.updateAvailable).toBe(false);
    expect(events).not.toContain("updater.updateAvailable");
  });

  test("applyUpdate verifies signature before invoking installer", async () => {
    const binary = new Uint8Array(randomBytes(512));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(binary, kp, `http://127.0.0.1:${scene.downloadServer.port}/bin`),
        ),
    });
    const invocations: string[] = [];
    const u = makeUpdater({
      invokeInstaller: async () => {
        invocations.push("install");
      },
    });
    await u.checkNow();
    await u.applyUpdate();
    expect(invocations).toEqual(["install"]);
  });

  test("applyUpdate rejects tampered binary and does not invoke installer", async () => {
    const binary = new Uint8Array(randomBytes(512));
    const tamperedBinary = new Uint8Array(randomBytes(512));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(tamperedBinary),
    });
    const manifest = buildSignedManifest(
      binary,
      kp,
      `http://127.0.0.1:${scene.downloadServer.port}/bin`,
    );
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => jsonResponse(manifest),
    });
    const invocations: string[] = [];
    const events: string[] = [];
    const u = makeUpdater({
      emit: (name) => events.push(name),
      invokeInstaller: async () => {
        invocations.push("install");
      },
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toThrow(/signature|hash/i);
    expect(invocations).toEqual([]);
    expect(events).toContain("updater.rolledBack");
  });

  test("applyUpdate emits downloadProgress events during streaming fetch", async () => {
    const progressEvents: Array<{ bytes: number; total: number }> = [];
    const emit = mock((name: Parameters<UpdaterEmit>[0], payload?: Record<string, unknown>) => {
      if (name === "updater.downloadProgress") {
        progressEvents.push(payload as { bytes: number; total: number });
      }
    }) as UpdaterEmit;

    const chunk = new Uint8Array(256);
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(chunk);
            c.enqueue(chunk);
            c.close();
          },
        });
        return new Response(stream, {
          headers: { "content-length": "512", "content-type": "application/octet-stream" },
        });
      },
    });

    const binary = new Uint8Array(randomBytes(512));
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(binary, kp, `http://127.0.0.1:${scene.downloadServer.port}/bin`),
        ),
    });

    const u = makeUpdater({ emit });
    await u.checkNow();

    await u.applyUpdate().catch(() => {});

    expect(progressEvents.length).toBeGreaterThanOrEqual(1);
    expect(typeof progressEvents[0]?.total).toBe("number");
    const last = progressEvents.at(-1)!;
    expect(last.bytes).toBe(512);
  });
});

describe("B11 — checkNow with manifest notes", () => {
  afterEach(() => {
    scene.server?.stop(true);
    scene.downloadServer?.stop(true);
  });

  test("checkNow includes notes in result and emit payload when manifest has notes", async () => {
    const binary = new Uint8Array(randomBytes(256));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        const m = buildSignedManifest(
          binary,
          kp,
          `http://127.0.0.1:${scene.downloadServer.port}/bin`,
          "0.2.0",
        );
        const withNotes: Record<string, unknown> = {
          ...(m as unknown as Record<string, unknown>),
          notes: "Bug fixes and performance improvements",
        };
        return jsonResponse(withNotes);
      },
    });
    const emitted: Array<{ name: string; payload?: Record<string, unknown> }> = [];
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: (name, payload) =>
        emitted.push({ name, ...(payload !== undefined ? { payload } : {}) }),
      timeoutMs: 2000,
    });
    const result = await u.checkNow();
    expect(result.notes).toBe("Bug fixes and performance improvements");
    expect(result.updateAvailable).toBe(true);
    const updateEvent = emitted.find((e) => e.name === "updater.updateAvailable");
    expect(updateEvent).toBeDefined();
    expect(updateEvent?.payload?.["notes"]).toBe("Bug fixes and performance improvements");
  });

  test("checkNow sets state=failed and lastError on fetch failure (non-Error thrown)", async () => {
    // Trigger a failure with a non-Error thrown value by pointing to a URL that fails
    // with a string-like failure — we intercept by providing a URL that returns non-JSON
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("not json at all", { status: 200 }),
    });
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    await expect(u.checkNow()).rejects.toBeDefined();
    const status = u.getStatus();
    expect(status.state).toBe("failed");
    expect(status.lastError).toBeDefined();
  });
});

describe("B11 — requireApplyPreconditions branches", () => {
  test("applyUpdate throws when no checkNow has been called yet", async () => {
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: "https://cdn.example.com/latest.json",
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
      invokeInstaller: async () => {},
    });
    await expect(u.applyUpdate()).rejects.toThrow(/no manifest loaded/);
  });

  // NOTE: the "no asset for target" arm in applyUpdate (platforms[target] === undefined) is
  // unreachable via the public API — fetchUpdateManifest requires all four standard targets,
  // and `target` is always one of them, so a loaded manifest always has the asset. Left as a
  // defensive guard (D-candidate); a duplicate "no manifest loaded" test was removed here.
});

describe("R1 — applyUpdate refuses when no installer is wired", () => {
  afterEach(() => {
    scene.server?.stop(true);
    scene.downloadServer?.stop(true);
  });

  test("refuses before any download, emit, or audit event, leaving state idle", async () => {
    const binary = new Uint8Array(randomBytes(256));
    let downloadHits = 0;
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        downloadHits++;
        return new Response(binary);
      },
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            `http://127.0.0.1:${scene.downloadServer.port}/bin`,
            "0.2.0",
          ),
        ),
    });
    const events: string[] = [];
    const recordedPhases: string[] = [];
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: (name) => events.push(name),
      timeoutMs: 2000,
      recordUpdateEvent: (phase) => recordedPhases.push(phase),
      // invokeInstaller deliberately omitted — production supplies none today
    });
    await u.checkNow();
    events.length = 0; // drop checkNow's updateAvailable
    const err = await u.applyUpdate().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpdaterInstallUnsupportedError);
    expect((err as Error).message).toMatch(/^ERR_UPDATER_INSTALL_UNSUPPORTED: /);
    expect(downloadHits).toBe(0);
    expect(events).toEqual([]);
    expect(recordedPhases).toEqual([]);
    expect(u.getStatus().state).toBe("idle");
  });

  test("the refusal precedes the manifest precondition", async () => {
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: "https://cdn.example.com/latest.json",
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    await expect(u.applyUpdate()).rejects.toBeInstanceOf(UpdaterInstallUnsupportedError);
  });
});

describe("B11 — getStatus before and after checkNow", () => {
  afterEach(() => {
    scene.server?.stop(true);
    scene.downloadServer?.stop(true);
  });

  test("getStatus returns idle state and no lastCheckAt before checkNow", () => {
    const u = new Updater({
      currentVersion: "0.2.0",
      manifestUrl: "https://cdn.example.com/latest.json",
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    const status = u.getStatus();
    expect(status.state).toBe("idle");
    expect(status.currentVersion).toBe("0.2.0");
    expect(status.lastCheckAt).toBeUndefined();
    expect(status.lastError).toBeUndefined();
  });

  test("getStatus returns lastCheckAt after successful checkNow", async () => {
    const binary = new Uint8Array(randomBytes(256));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            `http://127.0.0.1:${scene.downloadServer.port}/bin`,
            "0.2.0",
          ),
        ),
    });
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    await u.checkNow();
    const status = u.getStatus();
    expect(status.lastCheckAt).toBeDefined();
    expect(status.lastError).toBeUndefined();
    // lastCheckAt should be a valid ISO string
    expect(new Date(status.lastCheckAt!).toISOString()).toBe(status.lastCheckAt!);
  });

  test("getStatus carries no lastCheck before any check", () => {
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: "https://cdn.example.com/latest.json",
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    expect(u.getStatus().lastCheck).toBeUndefined();
  });

  test("getStatus exposes the cached result of a successful check, kept across a failed one", async () => {
    let failNext = false;
    const binary = new Uint8Array(randomBytes(64));
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        if (failNext) return new Response("boom", { status: 500 });
        return jsonResponse({
          ...buildSignedManifest(binary, kp, "https://cdn.example.com/bin", "0.3.0"),
          notes: "release notes",
        });
      },
    });
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    await u.checkNow();
    const first = u.getStatus();
    expect(first.lastCheck).toEqual({
      latestVersion: "0.3.0",
      updateAvailable: true,
      notes: "release notes",
      checkedAt: first.lastCheckAt!,
    });

    failNext = true;
    await expect(u.checkNow()).rejects.toBeDefined();
    const second = u.getStatus();
    expect(second.state).toBe("failed");
    expect(second.lastError).toBeDefined();
    expect(second.lastCheck).toEqual(first.lastCheck);
  });
});
