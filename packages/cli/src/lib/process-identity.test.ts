import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isNimbusGatewayImage,
  lookupProcessImage,
  parsePsComm,
  parseTasklistCsv,
  readLinuxComm,
  truncateToCommBytes,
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
    expect(truncateToCommBytes("測試測試測試測試")).toBe("測試測試測");
    expect(isNimbusGatewayImage("測試測試測", "linux", "/opt/測試測試測試測試")).toBe(true);
    expect(isNimbusGatewayImage("測試測試測試測試", "linux", "/opt/測試測試測試測試")).toBe(false);
  });

  it("on Linux never ends the cut inside a multibyte character", () => {
    // "a" + four 3-byte characters is 13 bytes; the fifth would end at byte 16.
    expect(truncateToCommBytes("a測試測試測試")).toBe("a測試測試");
    // The kernel's cut leaves 2 bytes of 測, which readLinuxComm decodes as U+FFFD.
    expect(isNimbusGatewayImage("a測試測試\uFFFD", "linux", "/opt/a測試測試測試")).toBe(true);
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
