import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { processEnvDelete, processEnvSet } from "./env-access.ts";
import {
  gatewayStateFilePath,
  removeGatewayStateFile,
  writeGatewayStateFile,
} from "./gateway-state-file.ts";
import type { PlatformPaths } from "./paths.ts";

// Real, unique temp root for the fake dir / socketPath strings (S5443). These are
// pure path values stored in JSON — never bound or written as sockets.
const FAKE_DIR = mkdtempSync(join(tmpdir(), "nimbus-gw-state-path-"));
const FAKE_SOCK = join(FAKE_DIR, "sock");

function makePaths(dir: string): PlatformPaths {
  return {
    runtimeDir: dir,
    baseConfigDir: dir,
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: dir,
    dataDir: dir,
    logDir: join(dir, "logs"),
    socketPath: join(dir, "gw.sock"),
    extensionsDir: join(dir, "ext"),
    tempDir: dir,
    sandboxDir: `${dir}-sandbox`,
  };
}

describe("gatewayStateFilePath", () => {
  test("is gateway.json in runtimeDir, whatever the data folder of the profile is", () => {
    const paths = { ...makePaths(FAKE_DIR), dataDir: join(FAKE_DIR, "profile") };
    expect(gatewayStateFilePath(paths)).toBe(join(FAKE_DIR, "gateway.json"));
  });
});

describe("writeGatewayStateFile", () => {
  let dir: string;
  let originalLogEnv: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-gw-state-"));
    originalLogEnv = process.env["NIMBUS_GATEWAY_LOG_PATH"];
    processEnvDelete("NIMBUS_GATEWAY_LOG_PATH");
  });

  afterEach(() => {
    processEnvSet("NIMBUS_GATEWAY_LOG_PATH", originalLogEnv);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  test("writes a valid JSON file with pid + socketPath when no logPath", () => {
    const paths = makePaths(dir);
    writeGatewayStateFile(paths, { pid: 12345, socketPath: FAKE_SOCK });
    const raw = readFileSync(gatewayStateFilePath(paths), "utf8");
    const obj = JSON.parse(raw) as Record<string, unknown>;
    expect(obj["pid"]).toBe(12345);
    expect(obj["socketPath"]).toBe(FAKE_SOCK);
    expect("logPath" in obj).toBe(false);
    expect(raw.endsWith("\n")).toBe(true);
  });

  test("includes explicit opts.logPath in the JSON shape", () => {
    const paths = makePaths(dir);
    writeGatewayStateFile(paths, {
      pid: 7,
      socketPath: FAKE_SOCK,
      logPath: "/var/log/nimbus.log",
    });
    const obj = JSON.parse(readFileSync(gatewayStateFilePath(paths), "utf8")) as Record<
      string,
      unknown
    >;
    expect(obj["logPath"]).toBe("/var/log/nimbus.log");
  });

  test("falls back to NIMBUS_GATEWAY_LOG_PATH env var when opts.logPath is absent", () => {
    processEnvSet("NIMBUS_GATEWAY_LOG_PATH", "/from/env.log");
    const paths = makePaths(dir);
    writeGatewayStateFile(paths, { pid: 99, socketPath: FAKE_SOCK });
    const obj = JSON.parse(readFileSync(gatewayStateFilePath(paths), "utf8")) as Record<
      string,
      unknown
    >;
    expect(obj["logPath"]).toBe("/from/env.log");
  });

  test("empty env var does not surface as logPath", () => {
    processEnvSet("NIMBUS_GATEWAY_LOG_PATH", "");
    const paths = makePaths(dir);
    writeGatewayStateFile(paths, { pid: 1, socketPath: FAKE_SOCK });
    const obj = JSON.parse(readFileSync(gatewayStateFilePath(paths), "utf8")) as Record<
      string,
      unknown
    >;
    expect("logPath" in obj).toBe(false);
  });

  test("opts.logPath wins over env var when both are set", () => {
    processEnvSet("NIMBUS_GATEWAY_LOG_PATH", "/from/env.log");
    const paths = makePaths(dir);
    writeGatewayStateFile(paths, {
      pid: 2,
      socketPath: FAKE_SOCK,
      logPath: "/explicit/opts.log",
    });
    const obj = JSON.parse(readFileSync(gatewayStateFilePath(paths), "utf8")) as Record<
      string,
      unknown
    >;
    expect(obj["logPath"]).toBe("/explicit/opts.log");
  });
});

describe("removeGatewayStateFile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-gw-state-rm-"));
  });

  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* harmless */
    }
  });

  test("deletes the gateway.json when present", () => {
    const paths = makePaths(dir);
    writeFileSync(gatewayStateFilePath(paths), JSON.stringify({ pid: 4242, socketPath: "s" }));
    expect(existsSync(gatewayStateFilePath(paths))).toBe(true);
    removeGatewayStateFile(paths, 4242);
    expect(existsSync(gatewayStateFilePath(paths))).toBe(false);
  });

  test("silently no-ops when the file is absent", () => {
    const paths = makePaths(dir);
    expect(() => removeGatewayStateFile(paths, 4242)).not.toThrow();
  });

  // Another launcher's gateway can bind the socket first and write its own state; a gateway that
  // lost that race and is then stopped must not delete the winner's file (seen 2026-12-15).
  test("leaves a file that names another gateway's pid", () => {
    const paths = makePaths(dir);
    const winner = `${JSON.stringify({ pid: 7, socketPath: "s" })}\n`;
    writeFileSync(gatewayStateFilePath(paths), winner);
    removeGatewayStateFile(paths, 4242);
    expect(readFileSync(gatewayStateFilePath(paths), "utf8")).toBe(winner);
  });

  test("leaves a file it cannot read as a state file", () => {
    const paths = makePaths(dir);
    writeFileSync(gatewayStateFilePath(paths), "not json");
    removeGatewayStateFile(paths, 4242);
    expect(existsSync(gatewayStateFilePath(paths))).toBe(true);
  });
});

describe("the profile in the state file", () => {
  test("records the profile name and its data folder, in runtimeDir", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-gw-state-profile-"));
    try {
      const paths: PlatformPaths = {
        ...makePaths(dir),
        dataDir: join(dir, "work-data"),
        profile: { name: "work", separate: false, source: "marker" },
      };
      writeGatewayStateFile(paths, { pid: 7, socketPath: FAKE_SOCK });
      expect(JSON.parse(readFileSync(join(dir, "gateway.json"), "utf8"))).toMatchObject({
        profile: "work",
        dataDir: join(dir, "work-data"),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
