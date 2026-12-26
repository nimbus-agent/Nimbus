import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  emergencyGatewayLog,
  platformDailyLogPath,
  scrubRedactedValuePatterns,
} from "./gateway-log-file.ts";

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
      try {
        const logDir = join(base, "nimbus", "logs");
        const logPath = platformDailyLogPath(logDir);
        mkdirSync(dirname(logPath), { recursive: true, mode: 0o755 });
        chmodSync(dirname(logPath), 0o755);
        writeFileSync(logPath, "older line\n", { mode: 0o644 });
        chmodSync(logPath, 0o644);
        emergencyGatewayLog(new Error("boom api_key=plainsecret"), logDir);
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
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});
