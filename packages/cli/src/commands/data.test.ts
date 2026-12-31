import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

import type { SecretInputIo } from "../lib/secret-input.ts";

const dataMod = await import("./data.ts");
const { runData } = dataMod;

/** A terminal that types `typed` in order, or a pipe carrying `piped`. Counts what it was asked. */
function fakeIo(opts: {
  typed?: ReadonlyArray<string | undefined>;
  piped?: string;
}): SecretInputIo & {
  readonly asked: string[];
} {
  const asked: string[] = [];
  const typed = [...(opts.typed ?? [])];
  return {
    asked,
    stdinIsTty: opts.piped === undefined,
    scriptConsentSource: undefined,
    readHidden: async (message) => {
      asked.push(message);
      return typed.shift();
    },
    readStdin: async () => opts.piped ?? "",
  };
}

function exportFixture() {
  const ipc = createMockIpcClient([
    { outputPath: EXPORT_OUT, recoverySeed: "", recoverySeedGenerated: false },
  ]);
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
  });
  return ipc;
}

const TMP_ROOT = mkdtempSync(join(tmpdir(), "nimbus-data-test-"));
const EXPORT_X = join(TMP_ROOT, "x.tar.gz");
const EXPORT_OUT = join(TMP_ROOT, "out.tar.gz");
const EXPORT_O = join(TMP_ROOT, "o.tar.gz");
const IMPORT_BUNDLE = join(TMP_ROOT, "bundle.tar.gz");
const IMPORT_B = join(TMP_ROOT, "b.tar.gz");

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runData (dispatcher)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("is callable", () => {
    expect(typeof runData).toBe("function");
  });

  it("throws on unknown subcommand", async () => {
    await expect(runData(["unknown"])).rejects.toThrow("Usage: nimbus data");
  });

  it("throws when gateway is not running (export)", async () => {
    setFixture({});
    await expect(runData(["export", "--output", EXPORT_X, "--passphrase", "pw"])).rejects.toThrow(
      "Gateway is not running. Start with: nimbus start",
    );
  });
});

describe("runData export", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("rejects when --output is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runData(["export", "--passphrase", "pw"])).rejects.toThrow(
      "Usage: nimbus data export",
    );
  });

  it("rejects --passphrase with no value after it", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runData(["export", "--output", EXPORT_X, "--passphrase"])).rejects.toThrow(
      "Usage: nimbus data export",
    );
    await expect(
      runData(["export", "--output", EXPORT_X, "--passphrase", "--yes"]),
    ).rejects.toThrow("Usage: nimbus data export");
  });

  it("takes a passphrase that starts with two dashes, unless it is one of the command's flags", async () => {
    const ipc = exportFixture();
    await runData(["export", "--output", EXPORT_OUT, "--passphrase", "--archive-secret", "--yes"]);
    expect(ipc.calls[0]).toEqual({
      method: "data.export",
      params: { output: EXPORT_OUT, passphrase: "--archive-secret", includeIndex: true },
    });
    for (const flag of ["--no-index", "--output", "--passphrase"]) {
      await expect(runData(["export", "--output", EXPORT_X, "--passphrase", flag])).rejects.toThrow(
        "Usage: nimbus data export",
      );
    }
  });

  it("asks for the passphrase twice at a terminal when --passphrase is left out", async () => {
    const ipc = exportFixture();
    const io = fakeIo({ typed: ["long passphrase", "long passphrase"] });
    await runData(["export", "--output", EXPORT_OUT, "--yes"], io);
    expect(io.asked).toEqual([
      "Passphrase for the archive (input is hidden)",
      "Type the passphrase again",
    ]);
    expect(ipc.calls[0]).toEqual({
      method: "data.export",
      params: { output: EXPORT_OUT, passphrase: "long passphrase", includeIndex: true },
    });
    // Nothing typed is echoed, and nothing warns: the value never was on the command line.
    expect(out.stdout + out.stderr).not.toContain("long passphrase");
    expect(out.stderr).not.toContain("shell history");
  });

  it("writes nothing when the two typed passphrases differ, the prompt is cancelled or it is blank", async () => {
    const cases: Array<[ReadonlyArray<string | undefined>, string]> = [
      [["one passphrase", "another one"], "The two passphrases differ; nothing was written."],
      [[undefined], "Cancelled; nothing was written."],
      [["one passphrase", undefined], "Cancelled; nothing was written."],
      [["   "], "The passphrase is blank; nothing was written."],
    ];
    for (const [typed, message] of cases) {
      const ipc = exportFixture();
      await expect(
        runData(["export", "--output", EXPORT_OUT, "--yes"], fakeIo({ typed })),
      ).rejects.toThrow(message);
      expect(ipc.calls).toEqual([]);
    }
  });

  it("reads a piped passphrase from stdin when the approval is scripted", async () => {
    const ipc = exportFixture();
    const io = fakeIo({ piped: "piped passphrase\r\n" });
    await runData(["export", "--output", EXPORT_OUT, "--yes"], io);
    expect(io.asked).toEqual([]);
    expect(ipc.calls[0]).toEqual({
      method: "data.export",
      params: { output: EXPORT_OUT, passphrase: "piped passphrase", includeIndex: true },
    });
  });

  it("refuses a piped passphrase before reading it when nothing can answer the approval", async () => {
    const ipc = exportFixture();
    const io = fakeIo({ piped: "piped passphrase\n" });
    let read = false;
    const watched: SecretInputIo = {
      ...io,
      readStdin: async () => {
        read = true;
        return "piped passphrase\n";
      },
    };
    await expect(runData(["export", "--output", EXPORT_OUT], watched)).rejects.toThrow(
      "With the passphrase piped on stdin, the approval cannot be answered at this terminal; add --yes (or --script-consent-source), or run it at a terminal. Nothing was written.",
    );
    expect(read).toBe(false);
    expect(ipc.calls).toEqual([]);
  });

  it("still takes --passphrase, and warns that it stays in shell history without quoting it", async () => {
    const ipc = exportFixture();
    const io = fakeIo({ typed: [] });
    await runData(["export", "--output", EXPORT_OUT, "--passphrase", "argv-secret", "--yes"], io);
    expect(io.asked).toEqual([]);
    expect(ipc.calls[0]).toEqual({
      method: "data.export",
      params: { output: EXPORT_OUT, passphrase: "argv-secret", includeIndex: true },
    });
    expect(out.stderr).toContain(
      "Warning: a passphrase given on the command line is kept in shell history and shown in the process list.",
    );
    expect(out.stdout + out.stderr).not.toContain("argv-secret");
  });

  it("calls data.export and prints output path when invoked successfully", async () => {
    const ipc = createMockIpcClient([
      { outputPath: EXPORT_OUT, recoverySeed: "", recoverySeedGenerated: false },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["export", "--output", EXPORT_OUT, "--passphrase", "pw", "--yes"]);
    expect(ipc.calls[0]).toEqual({
      method: "data.export",
      params: { output: EXPORT_OUT, passphrase: "pw", includeIndex: true },
    });
    expect(out.stdout).toContain(`[ok] wrote bundle to ${EXPORT_OUT}`);
  });

  // v12.7.3 smoke pass: `%USERPROFILE%\Documents\…` from PowerShell is a relative path, and the
  // gateway wrote it inside its own working folder. The CLI resolves against ITS folder.
  it("sends absolute paths for a relative export output and import bundle, and says when the index restore is pending", async () => {
    const ipc = createMockIpcClient([
      { outputPath: "x", recoverySeed: "", recoverySeedGenerated: false },
      { credentialsRestored: 1, oauthEntriesFlagged: 0, indexRestorePending: true },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["export", "--output", "rel/out.tar.gz", "--passphrase", "pw", "--yes"]);
    await runData(["import", "rel/in.tar.gz", "--passphrase", "pw", "--yes"]);
    expect(ipc.calls[0]?.params).toMatchObject({ output: resolve("rel/out.tar.gz") });
    expect(ipc.calls[1]?.params).toMatchObject({ bundlePath: resolve("rel/in.tar.gz") });
    expect(out.stdout).toContain("replaces the current one when the gateway next starts");
  });

  it("respects --no-index and reveals the recovery seed when one was generated", async () => {
    const ipc = createMockIpcClient([
      {
        outputPath: EXPORT_O,
        recoverySeed: "abandon abandon ability",
        recoverySeedGenerated: true,
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["export", "--output", EXPORT_O, "--passphrase", "pw", "--no-index", "--yes"]);
    const params = ipc.calls[0]?.params as { includeIndex: boolean };
    expect(params.includeIndex).toBe(false);
    expect(out.stdout).toContain("Recovery seed");
    expect(out.stdout).toContain("abandon abandon ability");
  });
});

describe("a data command whose approval is declined", () => {
  let out: ReturnType<typeof captureOutput>;
  beforeEach(() => {
    out = captureOutput();
  });
  afterEach(() => {
    out.restore();
  });

  const preview = { preflight: { itemsToDelete: 1, vaultEntriesToDelete: 0 }, deleted: false };
  it.each([
    ["export", ["export", "--output", EXPORT_OUT, "--passphrase", "pw", "--yes"], []],
    ["import", ["import", IMPORT_BUNDLE, "--passphrase", "pw", "--yes"], []],
    ["deletion", ["delete", "--service", "linear", "--yes"], [preview]],
  ] as const)("fails and says so: %s", async (what, args, before) => {
    const ipc = createMockIpcClient([...before, { status: "rejected", reason: "owner said no" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await expect(runData([...args])).rejects.toThrow(`The ${what} was not approved: owner said no`);
    expect(out.stdout).not.toContain("[ok]");
    expect(out.stdout).not.toContain("undefined");
  });
});

describe("runData import", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("rejects when the bundle path is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runData(["import"])).rejects.toThrow("Usage: nimbus data import");
  });

  it("asks for the passphrase once when neither --passphrase nor --recovery-seed is given", async () => {
    const ipc = createMockIpcClient([{ credentialsRestored: 2, oauthEntriesFlagged: 0 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    const io = fakeIo({ typed: ["long passphrase"] });
    await runData(["import", IMPORT_BUNDLE, "--yes"], io);
    expect(io.asked).toEqual(["Passphrase for the archive (input is hidden)"]);
    expect(ipc.calls[0]).toEqual({
      method: "data.import",
      params: { bundlePath: IMPORT_BUNDLE, passphrase: "long passphrase", recoverySeed: undefined },
    });
  });

  it("rejects --recovery-seed with no value before anything is asked or read", async () => {
    const ipc = createMockIpcClient([]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    for (const args of [
      ["import", IMPORT_BUNDLE, "--yes", "--recovery-seed"],
      ["import", IMPORT_BUNDLE, "--recovery-seed", "--yes"],
    ]) {
      const io = fakeIo({ typed: ["long passphrase"] });
      await expect(runData(args, io)).rejects.toThrow("Usage: nimbus data import");
      expect(io.asked).toEqual([]);
    }
    expect(ipc.calls).toEqual([]);
  });

  it("asks nobody for a passphrase when the recovery seed is given", async () => {
    const ipc = createMockIpcClient([{ credentialsRestored: 2, oauthEntriesFlagged: 0 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    // A pipe with no scripted approval: with a passphrase to read this would be refused.
    const io = fakeIo({ piped: "" });
    await runData(["import", IMPORT_BUNDLE, "--recovery-seed", "a b c"], io);
    expect(io.asked).toEqual([]);
    expect(ipc.calls[0]).toEqual({
      method: "data.import",
      params: { bundlePath: IMPORT_BUNDLE, passphrase: undefined, recoverySeed: "a b c" },
    });
  });

  it("restores nothing when the import prompt is cancelled, or a pipe has no scripted approval", async () => {
    const ipc = createMockIpcClient([]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await expect(
      runData(["import", IMPORT_BUNDLE, "--yes"], fakeIo({ typed: [undefined] })),
    ).rejects.toThrow("Cancelled; nothing was restored.");
    await expect(runData(["import", IMPORT_BUNDLE], fakeIo({ piped: "pw\n" }))).rejects.toThrow(
      "Nothing was restored.",
    );
    expect(ipc.calls).toEqual([]);
  });

  it("calls data.import with passphrase and prints credential count", async () => {
    const ipc = createMockIpcClient([{ credentialsRestored: 5, oauthEntriesFlagged: 0 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["import", IMPORT_BUNDLE, "--passphrase", "pw", "--yes"]);
    expect(ipc.calls[0]?.method).toBe("data.import");
    expect(out.stdout).toContain("[ok] restored 5 credentials");
    expect(out.stdout).toContain("Settings are not part of a bundle: copy nimbus.toml");
  });

  it("prints the warn line when oauthEntriesFlagged > 0", async () => {
    const ipc = createMockIpcClient([{ credentialsRestored: 1, oauthEntriesFlagged: 2 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["import", IMPORT_B, "--passphrase", "pw", "--yes"]);
    expect(out.stdout).toContain("[warn]");
    expect(out.stdout).toContain("OAuth entries may require re-auth");
  });
});

describe("runData delete", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("rejects when --service is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runData(["delete"])).rejects.toThrow("Usage: nimbus data delete");
  });

  it("dry-run path prints preflight counts and does NOT call delete a second time", async () => {
    const ipc = createMockIpcClient([
      {
        preflight: {
          itemsToDelete: 42,
          itemHistoryRowsToDelete: 7,
          peopleToDelete: 5,
          vaultEntriesToDelete: 3,
        },
        deleted: false,
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["delete", "--service", "github", "--dry-run"]);
    expect(ipc.calls).toHaveLength(1);
    expect(ipc.calls[0]).toEqual({
      method: "data.delete",
      params: { service: "github", dryRun: true },
    });
    expect(out.stdout).toContain("Service: github");
    expect(out.stdout).toContain("Items to delete: 42");
    expect(out.stdout).toContain("Item history rows to delete: 7");
    expect(out.stdout).toContain("Records of people to delete: 5");
    expect(out.stdout).toContain("Vault entries to delete: 3");
  });

  it("the preview names no people when none go, or an older gateway does not say", async () => {
    for (const people of [{ peopleToDelete: 0 }, {}]) {
      const preflight = { itemsToDelete: 1, vaultEntriesToDelete: 0, ...people };
      const ipc = createMockIpcClient([{ preflight, deleted: false }]);
      setFixture({
        gatewayState: { socketPath: FAKE_SOCKET_PATH },
        ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
      });
      await runData(["delete", "--service", "github", "--dry-run"]);
    }
    expect(out.stdout).toContain("Items to delete: 1");
    expect(out.stdout).not.toContain("people");
  });

  it("names the records, briefs and blame lines that would go too", async () => {
    const ipc = createMockIpcClient([
      {
        preflight: {
          itemsToDelete: 1,
          incidentRecordsToDelete: 4,
          pushedBriefsToDelete: 5,
          blameLinesToDelete: 6,
          vaultEntriesToDelete: 0,
        },
        deleted: false,
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["delete", "--service", "github", "--dry-run"]);
    expect(out.stdout).toContain("Incident records to delete: 4");
    expect(out.stdout).toContain("Pushed briefs to delete: 5");
    expect(out.stdout).toContain("Blame lines to delete: 6");
  });

  it("does not report success when the gateway says nothing was deleted", async () => {
    const ipc = createMockIpcClient([
      { preflight: { itemsToDelete: 1, vaultEntriesToDelete: 0 }, deleted: false },
      { deleted: false },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["delete", "--service", "linear", "--yes"]);
    expect(out.stdout).toContain("[fail] deletion did not run");
    expect(out.stdout).not.toContain("[ok]");
  });

  it("non-dry-run path issues two data.delete calls when --yes is given", async () => {
    const ipc = createMockIpcClient([
      {
        preflight: { itemsToDelete: 1, vaultEntriesToDelete: 0 },
        deleted: false,
      },
      { deleted: true },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runData(["delete", "--service", "linear", "--yes"]);
    expect(ipc.calls).toHaveLength(2);
    expect(ipc.calls[1]).toEqual({
      method: "data.delete",
      params: { service: "linear", dryRun: false },
    });
    expect(out.stdout).toContain("[ok] deletion complete");
  });
});
