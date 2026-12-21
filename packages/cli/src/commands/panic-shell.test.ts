import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  type PanicClient,
  type PanicIo,
  REAL_PANIC_FILES,
  runPanic,
  runPanicWithIo,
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
