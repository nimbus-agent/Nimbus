import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extractLatestMessage,
  findFatalMessage,
  findRefusalMessage,
  GatewayLogTailer,
  readFatalMessage,
  truncatePreview,
} from "./gateway-log-tail.ts";

const REFUSAL =
  "ERR_INDEX_SCHEMA_NEWER: the Nimbus index uses schema V9999, but this Nimbus supports up to V115. It was written by a newer Nimbus; install that version or newer. The index was not changed.";

/** What a compiled gateway appends when Linux has no keyring, trimmed: both copies of the error. */
const FATAL_LOG = [
  "--- 2026-12-23T06:21:35.458Z nimbus: spawning gateway (/opt/nimbus-gateway) ---",
  '{"level":30,"msg":"gateway lifecycle diagnostics armed"}',
  "[gateway] initializing platform services",
  "[2026-12-23T06:21:36.049Z] [gateway] fatal: PlatformInitError: there is no D-Bus session bus.",
  "Run this:",
  `  ${"x".repeat(300)}`,
  "Diagnostic: Cannot autolaunch D-Bus",
  "    at assertLinuxSecretToolAvailable (/$bunfs/root/nimbus-gateway:799738:32)",
  "[gateway] fatal: 799737 |   if (isFatal) {",
  "PlatformInitError: there is no D-Bus session bus.",
  "      at main (/$bunfs/root/nimbus-gateway:799874:48)",
  "",
  '{"level":60,"msg":"gateway process exiting"}',
  "",
].join("\n");

describe("findFatalMessage", () => {
  test("returns the whole message, unshortened, without the error name or the stack", () => {
    expect(findFatalMessage(FATAL_LOG)).toEqual([
      "there is no D-Bus session bus.",
      "Run this:",
      `  ${"x".repeat(300)}`,
      "Diagnostic: Cannot autolaunch D-Bus",
    ]);
  });

  test("ignores a fatal error from an earlier launch", () => {
    const next = "--- 2026-12-23T07:00:00.000Z nimbus: spawning gateway (x) ---\n[gateway] ready\n";
    expect(findFatalMessage(`${FATAL_LOG}${next}`)).toBeNull();
  });

  test("null when nothing was fatal, and when only the untimestamped copy is there", () => {
    expect(findFatalMessage("[gateway] ready\n")).toBeNull();
    expect(findFatalMessage("[gateway] fatal: 12 | code\nError: x\n")).toBeNull();
  });

  test("a message that runs to the end of the log is capped", () => {
    const long = Array.from({ length: 50 }, (_, i) => `line ${String(i)}`).join("\n");
    expect(findFatalMessage(`[2026-12-23T06:21:36.049Z] [gateway] fatal: ${long}`)).toHaveLength(
      20,
    );
  });

  test("readFatalMessage is null for a missing file", () => {
    expect(readFatalMessage(join(tmpdir(), "nimbus-absent", "g.log"), 0)).toBeNull();
  });
});

describe("findRefusalMessage", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-refusal-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("finds the refusal followed by later lines", () => {
    const p = join(dir, "g.log");
    writeFileSync(
      p,
      [
        `{"level":30,"msg":"booting"}`,
        `[2026-12-07T10:00:00.000Z] [gateway] fatal: IndexSchemaNewerError: ${REFUSAL}`,
        `    at refuseNewerIndexSchema (schema-refusal.ts:30:11)`,
        `{"level":30,"msg":"exit","code":1}`,
        "",
      ].join("\n"),
    );
    expect(findRefusalMessage(p, 0)).toBe(REFUSAL);
  });

  test("ignores the code property line of a console.error dump", () => {
    const p = join(dir, "g.log");
    writeFileSync(
      p,
      [
        `[gateway] fatal: IndexSchemaNewerError: ${REFUSAL}`,
        `      at refuseNewerIndexSchema (schema-refusal.ts:30:11)`,
        `  code: "ERR_INDEX_SCHEMA_NEWER",`,
        `}`,
        "",
      ].join("\n"),
    );
    expect(findRefusalMessage(p, 0)).toBe(REFUSAL);
  });

  test("ignores a refusal before the offset", () => {
    const p = join(dir, "g.log");
    const old = `[gateway] fatal: ${REFUSAL}\n`;
    writeFileSync(p, `${old}[gateway] ready\n`);
    expect(findRefusalMessage(p, Buffer.byteLength(old))).toBeNull();
  });

  test("null when absent", () => {
    const p = join(dir, "g.log");
    writeFileSync(p, "[gateway] ready\n");
    expect(findRefusalMessage(p, 0)).toBeNull();
  });

  test("null when the file is missing", () => {
    expect(findRefusalMessage(join(dir, "missing.log"), 0)).toBeNull();
  });

  test("returns the last of two refusals", () => {
    const p = join(dir, "g.log");
    const older = REFUSAL.replace("V9999", "V9998");
    writeFileSync(p, `[gateway] fatal: ${older}\n[gateway] fatal: ${REFUSAL}\n`);
    expect(findRefusalMessage(p, 0)).toBe(REFUSAL);
  });

  test("finds the refusal inside a pino JSON line", () => {
    const p = join(dir, "g.log");
    writeFileSync(
      p,
      `${JSON.stringify({ level: 60, time: 1, msg: `fatal ${REFUSAL} exiting` })}\n`,
    );
    expect(findRefusalMessage(p, 0)).toBe(REFUSAL);
  });
});

describe("extractLatestMessage", () => {
  test("returns the `msg` field of a pino JSON line", () => {
    const line = `{"level":40,"time":1700000000000,"msg":"embedding worker downloading model"}`;
    expect(extractLatestMessage(line)).toBe("embedding worker downloading model");
  });

  test("falls back to the raw line for malformed JSON", () => {
    const line = `{"level":40,"msg":`;
    expect(extractLatestMessage(line)).toBe(line);
  });

  test("falls back to the raw line for JSON without `msg`", () => {
    expect(extractLatestMessage(`{"level":40,"time":1700000000000}`)).toBe(
      `{"level":40,"time":1700000000000}`,
    );
  });

  test("strips the `[gateway] ` prefix from plain stdout writes", () => {
    expect(extractLatestMessage("[gateway] ready (0.1.0) IPC /tmp/nimbus.sock")).toBe(
      "ready (0.1.0) IPC /tmp/nimbus.sock",
    );
  });

  test("returns plain lines unchanged", () => {
    expect(
      extractLatestMessage("--- 2026-05-04T12:00:00Z nimbus: spawning gateway (bun run) ---"),
    ).toBe("--- 2026-05-04T12:00:00Z nimbus: spawning gateway (bun run) ---");
  });
});

describe("truncatePreview", () => {
  test("returns short input unchanged", () => {
    expect(truncatePreview("hello", 10)).toBe("hello");
  });

  test("truncates with an ellipsis at the cap", () => {
    expect(truncatePreview("abcdefghij", 5)).toBe("abcd…");
  });
});

describe("GatewayLogTailer", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-tailer-"));
    path = join(dir, "gateway.log");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns null when the log file does not exist", () => {
    const t = new GatewayLogTailer();
    expect(t.pollLatest(path)).toBeNull();
  });

  test("returns null when nothing has been appended since the last poll", () => {
    writeFileSync(path, "first line\n");
    const t = new GatewayLogTailer();
    expect(t.pollLatest(path)).toBe("first line");
    expect(t.pollLatest(path)).toBeNull();
  });

  test("ignores history before startOffset", () => {
    writeFileSync(path, "before\n");
    const t = new GatewayLogTailer(7);
    expect(t.pollLatest(path)).toBeNull();
    appendFileSync(path, "after\n");
    expect(t.pollLatest(path)).toBe("after");
  });

  test("returns the most recent complete line when several are appended", () => {
    const t = new GatewayLogTailer();
    appendFileSync(path, "first\nsecond\nthird\n");
    expect(t.pollLatest(path)).toBe("third");
  });

  test("does not consume a partial line until its newline arrives", () => {
    const t = new GatewayLogTailer();
    appendFileSync(path, "complete\n");
    expect(t.pollLatest(path)).toBe("complete");
    appendFileSync(path, "partial");
    expect(t.pollLatest(path)).toBeNull();
    appendFileSync(path, " continued\n");
    expect(t.pollLatest(path)).toBe("partial continued");
  });

  test("extracts pino JSON `msg` from a structured line", () => {
    const t = new GatewayLogTailer();
    appendFileSync(path, `{"level":30,"time":1700000000000,"msg":"sync scheduler started"}\n`);
    expect(t.pollLatest(path)).toBe("sync scheduler started");
  });
});

describe("truncatePreview — default cap", () => {
  test("leaves a string at the default 80-char cap unchanged", () => {
    const s = "x".repeat(80);
    expect(truncatePreview(s)).toBe(s);
  });

  test("truncates past the default cap to 79 chars plus an ellipsis", () => {
    const out = truncatePreview("x".repeat(200));
    expect(out).toHaveLength(80);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("GatewayLogTailer — skips and error propagation", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-tailer-edge-"));
    path = join(dir, "gateway.log");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // A flush can leave blank separator lines after the last real message. The
  // preview must show that message, not go blank as if nothing had happened.
  test("walks back past trailing blank lines to the last real message", () => {
    const t = new GatewayLogTailer();
    appendFileSync(path, "sync scheduler started\n\n   \n");
    expect(t.pollLatest(path)).toBe("sync scheduler started");
  });

  test("returns null when the whole new chunk is blank lines", () => {
    const t = new GatewayLogTailer();
    appendFileSync(path, "\n  \n\t\n");
    expect(t.pollLatest(path)).toBeNull();
  });

  // Blank lines must still be CONSUMED: leaving the offset behind would make
  // the next poll re-read and re-report an already-shown message.
  test("consumes a blank-only chunk so the next real line is reported once", () => {
    const t = new GatewayLogTailer();
    appendFileSync(path, "\n\n");
    expect(t.pollLatest(path)).toBeNull();
    appendFileSync(path, "ready\n");
    expect(t.pollLatest(path)).toBe("ready");
    expect(t.pollLatest(path)).toBeNull();
  });

  // Only "the log does not exist yet" is a normal condition. Any other open
  // failure must surface: swallowing it leaves the caller polling a file it
  // can never read, showing nothing and reporting no problem.
  test("propagates an open failure that is not ENOENT", () => {
    const t = new GatewayLogTailer();
    // A NUL byte is rejected by node:fs on every platform, with a code that is
    // not ENOENT — no OS-specific path trickery needed.
    expect(() => t.pollLatest(join(dir, "gate\0way.log"))).toThrow();
  });
});
