import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { resolveVerifyShareRequest, runVerifyShare, runVerifyShareCommand } from "./share.ts";
import { fakeClient } from "./testing/share.dispatcher.test-helpers.ts";

const out = captureOutput();

beforeEach(() => {
  out.reset();
  process.exitCode = 0;
});
afterEach(() => {
  // A leaked non-zero exitCode would fail the whole `bun test` run (see bun-test-exit-code-leak).
  process.exitCode = 0;
});
afterAll(() => {
  out.restore();
  process.exitCode = 0;
});

describe("resolveVerifyShareRequest", () => {
  test("a missing input prints the usage and returns null", async () => {
    expect(await resolveVerifyShareRequest(["--replay"])).toBeNull();
    expect(out.stderr).toContain("Usage: nimbus verify-share <file|url> [--replay]");
    expect(process.exitCode).toBe(1);
  });

  test("--allow-unsigned is forwarded so the verification gate can be overridden", async () => {
    expect(
      await resolveVerifyShareRequest([
        "https://example.test/s.json",
        "--replay",
        "--allow-unsigned",
      ]),
    ).toEqual({
      replay: true,
      params: { input: "https://example.test/s.json", allowUnsigned: true },
    });
  });

  test("allowUnsigned is ABSENT unless asked for — the gate is on by default", async () => {
    const req = await resolveVerifyShareRequest(["https://example.test/s.json", "--replay"]);
    expect(req?.params).not.toHaveProperty("allowUnsigned");
  });

  test("an http(s) URL is passed through untouched", async () => {
    expect(await resolveVerifyShareRequest(["https://example.test/s.json"])).toEqual({
      replay: false,
      params: { input: "https://example.test/s.json" },
    });
    expect(await resolveVerifyShareRequest(["http://example.test/s.json", "--replay"])).toEqual({
      replay: true,
      params: { input: "http://example.test/s.json" },
    });
  });

  test("a local file is read and base64-encoded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nimbus-share-verify-"));
    try {
      const file = join(dir, "share.json");
      await writeFile(file, '{"body":1}', "utf8");
      const req = await resolveVerifyShareRequest([file, "--replay"]);
      expect(req).toEqual({
        replay: true,
        params: { bytesB64: Buffer.from('{"body":1}', "utf8").toString("base64") },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an unreadable path yields a friendly error, not a crash", async () => {
    const missing = join(tmpdir(), "nimbus-share-does-not-exist-42.json");
    expect(await resolveVerifyShareRequest([missing])).toBeNull();
    expect(out.stderr).toContain(`Cannot read share file: ${missing}`);
    expect(process.exitCode).toBe(1);
  });
});

describe("runVerifyShareCommand", () => {
  const params = { input: "https://example.test/s.json" } as const;

  test("verify prints a VALID signature line and leaves the exit code clean", async () => {
    const { client, calls } = fakeClient({
      ok: true,
      signatureValid: true,
      contentHashValid: true,
      expired: false,
      errors: [],
    });
    await runVerifyShareCommand(client, { replay: false, params });
    expect(calls[0]).toEqual({ method: "share.verify", params });
    expect(out.stdout).toContain("signature: VALID");
    expect(out.stdout).not.toContain("(expired)");
    expect(process.exitCode).toBe(0);
  });

  test("verify surfaces the errors and sets exit code 1 on an invalid share", async () => {
    const { client } = fakeClient({
      ok: false,
      signatureValid: false,
      contentHashValid: false,
      expired: true,
      errors: ["signature mismatch", "expired"],
    });
    await runVerifyShareCommand(client, { replay: false, params });
    expect(out.stdout).toContain("signature: INVALID (expired)");
    expect(out.stderr).toContain("signature mismatch; expired");
    expect(process.exitCode).toBe(1);
  });

  test("replay calls share.replay and prints the divergence report", async () => {
    const { client, calls } = fakeClient({
      verify: { ok: true, signatureValid: true, expired: false, errors: [] },
      report: {
        sourceSessionId: "s-1",
        steps: [
          {
            stepId: "step-1",
            tool: "gmail_get",
            service: "gmail",
            status: "match",
            originalStatus: "ok",
          },
        ],
        summary: {
          total: 1,
          match: 1,
          diverged: 0,
          missingConnector: 0,
          skippedNonRead: 0,
          error: 0,
        },
      },
    });
    await runVerifyShareCommand(client, { replay: true, params });
    expect(calls[0]).toEqual({ method: "share.replay", params });
    expect(out.stdout).toContain("signature: VALID");
    expect(out.stdout).toContain("Replay of session s-1 (1 steps):");
    expect(out.stdout).toContain("gmail_get");
    expect(process.exitCode).toBe(0);
  });

  test("replay of a tampered share still prints the report, then fails", async () => {
    const { client } = fakeClient({
      verify: {
        ok: false,
        signatureValid: false,
        expired: false,
        errors: ["content hash mismatch"],
      },
      report: {
        sourceSessionId: "s-2",
        steps: [],
        summary: {
          total: 0,
          match: 0,
          diverged: 0,
          missingConnector: 0,
          skippedNonRead: 0,
          error: 0,
        },
      },
    });
    await runVerifyShareCommand(client, { replay: true, params });
    expect(out.stdout).toContain("signature: INVALID");
    expect(out.stdout).toContain("(no replayable steps in this share)");
    expect(out.stderr).toContain("content hash mismatch");
    expect(process.exitCode).toBe(1);
  });
});

describe("runVerifyShare argument-error path", () => {
  test("returns before contacting the gateway when there is no input", async () => {
    await runVerifyShare([]);
    expect(out.stderr).toContain("Usage: nimbus verify-share <file|url> [--replay]");
    expect(process.exitCode).toBe(1);
  });

  test("returns before contacting the gateway when the file cannot be read", async () => {
    const missing = join(tmpdir(), "nimbus-share-absent-99.json");
    await runVerifyShare([missing]);
    expect(out.stderr).toContain(`Cannot read share file: ${missing}`);
    expect(process.exitCode).toBe(1);
  });
});
