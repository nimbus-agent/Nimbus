import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { createDeclaringMockIpcClient } from "../../test/helpers/mock-ipc-client-declaring.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import {
  runWorkflowCli,
  runWorkflowExport,
  runWorkflowImport,
  runWorkflowResume,
  runWorkflowSave,
  runWorkflowUnschedule,
  WORKFLOW_IMPORT_YES_REFUSAL,
} from "./testing/workflow.test-helpers.ts";

/** Yield a macrotask so every pending microtask chain (connect → call → handler) settles. */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("scheduling and resuming a workflow (Phase 10 SA4)", () => {
  let tmpDir: string;
  beforeEach(() => {
    out.reset();
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-wf-sched-"));
  });
  afterEach(() => {
    clearFixture();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const writeWorkflow = (): string => {
    const file = join(tmpDir, "w.json");
    writeFileSync(file, JSON.stringify({ name: "w", steps: [{ run: "x" }] }));
    return file;
  };

  it("save --schedule declares the cli kind first, then sends schedule and tz", async () => {
    const ipc = createDeclaringMockIpcClient([{ id: "1", scheduled: true }]);
    await runWorkflowSave(ipc.client, [
      "w",
      "--file",
      writeWorkflow(),
      "--schedule",
      "0 6 * * *",
      "--tz",
      "Europe/Berlin",
    ]);
    expect(ipc.allCalls.map((c) => c.method)).toEqual(["session.declareKind", "workflow.save"]);
    expect(ipc.calls[0]?.params).toMatchObject({
      schedule: "0 6 * * *",
      scheduleTz: "Europe/Berlin",
    });
  });

  it("save without --schedule declares nothing and sends no schedule", async () => {
    const ipc = createMockIpcClient([{ id: "1" }]);
    await runWorkflowSave(ipc.client, ["w", "--file", writeWorkflow()]);
    expect(ipc.calls.map((c) => c.method)).toEqual(["workflow.save"]);
    expect(ipc.calls[0]?.params).not.toHaveProperty("schedule");
  });

  it("--tz without --schedule is refused before any call", async () => {
    const ipc = createMockIpcClient([]);
    await expect(
      runWorkflowSave(ipc.client, ["w", "--file", writeWorkflow(), "--tz", "UTC"]),
    ).rejects.toThrow("--tz needs --schedule");
    expect(ipc.calls).toHaveLength(0);
  });

  it("unschedule calls workflow.unschedule and needs a name", async () => {
    const ipc = createMockIpcClient([{ ok: true }]);
    await runWorkflowUnschedule(ipc.client, [" w "]);
    expect(ipc.calls[0]).toEqual({ method: "workflow.unschedule", params: { name: "w" } });
    await expect(runWorkflowUnschedule(ipc.client, [])).rejects.toThrow("unschedule <name>");
  });

  it("resume declares the cli kind, sends the run id, and --discard when asked", async () => {
    const ipc = createDeclaringMockIpcClient([{ status: "done" }, {}, { status: "abandoned" }]);
    await runWorkflowResume(ipc.client, ["run-1"]);
    expect(ipc.allCalls.map((c) => c.method)).toEqual(["session.declareKind", "workflow.resume"]);
    expect(ipc.calls[0]).toEqual({ method: "workflow.resume", params: { runId: "run-1" } });
    await runWorkflowResume(ipc.client, ["--discard", "run-2"]);
    expect(ipc.calls[1]?.params).toEqual({ runId: "run-2", discard: true });
    await expect(runWorkflowResume(ipc.client, ["--discard"])).rejects.toThrow("resume <runId>");
  });

  it("resume gets the interactive budget through the dispatcher", async () => {
    const constructions: RecordedClientConstruction[] = [];
    const ipc = createDeclaringMockIpcClient([{ status: "done" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructions,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
        onNotification: ipc.client.onNotification,
      },
    });
    await runWorkflowCli(["resume", "run-1"]);
    expect(constructions[0]?.opts).toEqual({ requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS });
    await flush();
  });
});

describe("runWorkflowExport and runWorkflowImport (I59)", () => {
  const dirs: string[] = [];
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), "nimbus-wfi-"));
    dirs.push(d);
    return d;
  };
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const EXPORTED = {
    bundle: '{"body":{},"sig":{}}',
    fingerprint: "a".repeat(32),
    stepsSha256: "b".repeat(64),
    issuedAt: 1,
  };

  it("export declares the cli kind, sends name and author, writes the file and prints the fingerprint", async () => {
    const ipc = createDeclaringMockIpcClient([EXPORTED]);
    const file = join(tmp(), "w.nimbus-workflow.json");
    await runWorkflowExport(ipc.client, ["weekly", "--out", file, "--author", "lead"]);
    expect(ipc.allCalls.map((c) => c.method)).toEqual(["session.declareKind", "workflow.export"]);
    expect(ipc.calls[0]?.params).toEqual({ name: "weekly", author: "lead" });
    expect(readFileSync(file, "utf8")).toBe(EXPORTED.bundle);
    expect(out.stdout).toContain(`Signer fingerprint: ${EXPORTED.fingerprint}`);
  });

  it("export refuses to overwrite a file without --force and overwrites with it", async () => {
    const file = join(tmp(), "w.json");
    writeFileSync(file, "old");
    const first = createDeclaringMockIpcClient([EXPORTED]);
    await expect(runWorkflowExport(first.client, ["weekly", "--out", file])).rejects.toThrow(
      "already exists",
    );
    expect(readFileSync(file, "utf8")).toBe("old");
    const second = createDeclaringMockIpcClient([EXPORTED]);
    await runWorkflowExport(second.client, ["weekly", "--out", file, "--force"]);
    expect(readFileSync(file, "utf8")).toBe(EXPORTED.bundle);
  });

  it("export needs a name and --out", async () => {
    const ipc = createDeclaringMockIpcClient([]);
    await expect(runWorkflowExport(ipc.client, ["weekly"])).rejects.toThrow("workflow export");
    await expect(runWorkflowExport(ipc.client, ["--out", "x"])).rejects.toThrow("workflow export");
  });

  it("import declares the cli kind and sends the bundle with the flags", async () => {
    const file = join(tmp(), "b.json");
    writeFileSync(file, "BUNDLE-TEXT");
    const ipc = createDeclaringMockIpcClient([{ id: "w1", replaced: false }]);
    await runWorkflowImport(ipc.client, [
      file,
      "--replace",
      "--accept-signer-change",
      "--signer",
      "abcdef123456",
      "--schedule",
      "0 6 * * *",
      "--tz",
      "UTC",
    ]);
    expect(ipc.allCalls.map((c) => c.method)).toEqual(["session.declareKind", "workflow.import"]);
    expect(ipc.calls[0]?.params).toEqual({
      bundle: "BUNDLE-TEXT",
      replace: true,
      acceptSignerChange: true,
      signer: "abcdef123456",
      schedule: "0 6 * * *",
      scheduleTz: "UTC",
    });
    expect(out.stdout).toContain('"id": "w1"');
  });

  it("import sends nothing optional by default, and --dry-run prints the text", async () => {
    const file = join(tmp(), "b.json");
    writeFileSync(file, "B");
    const ipc = createDeclaringMockIpcClient([{ promptText: "Import the workflow" }]);
    await runWorkflowImport(ipc.client, [file, "--dry-run"]);
    expect(ipc.calls[0]?.params).toEqual({ bundle: "B", dryRun: true });
    expect(out.stdout).toContain("Import the workflow");
    expect(out.stdout).toContain("nothing was written");
  });

  it("import says so when there is no such file, and sends nothing", async () => {
    const file = join(tmp(), "no-such-bundle.json");
    const ipc = createMockIpcClient([]);
    await expect(runWorkflowImport(ipc.client, [file])).rejects.toThrow(
      `There is no workflow file at ${file}.`,
    );
    expect(ipc.calls).toEqual([]);
  });

  it("import refuses --yes and -y before any call, and --tz without --schedule", async () => {
    const file = join(tmp(), "b.json");
    writeFileSync(file, "B");
    const ipc = createDeclaringMockIpcClient([]);
    await expect(runWorkflowImport(ipc.client, [file, "--yes"])).rejects.toThrow(
      WORKFLOW_IMPORT_YES_REFUSAL,
    );
    await expect(runWorkflowImport(ipc.client, ["-y", file])).rejects.toThrow("cannot take --yes");
    await expect(runWorkflowImport(ipc.client, [file, "--tz", "UTC"])).rejects.toThrow(
      "--tz needs --schedule",
    );
    await expect(runWorkflowImport(ipc.client, [])).rejects.toThrow("workflow import");
    expect(ipc.allCalls).toHaveLength(0);
  });

  it("import and export refuse a value-taking option given with no value, before any call", async () => {
    const file = join(tmp(), "b.json");
    writeFileSync(file, "B");
    const ipc = createDeclaringMockIpcClient([]);
    await expect(runWorkflowImport(ipc.client, [file, "--signer"])).rejects.toThrow(
      "--signer needs a value",
    );
    await expect(runWorkflowImport(ipc.client, [file, "--schedule", "--replace"])).rejects.toThrow(
      "--schedule needs a value",
    );
    await expect(
      runWorkflowImport(ipc.client, [file, "--schedule", "0 6 * * *", "--tz"]),
    ).rejects.toThrow("--tz needs a value");
    await expect(runWorkflowExport(ipc.client, ["weekly", "--out"])).rejects.toThrow(
      "--out needs a value",
    );
    await expect(
      runWorkflowExport(ipc.client, ["weekly", "--out", "f.json", "--author"]),
    ).rejects.toThrow("--author needs a value");
    expect(ipc.allCalls).toHaveLength(0);
  });

  it("import refuses a folder in plain words, and sends nothing", async () => {
    const folder = tmp();
    const ipc = createDeclaringMockIpcClient([]);
    // Windows cannot open a folder; elsewhere it opens and is then no regular file.
    await expect(runWorkflowImport(ipc.client, [folder])).rejects.toThrow(
      /: (could not be opened|not a regular file)$/,
    );
    expect(ipc.allCalls).toHaveLength(0);
  });

  it("import refuses a file far larger than a bundle without reading it", async () => {
    const file = join(tmp(), "big.json");
    writeFileSync(file, "x".repeat(1024 * 1024 + 1));
    const ipc = createDeclaringMockIpcClient([]);
    await expect(runWorkflowImport(ipc.client, [file])).rejects.toThrow("256 KiB");
    expect(ipc.allCalls).toHaveLength(0);
  });

  it("import gets the interactive budget through the dispatcher", async () => {
    const constructions: RecordedClientConstruction[] = [];
    const file = join(tmp(), "b.json");
    writeFileSync(file, "B");
    const ipc = createDeclaringMockIpcClient([{ id: "w1" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructions,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
        onNotification: ipc.client.onNotification,
      },
    });
    await runWorkflowCli(["import", file]);
    expect(constructions[0]?.opts).toEqual({ requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS });
    await flush();
  });
});
