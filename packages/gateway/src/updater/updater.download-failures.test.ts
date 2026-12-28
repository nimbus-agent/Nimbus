import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { kp, setupUpdaterTests } from "./testing/updater.test-helpers.ts";
import { buildSignedManifest, jsonResponse } from "./testing/updater-test-fixtures.ts";
import { Updater } from "./updater.ts";

const scene = setupUpdaterTests();

describe("B11 — downloadAsset branches", () => {
  afterEach(() => {
    scene.server?.stop(true);
    scene.downloadServer?.stop(true);
  });

  test("downloadAsset rejects non-https URL with parseable scheme", async () => {
    // We need a manifest loaded that points to a non-https URL.
    // Build a manifest with an ftp:// download URL.
    const binary = new Uint8Array(randomBytes(256));
    const manifest = buildSignedManifest(binary, kp, "https://cdn.example.com/bin", "0.2.0");
    // Override the download URL in the platforms to use ftp://
    const patchedManifest = {
      ...manifest,
      platforms: {
        ...manifest.platforms,
        "linux-x86_64": {
          ...manifest.platforms["linux-x86_64"],
          url: "ftp://cdn.example.com/installer.bin",
        },
      },
    };
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => jsonResponse(patchedManifest),
    });
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
      invokeInstaller: async () => {},
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toThrow(/asset URL must be https/);
  });

  test("downloadAsset rejects asset URL that cannot be parsed (scheme extraction fallback)", async () => {
    // Use a completely unparseable URL as the asset URL
    const binary = new Uint8Array(randomBytes(256));
    const manifest = buildSignedManifest(binary, kp, "https://cdn.example.com/bin", "0.2.0");
    const patchedManifest = {
      ...manifest,
      platforms: {
        ...manifest.platforms,
        "linux-x86_64": {
          ...manifest.platforms["linux-x86_64"],
          url: "not-a-url-at-all",
        },
      },
    };
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => jsonResponse(patchedManifest),
    });
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
      invokeInstaller: async () => {},
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toThrow(/asset URL must be https/);
  });

  test("downloadAsset rejects non-ok HTTP response from download server", async () => {
    const binary = new Uint8Array(randomBytes(256));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("not found", { status: 404 }),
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
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: (name) => events.push(name),
      timeoutMs: 2000,
      invokeInstaller: async () => {},
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toThrow(/download HTTP 404/);
    expect(events).toContain("updater.rolledBack");
  });

  test("downloadAsset rejects when Content-Length header exceeds configured cap", async () => {
    const binary = new Uint8Array(randomBytes(256));
    const cap = 128;
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(binary, {
          headers: {
            "content-length": String(binary.byteLength),
            "content-type": "application/octet-stream",
          },
        }),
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
      invokeInstaller: async () => {},
      maxDownloadBytes: cap,
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toThrow(/Content-Length.*exceeds.*cap/);
  });

  test("downloadAsset uses MAX_DOWNLOAD_BYTES when maxDownloadBytes is not provided", async () => {
    // This exercises the `opts.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES` branch with undefined
    // We test that a small binary passes through when no cap is set (uses default 500MiB)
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
    const invocations: string[] = [];
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
      // maxDownloadBytes deliberately omitted → uses MAX_DOWNLOAD_BYTES
      invokeInstaller: async () => {
        invocations.push("installed");
      },
    });
    await u.checkNow();
    await u.applyUpdate();
    expect(invocations).toEqual(["installed"]);
  });
});

describe("B11 — applyUpdate download-failure audit events", () => {
  afterEach(() => {
    scene.server?.stop(true);
    scene.downloadServer?.stop(true);
  });

  test("downloadOrFail records system.update.failed when download throws", async () => {
    const binary = new Uint8Array(randomBytes(256));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("error", { status: 500 }),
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
    const recordedPhases: string[] = [];
    const emitted: string[] = [];
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: (name) => emitted.push(name),
      timeoutMs: 2000,
      invokeInstaller: async () => {},
      recordUpdateEvent: (phase) => recordedPhases.push(phase),
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toThrow(/download HTTP 500/);
    expect(emitted).toContain("updater.rolledBack");
    expect(recordedPhases).toContain("system.update.failed");
    expect(recordedPhases).toContain("system.update.start");
    const status = u.getStatus();
    expect(status.state).toBe("failed");
    expect(status.lastError).toContain("500");
  });

  test("downloadOrFail lastError redacts URL userinfo from the download error", async () => {
    const binary = new Uint8Array(randomBytes(256));
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // An asset URL that cannot be parsed is quoted whole in the error.
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            "https://user:topsecret@cdn.example.com:99999/bin",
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
      invokeInstaller: async () => {},
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toThrow(/asset URL must be https/);
    expect(u.getStatus().lastError).toContain("asset URL must be https");
    expect(u.getStatus().lastError).not.toContain("topsecret");
  });

  test("installOrFail lastError redacts URL userinfo from installer error message", async () => {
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
      invokeInstaller: async () => {
        throw new Error("install failed: https://user:topsecret@cdn.example.com/path");
      },
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toBeDefined();
    const status = u.getStatus();
    expect(status.lastError).toBeDefined();
    expect(status.lastError ?? "").not.toContain("topsecret");
  });

  test("installOrFail lastError handles non-Error thrown value (String path)", async () => {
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
      invokeInstaller: async () => {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw "string-error-not-an-Error-object";
      },
    });
    await u.checkNow();
    await expect(u.applyUpdate()).rejects.toBe("string-error-not-an-Error-object");
    const status = u.getStatus();
    expect(status.lastError).toContain("string-error-not-an-Error-object");
  });

  test("checkNow catch: a fetch that rejects is recorded as lastError, with state failed", async () => {
    // The fetch is STUBBED to fail the way an unresolvable host does. Pointing at a real
    // unresolvable name instead would send a DNS query from a unit test. (The catch's non-Error
    // `String(err)` arm is reached in `updater.coverage.test.ts`, through a throwing emit listener —
    // nothing on the fetch path can throw a non-Error, since `fetchUpdateManifest` wraps it.)
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("getaddrinfo ENOTFOUND updates.example");
    }) as unknown as typeof fetch;
    try {
      const u = new Updater({
        currentVersion: "0.1.0",
        manifestUrl: "https://updates.example/latest.json",
        publicKey: kp.publicKey,
        target: "linux-x86_64",
        emit: () => {},
        timeoutMs: 500,
      });
      const reason = "fetch failed: TypeError: getaddrinfo ENOTFOUND updates.example";
      await expect(u.checkNow()).rejects.toThrow(reason);
      expect(u.getStatus()).toMatchObject({ state: "failed", lastError: reason });
      expect(u.getStatus().lastCheckAt).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
