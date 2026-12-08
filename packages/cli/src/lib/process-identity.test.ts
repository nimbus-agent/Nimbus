import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type HiddenProcess,
  isNimbusGatewayImage,
  lookupProcessImage,
  lookupProcessImageOn,
  type ProcessLookupDeps,
  parsePsComm,
  parseTasklistCsv,
  readLinuxComm,
  runHidden,
  type SpawnHidden,
} from "./process-identity.ts";

describe("parseTasklistCsv", () => {
  it("reads the image name of the matching pid", () => {
    const out = `"nimbus-gateway.exe","4242","Console","1","88,060 K"\r\n`;
    expect(parseTasklistCsv(out, 0, 4242)).toEqual({
      status: "alive",
      image: "nimbus-gateway.exe",
    });
  });

  it("reports dead when tasklist ran and matched nothing (the INFO line)", () => {
    const out = "INFO: No tasks are running which match the specified criteria.\r\n";
    expect(parseTasklistCsv(out, 0, 4242)).toEqual({ status: "dead" });
  });

  it("does not take another pid's row as the answer", () => {
    const out = `"notepad.exe","42420","Console","1","1,000 K"\r\n`;
    expect(parseTasklistCsv(out, 0, 4242)).toEqual({ status: "dead" });
  });

  it("is unknown when tasklist failed", () => {
    expect(parseTasklistCsv("", 1, 4242).status).toBe("unknown");
  });
});

describe("parsePsComm", () => {
  it("reads a bare command name (Linux)", () => {
    expect(parsePsComm("nimbus-gateway\n", 0)).toEqual({
      status: "alive",
      image: "nimbus-gateway",
    });
  });

  it("reads a full executable path (macOS)", () => {
    expect(parsePsComm("/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway\n", 0)).toEqual({
      status: "alive",
      image: "/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway",
    });
  });

  it("reports dead on exit 1 with no output", () => {
    expect(parsePsComm("", 1)).toEqual({ status: "dead" });
  });

  it("strips only the one trailing newline, keeping a name's own whitespace", () => {
    expect(parsePsComm("/opt/bun \n", 0)).toEqual({ status: "alive", image: "/opt/bun " });
    expect(parsePsComm("/opt/bun", 0)).toEqual({ status: "alive", image: "/opt/bun" });
    expect(isNimbusGatewayImage("/opt/bun ", "darwin")).toBe(false);
  });

  it("is unknown on any other exit", () => {
    expect(parsePsComm("", 2).status).toBe("unknown");
    expect(parsePsComm("", 0).status).toBe("unknown");
  });
});

describe("readLinuxComm (against a fake /proc)", () => {
  const procRoot = mkdtempSync(join(tmpdir(), "nimbus-fake-proc-"));
  afterAll(() => {
    rmSync(procRoot, { recursive: true, force: true });
  });

  it("reads the comm of a live pid", async () => {
    mkdirSync(join(procRoot, "77"));
    writeFileSync(join(procRoot, "77", "comm"), "nimbus-gateway\n");
    expect(await readLinuxComm(77, procRoot)).toEqual({ status: "alive", image: "nimbus-gateway" });
  });

  it("reports a missing /proc/<pid> as dead", async () => {
    expect(await readLinuxComm(78, procRoot)).toEqual({ status: "dead" });
  });

  it("is unknown for an empty comm", async () => {
    mkdirSync(join(procRoot, "79"));
    writeFileSync(join(procRoot, "79", "comm"), "\n");
    expect((await readLinuxComm(79, procRoot)).status).toBe("unknown");
  });

  it("matches what the kernel keeps, decoded by readLinuxComm, for a multibyte override", async () => {
    const cut = (name: string): Buffer => Buffer.from(name, "utf8").subarray(0, 15);
    mkdirSync(join(procRoot, "81"));
    writeFileSync(
      join(procRoot, "81", "comm"),
      Buffer.concat([cut("a測試測試測試"), Buffer.from("\n")]),
    );
    mkdirSync(join(procRoot, "82"));
    writeFileSync(
      join(procRoot, "82", "comm"),
      Buffer.concat([cut("nimbus-gateway測"), Buffer.from("\n")]),
    );
    const own = await readLinuxComm(81, procRoot);
    const foreign = await readLinuxComm(82, procRoot);
    expect(
      own.status === "alive" && isNimbusGatewayImage(own.image, "linux", "/opt/a測試測試測試"),
    ).toBe(true);
    expect(foreign.status === "alive" && isNimbusGatewayImage(foreign.image, "linux")).toBe(false);
  });

  it("strips only the one trailing newline, so boundary whitespace round-trips", async () => {
    // The kernel keeps "abcdefghijklmn " (15 bytes, ending in a space) plus "\n".
    const name = "/tmp/abcdefghijklmn gateway";
    mkdirSync(join(procRoot, "83"));
    writeFileSync(
      join(procRoot, "83", "comm"),
      Buffer.concat([
        Buffer.from("abcdefghijklmn gateway", "utf8").subarray(0, 15),
        Buffer.from("\n"),
      ]),
    );
    const got = await readLinuxComm(83, procRoot);
    expect(got).toEqual({ status: "alive", image: "abcdefghijklmn " });
    expect(got.status === "alive" && isNimbusGatewayImage(got.image, "linux", name)).toBe(true);
    // Leading whitespace and a second newline are kept too.
    mkdirSync(join(procRoot, "84"));
    writeFileSync(join(procRoot, "84", "comm"), " bun\n\n");
    expect(await readLinuxComm(84, procRoot)).toEqual({ status: "alive", image: " bun\n" });
  });

  it("is unknown when comm cannot be read for another reason", async () => {
    // A directory where the file should be: EISDIR, not ENOENT.
    mkdirSync(join(procRoot, "80", "comm"), { recursive: true });
    expect((await readLinuxComm(80, procRoot)).status).toBe("unknown");
  });
});

/** A pid no OS hands out (above every default pid_max); never signalled, only looked up. */
const IMPOSSIBLE_PID = 2147483640;

function fakeProcess(
  stdout: string,
  code: number,
  signalCode: string | null = null,
): HiddenProcess {
  return { stdout: new Response(stdout).body, exited: Promise.resolve(code), signalCode };
}

describe("runHidden (spawn injected)", () => {
  it("returns stdout and the exit code, spawning hidden with a timeout", async () => {
    const seen: { argv: string[]; windowsHide: boolean; timeout: number }[] = [];
    const spawn: SpawnHidden = (argv, options) => {
      seen.push({ argv, windowsHide: options.windowsHide, timeout: options.timeout });
      return fakeProcess("hello\n", 3);
    };
    expect(await runHidden(["tasklist", "/NH"], spawn)).toEqual({ stdout: "hello\n", code: 3 });
    expect(seen).toEqual([{ argv: ["tasklist", "/NH"], windowsHide: true, timeout: 5_000 }]);
  });

  it("reports a lookup the timeout stopped (signalCode set) as a string", async () => {
    const r = await runHidden(["ps"], () => fakeProcess("", 0, "SIGTERM"));
    expect(r).toBe("ps was stopped (SIGTERM)");
  });

  it("names the command generically when argv is empty", async () => {
    expect(await runHidden([], () => fakeProcess("", 0, "SIGKILL"))).toBe(
      "lookup was stopped (SIGKILL)",
    );
    const thrown = await runHidden([], () => {
      throw new Error("ENOENT");
    });
    expect(thrown).toBe("lookup could not be started: ENOENT");
  });

  it("reports a spawn that throws, Error or not, as a string", async () => {
    const asError = await runHidden(["tasklist"], () => {
      throw new Error("spawn tasklist ENOENT");
    });
    expect(asError).toBe("tasklist could not be started: spawn tasklist ENOENT");
    const asString = await runHidden(["ps"], () => {
      throw "no ps";
    });
    expect(asString).toBe("ps could not be started: no ps");
  });

  it("runs a real harmless command through the default Bun.spawn", async () => {
    const r = await runHidden([process.execPath, "--version"]);
    expect(typeof r).toBe("object");
    if (typeof r === "object") {
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).not.toBe("");
    }
  });
});

describe("readLinuxComm (reader injected)", () => {
  it("reports ESRCH as dead (the pid exited mid-read)", async () => {
    const read = async (): Promise<string> => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    };
    expect(await readLinuxComm(IMPOSSIBLE_PID, "/proc", read)).toEqual({ status: "dead" });
  });

  it("is unknown, naming the error, when the failure carries no code", async () => {
    const read = async (): Promise<string> => {
      throw new Error("no code here");
    };
    const r = await readLinuxComm(IMPOSSIBLE_PID, "/proc", read);
    expect(r).toEqual({ status: "unknown", detail: "reading comm failed: Error: no code here" });
  });

  it("reads from <procRoot>/<pid>/comm", async () => {
    const paths: string[] = [];
    const read = async (path: string): Promise<string> => {
      paths.push(path);
      return "bun\n";
    };
    expect(await readLinuxComm(IMPOSSIBLE_PID, "/fake-proc", read)).toEqual({
      status: "alive",
      image: "bun",
    });
    expect(paths).toEqual([join("/fake-proc", String(IMPOSSIBLE_PID), "comm")]);
  });
});

describe("lookupProcessImageOn (each platform's arm on every OS)", () => {
  type Call = string[];
  function deps(
    platform: NodeJS.Platform,
    answer: { stdout: string; code: number } | string,
    calls: Call[] = [],
  ): ProcessLookupDeps {
    return {
      platform,
      run: async (argv) => {
        calls.push(argv);
        return answer;
      },
      readComm: async () => {
        throw new Error("readComm must not run off Linux");
      },
    };
  }

  it("Windows: runs tasklist filtered by the pid and parses its CSV", async () => {
    const calls: Call[] = [];
    const csv = `"nimbus-gateway.exe","${String(IMPOSSIBLE_PID)}","Console","1","88,060 K"\r\n`;
    const r = await lookupProcessImageOn(
      IMPOSSIBLE_PID,
      deps("win32", { stdout: csv, code: 0 }, calls),
    );
    expect(r).toEqual({ status: "alive", image: "nimbus-gateway.exe" });
    expect(calls).toEqual([
      ["tasklist", "/FI", `PID eq ${String(IMPOSSIBLE_PID)}`, "/FO", "CSV", "/NH"],
    ]);
  });

  it("Windows: the INFO line for a missing pid is dead", async () => {
    const info = "INFO: No tasks are running which match the specified criteria.\r\n";
    const r = await lookupProcessImageOn(IMPOSSIBLE_PID, deps("win32", { stdout: info, code: 0 }));
    expect(r).toEqual({ status: "dead" });
  });

  it("Windows: malformed output is dead only on a clean exit, unknown otherwise", async () => {
    const garbage = "this is not csv\r\n,,,\r\n";
    expect(
      await lookupProcessImageOn(IMPOSSIBLE_PID, deps("win32", { stdout: garbage, code: 0 })),
    ).toEqual({ status: "dead" });
    expect(
      (await lookupProcessImageOn(IMPOSSIBLE_PID, deps("win32", { stdout: garbage, code: 1 })))
        .status,
    ).toBe("unknown");
  });

  it("Windows: a timed-out or unstartable tasklist is unknown, with the reason", async () => {
    const r = await lookupProcessImageOn(
      IMPOSSIBLE_PID,
      deps("win32", "tasklist was stopped (SIGTERM)"),
    );
    expect(r).toEqual({ status: "unknown", detail: "tasklist was stopped (SIGTERM)" });
  });

  it("macOS: runs ps for the pid's comm and reads the full path", async () => {
    const calls: Call[] = [];
    const r = await lookupProcessImageOn(
      IMPOSSIBLE_PID,
      deps(
        "darwin",
        { stdout: "/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway\n", code: 0 },
        calls,
      ),
    );
    expect(r).toEqual({
      status: "alive",
      image: "/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway",
    });
    expect(calls).toEqual([["ps", "-p", String(IMPOSSIBLE_PID), "-o", "comm="]]);
  });

  it("macOS: a missing pid (exit 1, no output) is dead; anything else unknown", async () => {
    expect(
      await lookupProcessImageOn(IMPOSSIBLE_PID, deps("darwin", { stdout: "", code: 1 })),
    ).toEqual({
      status: "dead",
    });
    expect(
      (await lookupProcessImageOn(IMPOSSIBLE_PID, deps("darwin", { stdout: "ps: bad\n", code: 1 })))
        .status,
    ).toBe("unknown");
  });

  it("macOS: a timed-out ps is unknown, with the reason", async () => {
    const r = await lookupProcessImageOn(
      IMPOSSIBLE_PID,
      deps("darwin", "ps was stopped (SIGTERM)"),
    );
    expect(r).toEqual({ status: "unknown", detail: "ps was stopped (SIGTERM)" });
  });

  it("Linux: reads comm and never runs a command", async () => {
    const calls: Call[] = [];
    const r = await lookupProcessImageOn(IMPOSSIBLE_PID, {
      platform: "linux",
      run: async (argv) => {
        calls.push(argv);
        return "must not run";
      },
      readComm: async (pid) => ({ status: "alive", image: `comm-of-${String(pid)}` }),
    });
    expect(r).toEqual({ status: "alive", image: `comm-of-${String(IMPOSSIBLE_PID)}` });
    expect(calls).toEqual([]);
  });

  it("refuses a non-pid before reaching any platform arm", async () => {
    const calls: Call[] = [];
    for (const pid of [0, -1, 1.5, Number.NaN, 2 ** 53]) {
      expect((await lookupProcessImageOn(pid, deps("win32", "x", calls))).status).toBe("unknown");
    }
    expect(calls).toEqual([]);
  });
});

describe("lookupProcessImage (real OS lookup)", () => {
  it("finds this test process and names it bun", async () => {
    const r = await lookupProcessImage(process.pid);
    expect(r.status).toBe("alive");
    if (r.status === "alive") {
      expect(isNimbusGatewayImage(r.image, process.platform)).toBe(true);
    }
  });

  it("reports an exited child as dead", async () => {
    const child = Bun.spawn([process.execPath, "--version"], {
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    await child.exited;
    const r = await lookupProcessImage(child.pid);
    expect(r.status).toBe("dead");
  });

  it("refuses a pid that is not a positive integer without asking the OS", async () => {
    expect((await lookupProcessImage(0)).status).toBe("unknown");
    expect((await lookupProcessImage(-1)).status).toBe("unknown");
    expect((await lookupProcessImage(1.5)).status).toBe("unknown");
  });
});
