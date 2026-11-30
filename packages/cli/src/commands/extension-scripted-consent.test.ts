import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";

const { runExtensionInstall } = await import("./extension.ts");

const out = captureOutput();
afterAll(() => out.restore());

const ENV = "NIMBUS_SCRIPT_CONSENT_SOURCE";
let dir: string;
let restoreTty: () => void;
let priorEnv: string | undefined;
let priorExit: typeof process.exitCode;
let realWrite: typeof process.stderr.write;
let rawStderr = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-ext-scripted-consent-"));
  restoreTty = forceOwnerTty(false);
  priorEnv = process.env[ENV];
  priorExit = process.exitCode;
  // Another file in the same process may have left a failing exit code; each case starts from 0.
  process.exitCode = 0;
  // The no-terminal guard writes through process.stderr.write, not console.error: capture the raw
  // stream so a refusal cannot go unseen.
  rawStderr = "";
  realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    rawStderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stderr.write = realWrite;
  process.exitCode = priorExit ?? 0;
  if (priorEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = priorEnv;
  restoreTty();
  rmSync(dir, { recursive: true, force: true });
});

describe("a registry install with scripted consent and no terminal (OR-P2-NOTTY)", () => {
  test("is not refused: it reaches the gateway, with no refusal line and no failing exit code", async () => {
    const source = join(dir, "consent.jsonl");
    writeFileSync(source, `${JSON.stringify({ approved: true })}\n`);
    process.env[ENV] = source;
    const { client, calls } = createMockIpcClient([
      { id: "acme.tool", version: "1.0.0", sourceRegistry: "main", installPath: "/p" },
    ]);
    await runExtensionInstall(client, ["install", "acme.tool"], ["acme.tool"]);
    expect(calls.map((c) => c.method)).toEqual(["registry.install"]);
    expect(rawStderr).not.toContain("needs an interactive terminal");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("control: without scripted consent the same call is refused with exit 2 and sends nothing", async () => {
    delete process.env[ENV];
    const { client, calls } = createMockIpcClient([]);
    await runExtensionInstall(client, ["install", "acme.tool"], ["acme.tool"]);
    expect(calls).toHaveLength(0);
    expect(rawStderr).toContain("needs an interactive terminal for owner approval");
    expect(process.exitCode).toBe(2);
  });
});
