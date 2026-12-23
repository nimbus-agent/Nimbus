import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runVaultChangeKey, runVaultUse, type VaultUseDeps } from "../commands/vault-use.ts";
import { restartRefusal } from "../update/restart-refusal.ts";
import { runVaultSetup } from "./vault-setup-spawn.ts";
import {
  handOverSecret,
  PASSPHRASE_FD_ENV,
  readNewPassphrase,
  readUnlockPassphrase,
  type UnlockIo,
} from "./vault-unlock.ts";

let configDir: string;
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "nimbus-unlock-"));
});
afterEach(() => rmSync(configDir, { recursive: true, force: true }));

const configure = (line: string): void =>
  writeFileSync(join(configDir, "nimbus.toml"), `[vault]\nbackend = "sealed-file"\n${line}\n`);
const PASSPHRASE = 'key_source = "passphrase"';

/** A terminal that types `answers` in order; a missing one is a cancelled prompt. */
function typing(...answers: string[]): UnlockIo & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    terminal: true,
    readHidden: async (m) => {
      asked.push(m);
      return answers.shift();
    },
  };
}
const NO_TERMINAL: UnlockIo = {
  terminal: false,
  readHidden: async () => {
    throw new Error("asked with no terminal");
  },
};

describe("readUnlockPassphrase", () => {
  test("asks only for a passphrase vault, and never in a demo", async () => {
    const io = typing("typed one");
    expect(await readUnlockPassphrase({ configDir }, io)).toBeUndefined();
    configure('key_file = "/k"');
    expect(await readUnlockPassphrase({ configDir }, io)).toBeUndefined();
    configure(PASSPHRASE);
    expect(await readUnlockPassphrase({ configDir, demo: true }, io)).toBeUndefined();
    expect(io.asked).toEqual([]);
    expect(await readUnlockPassphrase({ configDir }, io)).toBe("typed one");
  });

  test("refuses with no terminal, and stops when cancelled", async () => {
    configure(PASSPHRASE);
    await expect(readUnlockPassphrase({ configDir }, NO_TERMINAL)).rejects.toThrow(
      /in a terminal to unlock/,
    );
    await expect(readUnlockPassphrase({ configDir }, typing())).rejects.toThrow("Cancelled");
    await expect(readUnlockPassphrase({ configDir }, typing("a\0b"))).rejects.toThrow(/control/);
  });

  test("a new passphrase is typed the same twice", async () => {
    expect(await readNewPassphrase(typing(" a b ", " a b "))).toBe(" a b ");
    await expect(readNewPassphrase(typing("one", "two"))).rejects.toThrow(/differ/);
  });
});

describe("vault use and change-key", () => {
  function deps(io: UnlockIo, passphrase = true): VaultUseDeps & { runs: unknown[] } {
    const runs: unknown[] = [];
    return {
      runs,
      io,
      demo: false,
      platform: "linux",
      opensWithPassphrase: () => passphrase,
      run: async (args, secret) => {
        runs.push([args, secret]);
        return 4;
      },
    };
  }
  let before: typeof process.exitCode;
  beforeEach(() => {
    before = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = before ?? 0;
  });

  test("the passphrase travels beside the arguments, never in them", async () => {
    const d = deps(typing("correct horse", "correct horse"));
    await runVaultUse(["sealed-file", "--passphrase", "--start-empty"], d);
    expect(d.runs).toEqual([[["create", "--passphrase", "--start-empty"], "correct horse"]]);
    expect(process.exitCode).toBe(4);
  });

  test("a key file store asks nothing", async () => {
    const d = deps(NO_TERMINAL, false);
    await runVaultUse(["sealed-file", "--key-file", "k"], d);
    await runVaultChangeKey(["--new-key-file", "n"], d);
    expect(d.runs).toEqual([
      [["create", "--key-file", join(process.cwd(), "k")], undefined],
      [["change-key", "--new-key-file", join(process.cwd(), "n")], undefined],
    ]);
  });

  test("a demo and another system are refused before anything is asked or read", async () => {
    const reads = (): boolean => {
      throw new Error("read [vault]");
    };
    for (const over of [{ demo: true }, { platform: "win32" as const }]) {
      const d = { ...deps(NO_TERMINAL), ...over, opensWithPassphrase: reads };
      const say = /demo keeps|Linux only/;
      await expect(runVaultUse(["sealed-file", "--passphrase"], d)).rejects.toThrow(say);
      await expect(runVaultChangeKey([], d)).rejects.toThrow(say);
      expect(d.runs).toEqual([]);
    }
  });

  test("change-key asks for the old one, then the new one twice", async () => {
    const d = deps(typing("old one", "new one", "new one"));
    await runVaultChangeKey([], d);
    expect(d.runs).toEqual([[["change-key"], "old one\0new one"]]);
  });

  test("nothing runs with no terminal, with a typing mistake, or with the wrong options", async () => {
    const none = deps(NO_TERMINAL);
    await expect(runVaultUse(["sealed-file", "--passphrase"], none)).rejects.toThrow(/terminal/);
    await expect(runVaultChangeKey([], none)).rejects.toThrow(/terminal/);
    await expect(runVaultChangeKey(["--new-key-file", "n"], none)).rejects.toThrow(/Usage/);
    const typo = deps(typing("old", "new", "mew"));
    await expect(runVaultChangeKey([], typo)).rejects.toThrow(/differ/);
    const file = deps(NO_TERMINAL, false);
    for (const bad of [
      [],
      ["--new-key-file"],
      ["--force"],
      ["--key-file", "a", "--key-file", "b"],
    ]) {
      await expect(runVaultChangeKey(bad, file)).rejects.toThrow(/Usage: nimbus vault change-key/);
    }
    expect([...none.runs, ...typo.runs, ...file.runs]).toEqual([]);
  });
});

describe("the check before an update", () => {
  const run =
    (...codes: number[]) =>
    async (args: readonly string[]): Promise<number> => {
      expect(args).toEqual(["check"]);
      return codes.shift() ?? 9;
    };

  test("goes on after the right passphrase, within three tries", async () => {
    configure(PASSPHRASE);
    expect(await restartRefusal({ configDir }, typing("no", "yes"), run(1, 0))).toBeNull();
    const io = typing("a", "b", "c", "d");
    expect(await restartRefusal({ configDir }, io, run(1, 1, 1, 0))).toMatch(/not right/);
    expect(io.asked).toHaveLength(3);
  });

  test("refuses when cancelled or with no terminal, and asks nothing of other installs", async () => {
    expect(await restartRefusal({ configDir }, NO_TERMINAL, run())).toBeNull();
    configure(PASSPHRASE);
    expect(await restartRefusal({ configDir }, typing(), run())).toBe("Cancelled.");
    expect(await restartRefusal({ configDir }, NO_TERMINAL, run())).toMatch(
      /asks for a passphrase\. Run `nimbus update` in a terminal/,
    );
    expect(await restartRefusal({ configDir, demo: true }, NO_TERMINAL, run())).toBeNull();
    configure('key_source = "systemd-credential"');
    expect(await restartRefusal({ configDir }, NO_TERMINAL, run())).toMatch(/systemctl/);
  });
});

describe("handing the passphrase over", () => {
  test("a child with no pipe is an error, not a silent start", async () => {
    await expect(handOverSecret({}, "x")).rejects.toThrow(/could not be handed over/);
  });

  test("the role's exit code comes back, and an inherited descriptor name does not travel", async () => {
    const seen: unknown[] = [];
    const deps = {
      resolveLaunch: () => ({
        ok: true as const,
        cmd: [process.execPath, "-e", "process.exit(5)"],
        cwd: configDir,
      }),
      spawn: ((cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; stdio: unknown[] }) => {
        seen.push([opts.env[PASSPHRASE_FD_ENV], opts.stdio.length, args.slice(2)]);
        return spawn(cmd, args, opts as Parameters<typeof spawn>[2]);
      }) as typeof spawn,
    };
    process.env[PASSPHRASE_FD_ENV] = "7";
    try {
      expect(await runVaultSetup(["check"], undefined, deps)).toBe(5);
      expect(await runVaultSetup(["check"], "a secret", deps)).toBe(5);
    } finally {
      delete process.env[PASSPHRASE_FD_ENV];
    }
    expect(seen).toEqual([
      [undefined, 3, ["__nimbus-vault-setup", "check"]],
      ["3", 4, ["__nimbus-vault-setup", "check"]],
    ]);
    await expect(
      runVaultSetup([], undefined, {
        ...deps,
        resolveLaunch: () => ({ ok: false, message: "no gw" }),
      }),
    ).rejects.toThrow("no gw");
    const as = (...cmd: string[]) => ({
      ...deps,
      resolveLaunch: () => ({ ok: true as const, cmd, cwd: configDir }),
    });
    const killed = as(process.execPath, "-e", "process.kill(process.pid, 'SIGKILL')");
    expect(await runVaultSetup([], undefined, killed)).toBe(1);
    await expect(runVaultSetup([], "s", as(join(configDir, "absent")))).rejects.toThrow(
      /ENOENT|not found/,
    );
  });
});
