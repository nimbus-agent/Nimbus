import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatePlatformEnv } from "../../test/helpers/isolate-platform-env.ts";
import { PASSPHRASE_NEEDS_TERMINAL } from "../lib/vault-unlock.ts";
import {
  type PanicClient,
  type PanicIo,
  REAL_PANIC_FILES,
  runPanic,
  runPanicWithIo,
  startGatewayForPanic,
} from "./panic.ts";

/** A minimal io for the paths `panic.test.ts` does not reach: bad argv and a non-Error failure. */
function minimalIo(client?: PanicClient) {
  const out: string[] = [];
  const err: string[] = [];
  let exitCode = 0;
  let made = 0;
  const io: PanicIo = {
    isTty: false,
    ask: async () => {
      throw new Error("unexpected question");
    },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    setExitCode: (n) => {
      exitCode = n;
    },
    readState: async () => ({ socketPath: "sock" }),
    makeClient: () => {
      made++;
      if (client === undefined) throw new Error("unexpected client");
      return client;
    },
    startGateway: async () => false,
    files: REAL_PANIC_FILES,
    demo: false,
  };
  return {
    io,
    out: () => out.join(""),
    err: () => err.join(""),
    exitCode: () => exitCode,
    made: () => made,
  };
}

describe("nimbus panic: argv the parser refuses", () => {
  it("prints the usage, exits 2 and never builds a client", async () => {
    const f = minimalIo();
    await runPanicWithIo(["--bogus"], f.io);
    expect(f.err()).toContain("Usage: nimbus panic");
    expect(f.exitCode()).toBe(2);
    expect(f.made()).toBe(0);
    expect(f.out()).toBe("");
  });

  it("--out without --plan says why", async () => {
    const f = minimalIo();
    await runPanicWithIo(["--out", "card.txt"], f.io);
    expect(f.err()).toContain("--out only with --plan");
    expect(f.exitCode()).toBe(2);
  });
});

describe("nimbus panic: a non-Error failure", () => {
  it("is stringified with the command prefix, exits 1 and still disconnects", async () => {
    let disconnected = 0;
    const client: PanicClient = {
      connect: async () => {
        throw "socket gone";
      },
      disconnect: async () => {
        disconnected++;
        throw new Error("already closed");
      },
      call: async () => {
        throw new Error("unexpected call");
      },
    };
    const f = minimalIo(client);
    await runPanicWithIo(["--plan"], f.io);
    expect(f.err()).toBe("nimbus panic: socket gone\n");
    expect(f.exitCode()).toBe(1);
    expect(disconnected).toBe(1);
  });
});

describe("runPanic (the real io)", () => {
  const savedExitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = savedExitCode ?? 0;
  });

  it("refuses bad argv on stderr with exit code 2, before any gateway contact", async () => {
    const written: string[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await runPanic(["--bogus"]);
    } finally {
      spy.mockRestore();
    }
    expect(written.join("")).toContain("Usage: nimbus panic");
    expect(process.exitCode).toBe(2);
  });
});

describe("nimbus panic --json: questions stay off stdout", () => {
  it("asks both the confirmation and the start question on stderr", async () => {
    const answers = ["panic", "n"];
    const toStderr: boolean[] = [];
    const f = minimalIo();
    await runPanicWithIo(["--json"], {
      ...f.io,
      isTty: true,
      ask: async (_q, stderr) => {
        toStderr.push(stderr);
        return answers.shift() ?? "";
      },
      readState: async () => undefined,
    });
    expect(toStderr).toEqual([true, true]);
    expect(f.out()).toBe("");
    expect(f.exitCode()).toBe(1);
    expect(f.made()).toBe(0);
  });
});

describe("startGatewayForPanic", () => {
  const savedExitCode = process.exitCode;
  let root: string;
  let restoreEnv: () => void;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nimbus-panic-start-"));
    restoreEnv = isolatePlatformEnv(root);
    process.env["NIMBUS_CONFIG_DIR"] = join(root, "config");
    mkdirSync(join(root, "config"), { recursive: true });
  });
  afterEach(() => {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
    process.exitCode = savedExitCode ?? 0;
  });

  function usePassphraseVault(): void {
    writeFileSync(
      join(root, "config", "nimbus.toml"),
      '[vault]\nbackend = "sealed-file"\nkey_source = "passphrase"\n',
    );
  }

  it("--json with a passphrase vault starts nothing and says it needs a terminal", async () => {
    usePassphraseVault();
    let starts = 0;
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ok = await startGatewayForPanic(true, async () => {
        starts++;
      });
      expect(ok).toBe(false);
      expect(starts).toBe(0);
      expect(errors.mock.calls).toEqual([[PASSPHRASE_NEEDS_TERMINAL]]);
    } finally {
      errors.mockRestore();
    }
  });

  it("a failed start reports false and leaves no exit code of its own", async () => {
    // Without --json the passphrase can be asked for, so the start is tried.
    usePassphraseVault();
    const started: string[][] = [];
    const ok = await startGatewayForPanic(false, async (args) => {
      started.push(args);
      process.exitCode = 1;
    });
    expect(ok).toBe(false);
    expect(started).toEqual([["--no-wizard"]]);
    expect(process.exitCode).toBe(0);
  });

  it("reports true once the started gateway's state can be read", async () => {
    let running = false;
    const ok = await startGatewayForPanic(
      false,
      async () => {
        running = true;
      },
      async () => (running ? { pid: 4242, socketPath: "sock" } : undefined),
    );
    expect(ok).toBe(true);
  });
});

describe("nimbus panic --plan --out over a broken link", () => {
  it("refuses before anything is sent and writes nothing through the link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-panic-link-"));
    try {
      const card = join(dir, "card.txt");
      const target = join(dir, "elsewhere.txt");
      try {
        symlinkSync(target, card, "file");
      } catch {
        return; // Windows without the right to create links
      }
      const f = minimalIo();
      await runPanicWithIo(["--plan", "--out", card], f.io);
      expect(f.err()).toContain("already exists; pass --force");
      expect(f.exitCode()).toBe(2);
      expect(f.made()).toBe(0);
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a path that cannot be looked at counts as free, so that the write says why", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-panic-link-"));
    try {
      const file = join(dir, "a-file");
      writeFileSync(file, "x");
      expect(REAL_PANIC_FILES.exists(file)).toBe(true);
      expect(REAL_PANIC_FILES.exists(join(file, "card.txt"))).toBe(false);
      expect(REAL_PANIC_FILES.exists("bad\0name")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
