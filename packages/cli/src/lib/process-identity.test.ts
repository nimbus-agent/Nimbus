import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isNimbusGatewayImage,
  linuxCommOf,
  lookupProcessImage,
  parsePsComm,
  parseTasklistCsv,
  readLinuxComm,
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

  it("is unknown on any other exit", () => {
    expect(parsePsComm("", 2).status).toBe("unknown");
    expect(parsePsComm("", 0).status).toBe("unknown");
  });
});

describe("isNimbusGatewayImage", () => {
  it("accepts the compiled gateway on every platform", () => {
    expect(isNimbusGatewayImage("nimbus-gateway.exe", "win32")).toBe(true);
    expect(isNimbusGatewayImage("NIMBUS-GATEWAY.EXE", "win32")).toBe(true);
    expect(isNimbusGatewayImage("nimbus-gateway", "linux")).toBe(true);
    expect(isNimbusGatewayImage("/usr/local/bin/nimbus-gateway", "darwin")).toBe(true);
    expect(
      isNimbusGatewayImage(String.raw`C:\Program Files\Nimbus\nimbus-gateway.exe`, "win32"),
    ).toBe(true);
  });

  it("accepts bun, which runs the gateway from source or dist/nimbus-gateway.js", () => {
    expect(isNimbusGatewayImage("bun.exe", "win32")).toBe(true);
    expect(isNimbusGatewayImage("bun", "linux")).toBe(true);
  });

  it("refuses an unrelated process, including the nimbus CLI itself", () => {
    expect(isNimbusGatewayImage("chrome.exe", "win32")).toBe(false);
    expect(isNimbusGatewayImage("nimbus.exe", "win32")).toBe(false);
    expect(isNimbusGatewayImage("nimbus-gateway-helper", "linux")).toBe(false);
    expect(isNimbusGatewayImage("", "linux")).toBe(false);
  });

  it("accepts the base name of NIMBUS_GATEWAY_EXECUTABLE when one is set", () => {
    expect(isNimbusGatewayImage("my-gw.exe", "win32", String.raw`D:\tools\my-gw.exe`)).toBe(true);
    expect(isNimbusGatewayImage("my-gw.exe", "win32")).toBe(false);
  });

  it("on Linux compares comm with the full base name, .exe kept, cut to 15 bytes", () => {
    // comm of /opt/abcdefghijklm.exe is "abcdefghijklm.e"; stripping .exe first gives a mismatch.
    expect(isNimbusGatewayImage("abcdefghijklm.e", "linux", "/opt/abcdefghijklm.exe")).toBe(true);
    expect(isNimbusGatewayImage("abcdefghijklm", "linux", "/opt/abcdefghijklm.exe")).toBe(false);
    // Windows keeps ignoring a trailing .exe.
    expect(isNimbusGatewayImage("abcdefghijklm.exe", "win32", "D:\\abcdefghijklm.exe")).toBe(true);
  });

  it("on Linux cuts a multibyte name at 15 UTF-8 bytes, not 15 characters", () => {
    // 測 and 試 are 3 bytes each: 15 bytes is five characters.
    expect(linuxCommOf("測試測試測試測試")).toBe("測試測試測");
    expect(isNimbusGatewayImage("測試測試測", "linux", "/opt/測試測試測試測試")).toBe(true);
    expect(isNimbusGatewayImage("測試測試測試測試", "linux", "/opt/測試測試測試測試")).toBe(false);
  });

  it("on Linux a cut inside a multibyte character decodes to U+FFFD on both sides", () => {
    // "a" + four 3-byte characters is 13 bytes; the kernel keeps 2 bytes of the fifth.
    expect(linuxCommOf("a測試測試測試")).toBe("a測試測試�");
    expect(isNimbusGatewayImage("a測試測試�", "linux", "/opt/a測試測試測試")).toBe(true);
  });

  it("on Linux a foreign name sharing the prefix, ending in a partial character, does not match", () => {
    // nimbus-gateway is 14 bytes; the kernel keeps 1 byte of 測, decoded as U+FFFD.
    expect(linuxCommOf("nimbus-gateway測")).toBe("nimbus-gateway�");
    expect(isNimbusGatewayImage("nimbus-gateway�", "linux")).toBe(false);
  });

  it("on Linux cuts the original name and compares case-sensitively", () => {
    // İ is 2 bytes and lower-cases to 3 ("i̇"): lower-casing first would cut a different name.
    expect(isNimbusGatewayImage("İabcdefghijklm", "linux", "/opt/İabcdefghijklm")).toBe(true);
    expect(isNimbusGatewayImage("NIMBUS-GATEWAY", "linux")).toBe(false);
    expect(isNimbusGatewayImage("Bun", "linux")).toBe(false);
  });

  it("on macOS compares the base name case-insensitively (APFS default), .exe ignored", () => {
    expect(
      isNimbusGatewayImage("/Applications/Nimbus.app/Contents/MacOS/Nimbus-Gateway", "darwin"),
    ).toBe(true);
    expect(isNimbusGatewayImage("/usr/local/bin/nimbus-gateway測", "darwin")).toBe(false);
  });

  it("compares a long override name the way Linux truncates comm (15 bytes)", () => {
    expect(
      isNimbusGatewayImage("custom-nimbus-g", "linux", "/opt/custom-nimbus-gateway-build"),
    ).toBe(true);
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

  it("is unknown when comm cannot be read for another reason", async () => {
    // A directory where the file should be: EISDIR, not ENOENT.
    mkdirSync(join(procRoot, "80", "comm"), { recursive: true });
    expect((await readLinuxComm(80, procRoot)).status).toBe("unknown");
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
