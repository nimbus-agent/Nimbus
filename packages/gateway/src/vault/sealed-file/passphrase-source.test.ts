import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";

import { processEnvDelete, processEnvGet, processEnvSet } from "../../platform/env-access.ts";
import { PASSPHRASE_FD_ENV } from "../../platform/sandbox/sandbox-policy.ts";
import {
  newPassphraseProblem,
  readHandedSecret,
  readSecretFrom,
  takePassphraseFd,
} from "./passphrase-source.ts";

afterEach(() => processEnvDelete(PASSPHRASE_FD_ENV));
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("the passphrase's rules", () => {
  test("twelve characters of text, taken as typed", () => {
    expect(newPassphraseProblem(bytes("  twelve chr"))).toBeNull();
    expect(newPassphraseProblem(bytes("🔑".repeat(12)))).toBeNull();
    expect(newPassphraseProblem(bytes("eleven char"))).toMatch(/at least 12/);
    expect(newPassphraseProblem(bytes(" ".repeat(20)))).toMatch(/at least 12/);
    expect(newPassphraseProblem(bytes("twelve\tcharacters"))).toMatch(/control/);
    expect(newPassphraseProblem(new Uint8Array(20).fill(0xff))).toMatch(/not text/);
  });
});

describe("the descriptor", () => {
  test("its variable leaves the environment when taken", () => {
    expect(takePassphraseFd()).toBeUndefined();
    processEnvSet(PASSPHRASE_FD_ENV, "3");
    expect(takePassphraseFd()).toBe("3");
    expect(processEnvGet(PASSPHRASE_FD_ENV)).toBeUndefined();
  });

  test("a missing or odd number is refused without reading anything", async () => {
    await expect(readHandedSecret(undefined)).rejects.toThrow(/nimbus start. in a terminal/);
    for (const raw of ["", "0", "4", "abc", "3 "]) {
      await expect(readHandedSecret(raw)).rejects.toThrow(/not handed over/);
    }
  });
});

describe.skipIf(process.platform === "win32")("reading a descriptor to its end", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-passphrase-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const holding = (text: string): number => {
    writeFileSync(join(dir, "f"), text);
    return openSync(join(dir, "f"), "r");
  };

  test("takes what is there, up to the limit", async () => {
    expect(await readSecretFrom(holding("abc"), 3)).toEqual(bytes("abc"));
    await expect(readSecretFrom(holding("abcd"), 3)).rejects.toThrow(/too long/);
    await expect(readSecretFrom(holding(""), 3)).rejects.toThrow(/nothing was sent/);
  });

  test("a closed descriptor and one that never ends are refused", async () => {
    const closed = holding("abc");
    closeSync(closed);
    await expect(readSecretFrom(closed, 3)).rejects.toThrow(/could not be read/);
    const fifo = join(dir, "fifo");
    Bun.spawnSync({ cmd: ["mkfifo", fifo], env: process.env });
    // Open for writing too, so it never reaches its end.
    const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    await expect(readSecretFrom(fd, 3, 100)).rejects.toThrow(/did not finish/);
  });
});

const CHILD = `
  const { readHandedSecret, takePassphraseFd } = await import(${JSON.stringify(
    pathToFileURL(join(import.meta.dir, "passphrase-source.ts")).href,
  )});
  const raw = takePassphraseFd();
  let got;
  try { got = new TextDecoder().decode(await readHandedSecret(raw)); } catch (e) { got = "refused: " + e.message; }
  const probe = "let open = true; try { require('node:fs').fstatSync(3); } catch { open = false; } console.log(JSON.stringify({ open, env: process.env }))";
  const inner = Bun.spawnSync({ cmd: [process.execPath, "-e", probe], env: process.env });
  console.log(JSON.stringify({ got, argv: process.argv, env: process.env, inner: JSON.parse(inner.stdout.toString()) }));
`;

type Seen = {
  got: string;
  argv: string[];
  env: Record<string, string>;
  inner: { open: boolean; env: Record<string, string> };
};

/** The gateway's end of the pipe in a real process, started the way `spawnGateway` starts it. */
async function handOver(send: (pipe: Writable) => void): Promise<Seen> {
  const child = spawn(process.execPath, ["-e", CHILD], {
    stdio: ["ignore", "pipe", "inherit", "pipe"],
    env: { ...process.env, [PASSPHRASE_FD_ENV]: "3" },
  });
  const pipe = child.stdio[3] as Writable;
  pipe.on("error", () => undefined);
  send(pipe);
  let out = "";
  child.stdout?.on("data", (d: Buffer) => {
    out += d.toString();
  });
  await new Promise((done) => child.once("close", done));
  return JSON.parse(out) as Seen;
}

describe.skipIf(process.platform === "win32")("handed over to a real process", () => {
  test("arrives as sent, and shows nowhere else", async () => {
    const secret = " correct hörse battery ";
    const seen = await handOver((p) => p.end(secret));
    expect(seen.got).toBe(secret);
    const elsewhere = JSON.stringify([seen.argv, seen.env, seen.inner]);
    expect(elsewhere).not.toContain("battery");
    expect(elsewhere).not.toContain(PASSPHRASE_FD_ENV);
  });

  test("nothing, or too much, is refused without quoting it", async () => {
    expect((await handOver((p) => p.end())).got).toMatch(/^refused: .*nothing was sent/);
    const long = await handOver((p) => p.end("secretword".repeat(200)));
    expect(long.got).toMatch(/^refused: .*too long/);
    expect(long.got).not.toContain("secretword");
  });

  test("a sender that never finishes does not hang the start", async () => {
    expect((await handOver((p) => p.write("half"))).got).toMatch(/did not finish/);
  }, 30_000);
});
