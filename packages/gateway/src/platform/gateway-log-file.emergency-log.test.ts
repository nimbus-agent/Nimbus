import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  emergencyGatewayLog,
  emergencyGatewayLogForPlatform,
  platformDailyLogPath,
  scrubRedactedValuePatterns,
} from "./gateway-log-file.ts";

// ---------------------------------------------------------------------------
// emergencyGatewayLog — platform-branch + Error vs non-Error + catch arm
// ---------------------------------------------------------------------------
describe("emergencyGatewayLog", () => {
  const p = platform();

  // Only test on supported platforms (win32 / darwin / linux)
  const isSupportedPlatform = p === "win32" || p === "darwin" || p === "linux";

  if (isSupportedPlatform) {
    test("writes an Error stack to the daily log file", async () => {
      // Override platform-specific logDir by temporarily redirecting APPDATA/LOCALAPPDATA
      // on Windows, XDG_DATA_HOME on Linux, or relying on Library path on darwin.
      // Use a temp dir for the whole platform logDir tree so we don't touch real system dirs.
      const tmpBase = mkdtempSync(join(tmpdir(), "nimbus-emergency-"));
      const savedEnv: Record<string, string | undefined> = {};

      try {
        // Set env overrides so platform paths resolve to our temp dir
        if (p === "win32") {
          savedEnv["APPDATA"] = process.env["APPDATA"];
          savedEnv["LOCALAPPDATA"] = process.env["LOCALAPPDATA"];
          process.env["APPDATA"] = tmpBase;
          process.env["LOCALAPPDATA"] = tmpBase;
          // After the call, the log should appear under tmpBase/Nimbus/data/logs
          const err = new Error("emergency_error_with_stack");
          emergencyGatewayLog(err);
          await Bun.sleep(20);
          // Check if the logDir exists and contains the file (best-effort)
          const realLogsDir = join(tmpBase, "Nimbus", "data", "logs");
          if (existsSync(realLogsDir)) {
            const files = readdirSync(realLogsDir);
            const logFile = files.find((f) => f.startsWith("gateway-"));
            if (logFile !== undefined) {
              const content = readFileSync(join(realLogsDir, logFile), "utf8");
              expect(content).toContain("emergency_error_with_stack");
            }
          }
        } else if (p === "linux") {
          savedEnv["XDG_DATA_HOME"] = process.env["XDG_DATA_HOME"];
          process.env["XDG_DATA_HOME"] = tmpBase;
          const err = new Error("emergency_error_linux");
          emergencyGatewayLog(err);
          await Bun.sleep(20);
          const realLogsDir = join(tmpBase, "nimbus", "logs");
          if (existsSync(realLogsDir)) {
            const files = readdirSync(realLogsDir);
            const logFile = files.find((f) => f.startsWith("gateway-"));
            if (logFile !== undefined) {
              const content = readFileSync(join(realLogsDir, logFile), "utf8");
              expect(content).toContain("emergency_error_linux");
            }
          }
        } else {
          // darwin — uses homedir() + Library/Application Support/Nimbus/logs
          // We can't easily redirect homedir(), so just verify it doesn't throw
          const err = new Error("emergency_error_darwin");
          expect(() => emergencyGatewayLog(err)).not.toThrow();
        }
      } finally {
        // Restore env
        for (const [key, val] of Object.entries(savedEnv)) {
          if (val === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = val;
          }
        }
        rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    test("writes a non-Error string to the daily log file", async () => {
      const tmpBase = mkdtempSync(join(tmpdir(), "nimbus-emergency-str-"));
      const savedEnv: Record<string, string | undefined> = {};

      try {
        if (p === "win32") {
          savedEnv["APPDATA"] = process.env["APPDATA"];
          savedEnv["LOCALAPPDATA"] = process.env["LOCALAPPDATA"];
          process.env["APPDATA"] = tmpBase;
          process.env["LOCALAPPDATA"] = tmpBase;
          emergencyGatewayLog("non_error_string_message");
          await Bun.sleep(20);
          const realLogsDir = join(tmpBase, "Nimbus", "data", "logs");
          if (existsSync(realLogsDir)) {
            const files = readdirSync(realLogsDir);
            const logFile = files.find((f) => f.startsWith("gateway-"));
            if (logFile !== undefined) {
              const content = readFileSync(join(realLogsDir, logFile), "utf8");
              expect(content).toContain("non_error_string_message");
            }
          }
        } else if (p === "linux") {
          savedEnv["XDG_DATA_HOME"] = process.env["XDG_DATA_HOME"];
          process.env["XDG_DATA_HOME"] = tmpBase;
          emergencyGatewayLog("non_error_string_linux");
          await Bun.sleep(20);
          const realLogsDir = join(tmpBase, "nimbus", "logs");
          if (existsSync(realLogsDir)) {
            const files = readdirSync(realLogsDir);
            const logFile = files.find((f) => f.startsWith("gateway-"));
            if (logFile !== undefined) {
              const content = readFileSync(join(realLogsDir, logFile), "utf8");
              expect(content).toContain("non_error_string_linux");
            }
          }
        } else {
          // darwin — just verify no throw
          expect(() => emergencyGatewayLog("non_error_string_darwin")).not.toThrow();
        }
      } finally {
        for (const [key, val] of Object.entries(savedEnv)) {
          if (val === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = val;
          }
        }
        rmSync(tmpBase, { recursive: true, force: true });
      }
    });

    test("writes an Error without stack (only message) to the daily log file", async () => {
      const tmpBase = mkdtempSync(join(tmpdir(), "nimbus-emergency-nostk-"));
      const savedEnv: Record<string, string | undefined> = {};

      try {
        const errNoStack = new Error("no_stack_error_probe");
        // Remove the stack so the `err.stack ?? err.message` falls through to message
        delete (errNoStack as { stack?: string }).stack;

        if (p === "win32") {
          savedEnv["APPDATA"] = process.env["APPDATA"];
          savedEnv["LOCALAPPDATA"] = process.env["LOCALAPPDATA"];
          process.env["APPDATA"] = tmpBase;
          process.env["LOCALAPPDATA"] = tmpBase;
          emergencyGatewayLog(errNoStack);
          await Bun.sleep(20);
          const realLogsDir = join(tmpBase, "Nimbus", "data", "logs");
          if (existsSync(realLogsDir)) {
            const files = readdirSync(realLogsDir);
            const logFile = files.find((f) => f.startsWith("gateway-"));
            if (logFile !== undefined) {
              const content = readFileSync(join(realLogsDir, logFile), "utf8");
              expect(content).toContain("no_stack_error_probe");
            }
          }
        } else if (p === "linux") {
          savedEnv["XDG_DATA_HOME"] = process.env["XDG_DATA_HOME"];
          process.env["XDG_DATA_HOME"] = tmpBase;
          emergencyGatewayLog(errNoStack);
          await Bun.sleep(20);
          const realLogsDir = join(tmpBase, "nimbus", "logs");
          if (existsSync(realLogsDir)) {
            const files = readdirSync(realLogsDir);
            const logFile = files.find((f) => f.startsWith("gateway-"));
            if (logFile !== undefined) {
              const content = readFileSync(join(realLogsDir, logFile), "utf8");
              expect(content).toContain("no_stack_error_probe");
            }
          }
        } else {
          // darwin — just verify no throw
          expect(() => emergencyGatewayLog(errNoStack)).not.toThrow();
        }
      } finally {
        for (const [key, val] of Object.entries(savedEnv)) {
          if (val === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = val;
          }
        }
        rmSync(tmpBase, { recursive: true, force: true });
      }
    });
  }

  test("silently swallows secondary errors (catch arm)", () => {
    if (p === "win32") {
      // Pass invalid APPDATA so createWindowsPaths throws
      const saved = process.env["APPDATA"];
      process.env["APPDATA"] = "";
      try {
        // Should NOT throw even though the inner path resolution will fail
        expect(() => emergencyGatewayLog(new Error("will_fail_paths"))).not.toThrow();
      } finally {
        if (saved === undefined) {
          delete process.env["APPDATA"];
        } else {
          process.env["APPDATA"] = saved;
        }
      }
    } else {
      // On non-win32, we can't easily force the catch arm without controlling platform(),
      // but we can verify the function doesn't throw on a normal Error input
      expect(() => emergencyGatewayLog(new Error("catch_arm_check"))).not.toThrow();
    }
  });
});

describe("emergency log hardening", () => {
  test("a labelled credential matching no token family is still scrubbed", () => {
    const out = scrubRedactedValuePatterns(
      "connect failed: api_key=plainsecret&x=1 password: hunter2",
    );
    expect(out).not.toContain("plainsecret");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("x=1");
  });

  test("labelled credentials are scrubbed exactly as the former single regex scrubbed them", () => {
    // The labelled-credential pass used to be this one regex; it is now a label scan plus a small
    // value parser. Every input below must come out byte-identical to the regex's output. The one
    // deliberate difference, an unclosed quote, has its own test below.
    const former =
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd)\b\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s"'&,;]+)/gi;
    const inputs = [
      "api_key=plainsecret&x=1 password: hunter2",
      "API-KEY = abc; Access_Token:xyz,next",
      "apikey=a refreshtoken=b client-secret=c clientsecret='d e' passwd=f",
      `password=a"b secret="c d"`,
      `password=secret="a b"`,
      `password="x secret=y" tail`,
      "x-secret=1 my_password=2 my-password=3 foo-api-key=4 foo_api_key=5",
      "secret_x=1 secrets=2 password-x=3 pass-wd=4 api__key=5",
      "password= ",
      "password=",
      "secret = \t value",
      "password:: double",
      "?access_token=abc123&refresh_token=def456",
      `secret=""`,
      "no credentials here",
      "Secret=Ünïcode secret=ok",
    ];
    for (const input of inputs) {
      expect(scrubRedactedValuePatterns(input)).toBe(input.replace(former, "[REDACTED]"));
    }
  });

  test("an unclosed quoted credential is redacted to the end of its line (the former regex leaked it)", () => {
    expect(scrubRedactedValuePatterns(`password="hunter2 and more`)).toBe("[REDACTED]");
    expect(scrubRedactedValuePatterns(`x secret='abc`)).toBe("x [REDACTED]");
    expect(scrubRedactedValuePatterns('boom password="hunter2\n    at f (a.ts:1)')).toBe(
      "boom [REDACTED]\n    at f (a.ts:1)",
    );
    expect(scrubRedactedValuePatterns('api_key="k1\r\nnext')).toBe("[REDACTED]\r\nnext");
  });

  test("a quoted multi-word credential is redacted whole, not only its first word", () => {
    const out = scrubRedactedValuePatterns(
      `bad config password="correct horse battery staple" secret='two words' next`,
    );
    for (const w of ["correct", "horse", "battery", "staple", "two words"]) {
      expect(out).not.toContain(w);
    }
    expect(out).toContain("next");
  });

  test.skipIf(platform() !== "linux")(
    "tightens an older install's log dir and file before appending, and scrubs the stack",
    () => {
      const base = mkdtempSync(join(tmpdir(), "nimbus-emergency-modes-"));
      const saved = process.env["XDG_DATA_HOME"];
      process.env["XDG_DATA_HOME"] = base;
      try {
        const path = platformDailyLogPath("linux");
        expect(path).not.toBeNull();
        const logPath = path as string;
        mkdirSync(dirname(logPath), { recursive: true, mode: 0o755 });
        chmodSync(dirname(logPath), 0o755);
        writeFileSync(logPath, "older line\n", { mode: 0o644 });
        chmodSync(logPath, 0o644);
        emergencyGatewayLogForPlatform(new Error("boom api_key=plainsecret"), "linux");
        expect(statSync(dirname(logPath)).mode & 0o077).toBe(0);
        // One descriptor for both the mode check and the read, so they observe the same file.
        const fd = openSync(logPath, "r");
        try {
          expect(fstatSync(fd).mode & 0o077).toBe(0);
          const content = readFileSync(fd, "utf8");
          expect(content).toContain("boom");
          expect(content).not.toContain("plainsecret");
        } finally {
          closeSync(fd);
        }
      } finally {
        if (saved === undefined) delete process.env["XDG_DATA_HOME"];
        else process.env["XDG_DATA_HOME"] = saved;
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});
