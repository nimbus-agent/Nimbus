import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { DEMO_ENV } from "./demo-root.ts";
import { processEnvGet, processEnvSet } from "./env-access.ts";
import { runVaultSetupRole, socketAnswers } from "./vault-setup-role.ts";

test("socketAnswers sees a listening gateway, and a missing socket as none", async () => {
  const name = `nimbus-setup-${String(process.pid)}`;
  const path =
    process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  expect(await socketAnswers(path)).toBe(false);
  const server = createServer();
  await new Promise<void>((done) => server.listen(path, done));
  try {
    expect(await socketAnswers(path)).toBe(true);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

describe("the setup role", () => {
  const MOVED = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"];
  /** These win over the folders above, and could name the developer's real install. */
  const CLEARED = [DEMO_ENV, "NIMBUS_CONFIG_DIR", "NIMBUS_GATEWAY_SOCKET"];
  const ENV = [...MOVED, ...CLEARED];
  let root: string;
  let keyFile: string;
  let saved: (string | undefined)[];
  let exitBefore: typeof process.exitCode;

  beforeEach(() => {
    // Under the home folder: a key in a folder others can write to is refused.
    root = mkdtempSync(join(homedir(), ".nimbus-setup-role-"));
    keyFile = join(root, "k");
    writeFileSync(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
    saved = ENV.map(processEnvGet);
    for (const name of MOVED) processEnvSet(name, join(root, name));
    for (const name of CLEARED) processEnvSet(name, undefined);
    exitBefore = process.exitCode;
    process.exitCode = 0;
  });
  afterEach(() => {
    ENV.forEach((name, i) => {
      processEnvSet(name, saved[i]);
    });
    process.exitCode = exitBefore ?? 0;
    rmSync(root, { recursive: true, force: true });
  });

  async function run(...args: string[]): Promise<{ code: unknown; said: string }> {
    let said = "";
    const keep = (text: unknown): boolean => {
      said += String(text);
      return true;
    };
    const spies = [
      spyOn(process.stdout, "write").mockImplementation(keep),
      spyOn(process.stderr, "write").mockImplementation(keep),
    ];
    try {
      await runVaultSetupRole(args);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    return { code: process.exitCode, said };
  }

  test.skipIf(process.platform !== "linux")("makes the store and names it", async () => {
    const { code, said } = await run("--key-file", keyFile, "--start-empty");
    expect(said).toMatch(/It starts empty/);
    expect(code).toBe(0);
    const config = join(root, "XDG_CONFIG_HOME", "nimbus");
    expect(existsSync(join(config, "vault", "sealed.json"))).toBe(true);
    expect(readFileSync(join(config, "nimbus.toml"), "utf8")).toContain(keyFile);
  });

  test("a demo is refused with one line and exit code 1, and nothing is made", async () => {
    processEnvSet(DEMO_ENV, "1");
    const { code, said } = await run("--key-file", "/k", "--start-empty");
    expect(said).toMatch(process.platform === "linux" ? /^The demo keeps/ : /for Linux only/);
    expect(code).toBe(1);
    expect(existsSync(join(root, "XDG_CONFIG_HOME"))).toBe(false);
  });
});
