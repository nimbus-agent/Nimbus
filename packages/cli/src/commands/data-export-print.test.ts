import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { printDataExportResult } from "./data.ts";

describe("printDataExportResult (M7)", () => {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  beforeEach(() => {
    outLines.length = 0;
    errLines.length = 0;
    console.log = (...a: unknown[]) => {
      outLines.push(a.map(String).join(" "));
    };
    console.error = (...a: unknown[]) => {
      errLines.push(a.map(String).join(" "));
    };
  });
  afterEach(() => {
    console.log = origLog;
    console.error = origError;
  });

  test("M7 is printed to stderr when secrets were skipped", () => {
    printDataExportResult({
      outputPath: "/o.tar.gz",
      recoverySeed: "",
      recoverySeedGenerated: false,
      skippedUnreadable: ["github.pat", "openai.api_key"],
    });
    expect(errLines).toEqual([
      "warning: 2 secret(s) were left out of this export because this build cannot read them: github.pat, openai.api_key.",
      "Run nimbus doctor for the command that replaces each one, then export again.",
    ]);
    expect(outLines[0]).toBe("[ok] wrote bundle to /o.tar.gz");
    expect(outLines[1]).toStartWith("Not in the bundle: your settings.");
  });

  test("no M7 when nothing was skipped or the field is absent", () => {
    printDataExportResult({
      outputPath: "/o.tar.gz",
      recoverySeed: "",
      recoverySeedGenerated: false,
      skippedUnreadable: [],
    });
    // An older gateway's result has no field at all.
    printDataExportResult({
      outputPath: "/o.tar.gz",
      recoverySeed: "",
      recoverySeedGenerated: false,
    });
    expect(errLines).toEqual([]);
    expect(outLines.filter((l) => l.startsWith("[ok]"))).toHaveLength(2);
  });

  test("a generated recovery seed is still shown after the bundle line", () => {
    printDataExportResult({
      outputPath: "/o.tar.gz",
      recoverySeed: "alpha beta",
      recoverySeedGenerated: true,
      skippedUnreadable: ["github.pat"],
    });
    expect(outLines).toEqual([
      "[ok] wrote bundle to /o.tar.gz",
      expect.stringContaining("your settings"),
      "",
      "Recovery seed (store offline — shown only once):",
      "  alpha beta",
    ]);
    expect(errLines).toHaveLength(2);
  });
});
