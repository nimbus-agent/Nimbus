/**
 * The daily log both the emergency logger and the lifecycle diagnostics write, in the folder their
 * caller's resolved paths name. Neither resolves a path itself (the paths, and with them the profile,
 * are resolved once).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  emergencyGatewayLog,
  gatewayLogBasename,
  platformDailyLogPath,
} from "./gateway-log-file.ts";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "nimbus-daily-log-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("platformDailyLogPath", () => {
  test("is today's file in the folder it is given", () => {
    expect(platformDailyLogPath(tmp)).toBe(join(tmp, gatewayLogBasename()));
  });
});

describe("emergencyGatewayLog", () => {
  const logDir = (): string => join(tmp, "profile", "logs");
  const logged = (): string => readFileSync(join(logDir(), gatewayLogBasename()), "utf8");

  test("appends the fatal line in the given folder, creating it", () => {
    emergencyGatewayLog(new Error("emergency-arm"), logDir());
    expect(readdirSync(logDir())).toEqual([gatewayLogBasename()]);
    expect(logged()).toContain("[gateway] fatal: Error: emergency-arm");
  });

  test("writes a thrown string, and the message of an error with no stack", () => {
    emergencyGatewayLog("non_error_string", logDir());
    const noStack = new Error("no_stack_probe");
    delete (noStack as { stack?: string }).stack;
    emergencyGatewayLog(noStack, logDir());
    expect(logged()).toContain("fatal: non_error_string");
    expect(logged()).toContain("fatal: no_stack_probe");
  });

  test("swallows its own failure: a log folder that cannot be made", () => {
    const file = join(tmp, "a-file");
    writeFileSync(file, "x");
    expect(() => emergencyGatewayLog(new Error("lost"), join(file, "logs"))).not.toThrow();
  });
});
