import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { processEnvDelete, processEnvGet, processEnvSet } from "../../platform/env-access.ts";
import {
  CREDENTIAL_NAME,
  CREDENTIALS_DIR_ENV,
  decodeMachineKey,
  readMachineKey,
} from "./machine-key.ts";

const B64 = randomBytes(32).toString("base64");

describe("decodeMachineKey", () => {
  test("takes base64 of 32 bytes with at most one line ending, and clears the text", () => {
    const text = Buffer.from(`${B64}\r\n`);
    expect(Buffer.from(decodeMachineKey(text, "key file")).toString("base64")).toBe(B64);
    expect(text.every((b) => b === 0)).toBe(true);
    decodeMachineKey(Buffer.from(B64), "key file");
  });

  test("refuses anything else without quoting it", () => {
    for (const bad of ["", "short", `${B64}\n\n`, ` ${B64}`, B64.slice(1), `${B64}${B64}`]) {
      expect(() => decodeMachineKey(Buffer.from(bad), "key file")).toThrow(
        /^Nimbus cannot use the vault's key file: it does not hold 32 random bytes in base64\.$/,
      );
    }
  });
});

describe.skipIf(process.platform === "win32")("readMachineKey on real files", () => {
  let root: string;
  let file: string;
  const paths = (): { configDir: string; dataDir: string } => ({
    configDir: join(root, "config"),
    dataDir: join(root, "data"),
  });
  const read = (path = file): ReturnType<typeof readMachineKey> =>
    readMachineKey({ kind: "key-file", path }, paths());

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(homedir(), ".nimbus-machine-key-")));
    mkdirSync(join(root, "config"));
    file = join(root, "k");
    writeFileSync(file, `${B64}\n`, { mode: 0o600 });
  });
  afterEach(() => {
    processEnvDelete(CREDENTIALS_DIR_ENV);
    rmSync(root, { recursive: true, force: true });
  });

  test("reads a private file and reports its real path", () => {
    const got = read();
    expect(Buffer.from(got.key).toString("base64")).toBe(B64);
    expect(got.realPath).toBe(file);
  });

  test("refuses a missing file, a link, a FIFO, wide modes and a writable folder", () => {
    expect(() => read(join(root, "absent"))).toThrow(/does not exist/);
    symlinkSync(file, join(root, "link"));
    expect(() => read(join(root, "link"))).toThrow(/symbolic link/);
    Bun.spawnSync({ cmd: ["mkfifo", "-m", "600", join(root, "fifo")] });
    // Must return at once: a blocking open here would hang the gateway's start.
    expect(() => read(join(root, "fifo"))).toThrow(/regular file/);
    chmodSync(file, 0o644);
    expect(() => read()).toThrow(/chmod 600/);
    chmodSync(file, 0o600);
    chmodSync(root, 0o777);
    expect(() => read()).toThrow(/write to a folder/);
    chmodSync(root, 0o700);
  });

  test("refuses a key in Nimbus's own folder, reached through a linked folder too", () => {
    writeFileSync(join(root, "config", "k"), B64, { mode: 0o600 });
    symlinkSync(join(root, "config"), join(root, "elsewhere"));
    expect(() => read(join(root, "config", "k"))).toThrow(/own folder/);
    expect(() => read(join(root, "elsewhere", "k"))).toThrow(/own folder/);
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data", "k"), B64, { mode: 0o600 });
    expect(() => read(join(root, "data", "k"))).toThrow(/own folder/);
  });

  test("refuses a key reached through a linked folder, which someone else could point elsewhere", () => {
    mkdirSync(join(root, "keys"), { mode: 0o700 });
    writeFileSync(join(root, "keys", "k"), B64, { mode: 0o600 });
    symlinkSync(join(root, "keys"), join(root, "shared"));
    expect(() => read(join(root, "shared", "k"))).toThrow(/folder above it is a symbolic link/);
    expect(read(join(root, "keys", "k")).realPath).toBe(join(root, "keys", "k"));
  });

  test("a systemd credential is read, and its variable leaves the environment", () => {
    const dir = join(root, "creds");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, CREDENTIAL_NAME), B64, { mode: 0o440 });
    chmodSync(join(dir, CREDENTIAL_NAME), 0o440);
    processEnvSet(CREDENTIALS_DIR_ENV, dir);
    const got = readMachineKey({ kind: "systemd-credential" }, paths());
    expect(Buffer.from(got.key).toString("base64")).toBe(B64);
    expect(processEnvGet(CREDENTIALS_DIR_ENV)).toBeUndefined();
    expect(() => readMachineKey({ kind: "systemd-credential" }, paths())).toThrow(/systemctl/);
  });

  test("a systemd credential in the wrong place or with wide modes is refused, and its variable still goes", () => {
    const make = (dir: string, fileMode = 0o400, dirMode = 0o700): string => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, CREDENTIAL_NAME), B64);
      chmodSync(join(dir, CREDENTIAL_NAME), fileMode);
      chmodSync(dir, dirMode);
      return dir;
    };
    const refused = (dir: string, why: RegExp): void => {
      processEnvSet(CREDENTIALS_DIR_ENV, dir);
      expect(() => readMachineKey({ kind: "systemd-credential" }, paths())).toThrow(why);
      expect(processEnvGet(CREDENTIALS_DIR_ENV)).toBeUndefined();
    };
    refused("creds", /absolute/);
    refused(make(join(root, "a"), 0o444), /other users/);
    refused(make(join(root, "b"), 0o400, 0o755), /other users/);
    refused(make(join(root, "config", "c")), /own folder/);
    symlinkSync(make(join(root, "d")), join(root, "linked"));
    refused(join(root, "linked"), /symbolic link/);
    const open = join(root, "open");
    make(join(open, "e"));
    chmodSync(open, 0o777);
    refused(join(open, "e"), /write to a folder/);
  });
});
