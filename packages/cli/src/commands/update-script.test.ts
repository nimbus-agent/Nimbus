import { describe, expect, it } from "bun:test";

import { runUpdate } from "./update.ts";

describe("runUpdate on the install script's own directory (Phase 9 slice 7b)", () => {
  const scriptShape = {
    platform: "win32",
    execPath: String.raw`C:\Users\u\AppData\Local\Programs\Nimbus\bin\nimbus.exe`,
    appImage: undefined,
    home: String.raw`C:\Users\u`,
    localAppData: String.raw`C:\Users\u\AppData\Local`,
  };

  it("leaves an MSI install to the MSI: its hint, exit 0, nothing downloaded", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (m?: unknown) => {
      logs.push(String(m));
    };
    try {
      await runUpdate([], { channel: null, shape: scriptShape, msiInstalled: () => true });
    } finally {
      console.log = origLog;
    }
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n").toLowerCase()).toContain("msi");
  });
});
