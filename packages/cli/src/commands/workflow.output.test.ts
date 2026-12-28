import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { createDeclaringMockIpcClient } from "../../test/helpers/mock-ipc-client-declaring.ts";

const { runWorkflowList, runWorkflowRun, runWorkflowResume } = await import("./workflow.ts");

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("workflow list output", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints a table and never the stored steps", async () => {
    const ipc = createMockIpcClient([
      { workflows: [{ name: "deploy", steps_json: '[{"kind":"query"}]' }] },
    ]);
    await runWorkflowList(ipc.client);
    expect(out.stdout).toContain("deploy");
    expect(out.stdout).toContain("Steps");
    expect(out.stdout).not.toContain("steps_json");
    expect(out.stdout).not.toContain("query");
  });

  it("--json prints the gateway payload unchanged", async () => {
    const payload = { workflows: [{ name: "deploy", steps_json: "[]" }] };
    const ipc = createMockIpcClient([payload]);
    await runWorkflowList(ipc.client, ["--json"]);
    expect(out.stdout).toBe(`${JSON.stringify(payload, undefined, 2)}\n`);
  });
});

describe("workflow run / resume output", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  const result = { runId: "r9", status: "done", stepResults: [{ status: "done" }] };

  it("prints a one-line summary of a finished run", async () => {
    const ipc = createDeclaringMockIpcClient([result]);
    await runWorkflowRun(ipc.client, ["deploy"]);
    expect(out.stdout).toContain("Workflow run done: 1 step, 1 ok, 0 failed (run r9)");
    expect(out.stdout).not.toContain("stepResults");
  });

  it("--json keeps the raw result and sends the same request", async () => {
    const ipc = createDeclaringMockIpcClient([result]);
    await runWorkflowRun(ipc.client, ["deploy", "--json"]);
    expect(out.stdout).toContain('"stepResults"');
    expect(ipc.calls[0]?.params).toEqual({ name: "deploy", stream: true, dryRun: false });
  });

  it("--dry-run keeps the raw result (its hitlActions are only visible there)", async () => {
    const ipc = createDeclaringMockIpcClient([result]);
    await runWorkflowRun(ipc.client, ["deploy", "--dry-run"]);
    expect(out.stdout).toContain('"stepResults"');
  });

  it("a result that is not a run (an old gateway, an ack) falls back to the raw JSON", async () => {
    const ipc = createDeclaringMockIpcClient([{ ok: true }]);
    await runWorkflowRun(ipc.client, ["deploy"]);
    expect(out.stdout).toContain('"ok": true');
  });

  it("a failed run exits 1, with --json too, and a finished one does not", async () => {
    const before = process.exitCode;
    const failed = { ...result, status: "error", stepResults: [{ status: "error", error: "no" }] };
    try {
      for (const [reply, args, code] of [
        [failed, ["deploy"], 1],
        [failed, ["deploy", "--json"], 1],
        [result, ["deploy"], 0],
      ] as const) {
        process.exitCode = 0;
        await runWorkflowRun(createDeclaringMockIpcClient([reply]).client, [...args]);
        expect(process.exitCode).toBe(code);
      }
    } finally {
      process.exitCode = before ?? 0;
    }
  });

  it("resume prints the summary, or the raw result with --json", async () => {
    const ipc = createDeclaringMockIpcClient([result, {}, result]);
    await runWorkflowResume(ipc.client, ["r9"]);
    expect(out.stdout).toContain("Workflow run done: 1 step");
    out.reset();
    await runWorkflowResume(ipc.client, ["r9", "--json"]);
    expect(out.stdout).toContain('"stepResults"');
  });
});
