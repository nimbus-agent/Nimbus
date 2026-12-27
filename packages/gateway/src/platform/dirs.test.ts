import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensurePlatformDirectories, isWindowsNamedPipe } from "./dirs.ts";
import type { PlatformPaths } from "./paths.ts";

// Real unique temp root for all dirs tests (S5443).
const TEST_TMPDIR = mkdtempSync(join(tmpdir(), "nimbus-dirs-test-"));

afterEach(() => {
  // Nothing to restore — tests use isolated sub-dirs within TEST_TMPDIR.
});

// ─── isWindowsNamedPipe ────────────────────────────────────────────────────

describe("isWindowsNamedPipe", () => {
  it("returns true for a canonical Windows named-pipe path", () => {
    expect(isWindowsNamedPipe(String.raw`\\.\pipe\nimbus-gateway`)).toBe(true); // cross-platform-ok: literal Windows named-pipe fixture
  });

  it("returns true for an upper-case variant (case-insensitive check)", () => {
    expect(isWindowsNamedPipe(String.raw`\\.\PIPE\nimbus-gateway`)).toBe(true); // cross-platform-ok: literal Windows named-pipe fixture
  });

  it("returns true for a mixed-case variant", () => {
    expect(isWindowsNamedPipe(String.raw`\\.\Pipe\some-pipe`)).toBe(true); // cross-platform-ok: literal Windows named-pipe fixture
  });

  it("returns false for a Unix socket path", () => {
    expect(isWindowsNamedPipe("/run/user/1000/nimbus-gateway.sock")).toBe(false);
  });

  it("returns false for a Windows path that is not a named pipe", () => {
    expect(isWindowsNamedPipe(String.raw`C:\Temp\nimbus.sock`)).toBe(false); // cross-platform-ok: literal Windows path fixture
  });

  it("returns false for an empty string", () => {
    expect(isWindowsNamedPipe("")).toBe(false);
  });
});

// ─── ensurePlatformDirectories ─────────────────────────────────────────────

describe("ensurePlatformDirectories — non-pipe socketPath", () => {
  it("creates configDir, vault sub-dir, dataDir, logDir, extensionsDir, tempDir, and socket parent dir", async () => {
    const base = mkdtempSync(join(TEST_TMPDIR, "dirs-non-pipe-"));
    const configDir = join(base, "config");
    const dataDir = join(base, "data");
    const logDir = join(base, "data", "logs");
    const extensionsDir = join(base, "data", "extensions");
    const tempDir = join(base, "temp", "nimbus");
    const sandboxDir = join(base, "cache", "sandbox");
    const socketPath = join(base, "run", "nimbus-gateway.sock");

    const paths: PlatformPaths = {
      runtimeDir: dataDir,
      baseConfigDir: configDir,
      profile: { name: "default", separate: false, source: "default" as const },
      configDir,
      dataDir,
      logDir,
      socketPath,
      extensionsDir,
      tempDir,
      sandboxDir,
    };

    await ensurePlatformDirectories(paths);

    expect(existsSync(configDir)).toBe(true);
    expect(existsSync(join(configDir, "vault"))).toBe(true);
    expect(existsSync(dataDir)).toBe(true);
    expect(existsSync(logDir)).toBe(true);
    expect(existsSync(extensionsDir)).toBe(true);
    expect(existsSync(tempDir)).toBe(true);
    expect(existsSync(sandboxDir)).toBe(true);
    // The parent directory of the socket path must be created.
    expect(existsSync(dirname(socketPath))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "makes the data, log and config stores owner-only, tightening an older install's 0755",
    async () => {
      const base = mkdtempSync(join(TEST_TMPDIR, "dirs-owner-only-"));
      const dataDir = join(base, "data");
      mkdirSync(dataDir);
      chmodSync(dataDir, 0o755);
      const paths: PlatformPaths = {
        runtimeDir: dataDir,
        baseConfigDir: join(base, "config"),
        profile: { name: "default", separate: false, source: "default" as const },
        configDir: join(base, "config"),
        dataDir,
        logDir: join(base, "data", "logs"),
        socketPath: join(base, "run", "nimbus-gateway.sock"),
        extensionsDir: join(base, "data", "extensions"),
        tempDir: join(base, "temp", "nimbus"),
        sandboxDir: join(base, "cache", "sandbox"),
      };
      await ensurePlatformDirectories(paths);
      for (const d of [paths.configDir, join(paths.configDir, "vault"), dataDir, paths.logDir]) {
        expect(statSync(d).mode & 0o077).toBe(0);
      }
    },
  );

  it("is idempotent — calling twice does not throw", async () => {
    const base = mkdtempSync(join(TEST_TMPDIR, "dirs-idempotent-"));
    const paths: PlatformPaths = {
      runtimeDir: join(base, "data"),
      baseConfigDir: join(base, "config"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join(base, "config"),
      dataDir: join(base, "data"),
      logDir: join(base, "data", "logs"),
      socketPath: join(base, "run", "nimbus-gateway.sock"),
      extensionsDir: join(base, "data", "extensions"),
      tempDir: join(base, "temp", "nimbus"),
      sandboxDir: join(base, "cache", "sandbox"),
    };
    await ensurePlatformDirectories(paths);
    // Second call must not throw (mkdir recursive is idempotent).
    await expect(ensurePlatformDirectories(paths)).resolves.toBeUndefined();
  });
});

describe("ensurePlatformDirectories — Windows named-pipe socketPath", () => {
  it("does NOT attempt to create a parent dir for a Windows named-pipe socket", async () => {
    const base = mkdtempSync(join(TEST_TMPDIR, "dirs-pipe-"));
    const paths: PlatformPaths = {
      runtimeDir: join(base, "data"),
      baseConfigDir: join(base, "config"),
      profile: { name: "default", separate: false, source: "default" as const },
      configDir: join(base, "config"),
      dataDir: join(base, "data"),
      logDir: join(base, "data", "logs"),
      // Canonical Windows named-pipe path — dirname would be \\.\pipe which
      // does not exist as a real directory on any OS.
      socketPath: String.raw`\\.\pipe\nimbus-gateway`, // cross-platform-ok: literal Windows named-pipe fixture
      extensionsDir: join(base, "data", "extensions"),
      tempDir: join(base, "temp", "nimbus"),
      sandboxDir: join(base, "cache", "sandbox"),
    };

    // Must not throw even though \\.\pipe\ is not a real mkdir-able directory.
    await expect(ensurePlatformDirectories(paths)).resolves.toBeUndefined();

    // All the real dirs must still be created.
    expect(existsSync(paths.configDir)).toBe(true);
    expect(existsSync(join(paths.configDir, "vault"))).toBe(true);
    expect(existsSync(paths.dataDir)).toBe(true);
    expect(existsSync(paths.logDir)).toBe(true);
    expect(existsSync(paths.extensionsDir)).toBe(true);
    expect(existsSync(paths.tempDir)).toBe(true);
  });
});

// Cleanup the shared temp root after all tests in this file.
import { afterAll } from "bun:test";

afterAll(() => {
  rmSync(TEST_TMPDIR, { recursive: true, force: true });
});

describe("ensurePlatformDirectories — runtimeDir", () => {
  it("creates a runtimeDir of its own, owner-only", async () => {
    const base = mkdtempSync(join(TEST_TMPDIR, "dirs-runtime-"));
    const runtimeDir = join(base, "runtime");
    await ensurePlatformDirectories({
      runtimeDir,
      baseConfigDir: join(base, "config"),
      configDir: join(base, "config"),
      dataDir: join(base, "data"),
      logDir: join(base, "data", "logs"),
      socketPath: join(base, "run", "gw.sock"),
      extensionsDir: join(base, "ext"),
      tempDir: join(base, "temp"),
      sandboxDir: join(base, "sandbox"),
    });
    expect(existsSync(runtimeDir)).toBe(true);
    if (process.platform !== "win32") expect(statSync(runtimeDir).mode & 0o077).toBe(0);
  });
});
