import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

import { checkSealedVaultConfinement } from "../../../../scripts/structure-audit/invariants/sealed-vault.ts";
import { wrapServerSpecInCwd } from "../connectors/lazy-mesh/wrap-server-spec.ts";
import type { ExtensionManifest } from "../extensions/manifest.ts";
import type { PlatformPaths } from "../platform/paths.ts";
import { resetHiddenPathsForTests } from "../platform/sandbox/hidden-paths.ts";
import { createLinuxSandboxRunner } from "../platform/sandbox/linux.ts";
import { EphemeralVault } from "../vault/ephemeral.ts";
import { createNimbusVault } from "../vault/factory.ts";
import { openSealedVault } from "../vault/sealed-file/open-sealed-vault.ts";
import { SealedFileVault } from "../vault/sealed-file/sealed-file-vault.ts";
import { acquireStoreLock } from "../vault/sealed-file/store-lock.ts";

const LINUX = process.platform === "linux";
let root: string;
let paths: PlatformPaths;
let keyFile: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(os.homedir(), ".nimbus-i70-")));
  paths = { configDir: join(root, "config"), dataDir: join(root, "data") } as PlatformPaths;
  fs.mkdirSync(join(paths.configDir, "vault"), { recursive: true, mode: 0o700 });
  keyFile = join(root, "nimbus.key");
  fs.writeFileSync(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
});
afterEach(() => {
  resetHiddenPathsForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

function configure(table: string): void {
  fs.writeFileSync(join(paths.configDir, "nimbus.toml"), `[vault]\n${table}\n`);
}
function makeStore(): void {
  const vaultDir = join(paths.configDir, "vault");
  const lock = acquireStoreLock(vaultDir);
  const key = new Uint8Array(Buffer.from(fs.readFileSync(keyFile, "utf8"), "base64"));
  SealedFileVault.create(vaultDir, key, lock);
  lock.release();
}

describe("I71 the sealed vault is opened only when nimbus.toml names it, and nothing falls back", () => {
  test("a demo root keeps its in-memory vault whatever the config says", async () => {
    configure('backend = "sealed-file"\nkey_file = "/k"');
    expect(await createNimbusVault({ ...paths, demo: true })).toBeInstanceOf(EphemeralVault);
  });

  test("a broken [vault] table rejects on every system", async () => {
    configure('backend = "sealed-flie"');
    await expect(createNimbusVault(paths)).rejects.toThrow(/does not start on another/);
    fs.writeFileSync(join(paths.configDir, "nimbus.toml"), '[vault\nbackend = "sealed-file"\n');
    await expect(createNimbusVault(paths)).rejects.toThrow(/does not start on another/);
  });

  test.skipIf(LINUX)("a sealed vault is refused, not ignored, off Linux", async () => {
    configure('backend = "sealed-file"\nkey_source = "systemd-credential"');
    await expect(createNimbusVault(paths)).rejects.toThrow(/Linux only/);
  });

  test("a passphrase store with no passphrase handed over is refused before it is touched", async () => {
    for (const fd of [undefined, "7"]) {
      await expect(openSealedVault(paths, { kind: "passphrase" }, fd)).rejects.toThrow(
        /nimbus start. in a terminal|not handed over/,
      );
    }
    expect(fs.readdirSync(join(paths.configDir, "vault"))).toEqual([]);
  });

  test.skipIf(!LINUX)("a store on disk that the config does not name is left alone", async () => {
    makeStore();
    const open = spyOn(SealedFileVault, "open");
    try {
      expect(await createNimbusVault(paths)).not.toBeInstanceOf(SealedFileVault);
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  test.skipIf(!LINUX)(
    "a missing store, a wrong key and a refused key file each reject",
    async () => {
      configure(`backend = "sealed-file"\nkey_file = "${keyFile}"`);
      await expect(createNimbusVault(paths)).rejects.toThrow(/there is none/);
      makeStore();
      const right = fs.readFileSync(keyFile);
      fs.writeFileSync(keyFile, randomBytes(32).toString("base64"));
      await expect(createNimbusVault(paths)).rejects.toThrow(/did not open/);
      fs.writeFileSync(keyFile, right);
      fs.chmodSync(keyFile, 0o644);
      await expect(createNimbusVault(paths)).rejects.toThrow(/chmod 600/);
    },
  );

  test.skipIf(!LINUX)("once open, no child is given the vault folder or the key", async () => {
    makeStore();
    configure(`backend = "sealed-file"\nkey_file = "${keyFile}"`);
    const vault = await createNimbusVault(paths);
    expect(vault).toBeInstanceOf(SealedFileVault);
    const work = join(root, "work");
    fs.mkdirSync(work);
    const spawnWith = (read: string[]): unknown =>
      wrapServerSpecInCwd(
        { command: "x", args: [], env: {} },
        {
          id: "test.ext",
          permissions: { network: [], filesystem: { read, write: [] } },
        } as unknown as ExtensionManifest,
        work,
      );
    expect(() => spawnWith([work])).not.toThrow();
    for (const grant of [keyFile, root, join(paths.configDir, "vault")]) {
      expect(() => spawnWith([grant])).toThrow(/refusing to spawn/);
    }
    const direct = (): unknown =>
      createLinuxSandboxRunner().spawn("true", [], {
        cwd: work,
        env: {},
        policy: { permissions: { network: [], filesystem: { read: [keyFile], write: [] } } },
      } as unknown as Parameters<ReturnType<typeof createLinuxSandboxRunner>["spawn"]>[2]);
    expect(direct).toThrow(/would show the child/);
    await (vault as SealedFileVault).close();
  });

  test.skipIf(!LINUX)("a child never learns where systemd put the key", async () => {
    makeStore();
    configure('backend = "sealed-file"\nkey_source = "systemd-credential"');
    const creds = join(root, "creds");
    fs.mkdirSync(creds, { mode: 0o700 });
    fs.copyFileSync(keyFile, join(creds, "nimbus-vault-key"));
    fs.chmodSync(join(creds, "nimbus-vault-key"), 0o400);
    // A process STARTED with the variable, as systemd starts the gateway: what a child inherits
    // then differs between spawn calls, which setting it here would not show.
    const script = `
      const { createNimbusVault } = await import(${JSON.stringify(join(import.meta.dir, "../vault/factory.ts"))});
      const { spawnSync } = await import("node:child_process");
      await createNimbusVault(${JSON.stringify(paths)});
      console.log("opened");
      const bun = Bun.spawnSync({ cmd: ["env"], env: process.env });
      const node = spawnSync("env");
      if (bun.exitCode !== 0 || node.status !== 0) throw new Error("a probe failed");
      console.log(bun.stdout.toString(), node.stdout.toString(), "probed");`;
    const run = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      env: { ...process.env, CREDENTIALS_DIRECTORY: creds },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString()).toMatch(/opened.*PATH=.*PATH=.*probed/s);
    expect(run.stdout.toString()).not.toContain("CREDENTIALS_DIRECTORY");
  });

  test("the confinement rule flags a second opener", () => {
    const contents = "SealedFileVault.open(d, k, l)";
    expect(
      checkSealedVaultConfinement([{ relPath: "packages/gateway/src/ipc/x.ts", contents }]),
    ).toHaveLength(1);
  });
});
