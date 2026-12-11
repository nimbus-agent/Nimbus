import { describe, expect, it } from "bun:test";

import { isNimbusGatewayImage, linuxCommOf } from "./process-identity.ts";

/**
 * How an observed process name is compared with the gateway's executables on each platform.
 * The lookups themselves are tested in `process-identity.test.ts`.
 */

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

  it("on macOS compares the base name case-insensitively (APFS default)", () => {
    expect(
      isNimbusGatewayImage("/Applications/Nimbus.app/Contents/MacOS/Nimbus-Gateway", "darwin"),
    ).toBe(true);
    expect(isNimbusGatewayImage("/usr/local/bin/nimbus-gateway測", "darwin")).toBe(false);
  });

  it("on Linux compares comm raw: a backslash or a slash is part of the name", () => {
    // comm is the kernel's basename (split on "/" only); a name may contain "\".
    expect(isNimbusGatewayImage("x\\bun", "linux")).toBe(false);
    expect(isNimbusGatewayImage("x\\nimbus-gateway", "linux")).toBe(false);
    expect(isNimbusGatewayImage("/usr/bin/bun", "linux")).toBe(false);
  });

  it("on Linux takes the override's base name on '/' only", () => {
    expect(isNimbusGatewayImage("my\\gw", "linux", "/opt/my\\gw")).toBe(true);
    expect(isNimbusGatewayImage("gw", "linux", "/opt/my\\gw")).toBe(false);
  });

  it("on Linux keeps whitespace: no trim on either side", () => {
    expect(isNimbusGatewayImage(" bun", "linux")).toBe(false);
    expect(isNimbusGatewayImage("bun ", "linux")).toBe(false);
    // The 15-byte cut of "abcdefghijklmn gateway" ends in the space.
    expect(isNimbusGatewayImage("abcdefghijklmn ", "linux", "/tmp/abcdefghijklmn gateway")).toBe(
      true,
    );
  });

  it("on macOS splits on '/' only, and a trailing .exe is part of the name", () => {
    expect(isNimbusGatewayImage("/opt/x\\bun", "darwin")).toBe(false);
    expect(isNimbusGatewayImage("/opt/bun.exe", "darwin")).toBe(false);
    expect(isNimbusGatewayImage("/opt/My-GW", "darwin", "/somewhere\\x/my-gw")).toBe(true);
  });

  it("on Windows and macOS folds case per character, never into a different letter", () => {
    // JS lower-cases the Kelvin sign (U+212A) to "k"; NTFS and APFS keep it a different name.
    expect(isNimbusGatewayImage("\u212Aw.exe", "win32", "D:\\kw.exe")).toBe(false);
    expect(isNimbusGatewayImage("/opt/\u212Aw", "darwin", "/opt/kw")).toBe(false);
    // ß upper-cases to two letters and ı to a different letter: both stay as they are.
    expect(isNimbusGatewayImage("/opt/SSw", "darwin", "/opt/ßw")).toBe(false);
    expect(isNimbusGatewayImage("Iw.exe", "win32", "D:\\ıw.exe")).toBe(false);
    expect(isNimbusGatewayImage("/opt/ßW", "darwin", "/opt/ßw")).toBe(true);
    // An override that names a directory (empty base name) matches nothing.
    expect(isNimbusGatewayImage("x", "linux", "/opt/")).toBe(false);
    expect(isNimbusGatewayImage("x", "darwin", "/opt/")).toBe(false);
    // An ordinary case difference still matches.
    expect(isNimbusGatewayImage("KW.EXE", "win32", "D:\\kw.exe")).toBe(true);
    expect(isNimbusGatewayImage("/opt/KW", "darwin", "/opt/kw")).toBe(true);
  });

  it("on Windows splits on both separators and ignores case and .exe", () => {
    expect(isNimbusGatewayImage("C:/tools/Bun.EXE", "win32")).toBe(true);
    expect(isNimbusGatewayImage("NIMBUS-GATEWAY", "win32")).toBe(true);
  });

  it("compares a long override name the way Linux truncates comm (15 bytes)", () => {
    expect(
      isNimbusGatewayImage("custom-nimbus-g", "linux", "/opt/custom-nimbus-gateway-build"),
    ).toBe(true);
  });
});

describe("isNimbusGatewayImage (non-Linux edge cases)", () => {
  it("refuses an empty image or a bare directory path on Windows and macOS", () => {
    expect(isNimbusGatewayImage("", "win32")).toBe(false);
    expect(isNimbusGatewayImage(String.raw`C:\Program Files\Nimbus\\`, "win32")).toBe(false);
    expect(isNimbusGatewayImage("/usr/local/bin/", "darwin")).toBe(false);
  });

  it("accepts the override's base name on macOS and ignores a blank override", () => {
    expect(isNimbusGatewayImage("/opt/My-GW", "darwin", "/somewhere/my-gw")).toBe(true);
    expect(isNimbusGatewayImage("my-gw", "darwin", "   ")).toBe(false);
    expect(isNimbusGatewayImage("my-gw", "linux", "")).toBe(false);
  });
});
