import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

const { runWorkflowCli } = await import("./workflow.ts");

const out = captureOutput();

afterEach(() => {
  clearFixture();
  out.reset();
});

afterAll(() => {
  out.restore();
});

describe("workflow save name note (P2-08)", () => {
  it("says a name came from the FILE NAME when the file declares none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-wf-cli-name-"));
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...a: unknown[]): void => {
      warnings.push(a.map(String).join(" "));
    };
    try {
      const ipc = createMockIpcClient([{ saved: "other" }, { saved: "other" }]);
      setFixture({
        gatewayState: { socketPath: FAKE_SOCKET_PATH },
        ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
      });
      const unnamed = join(dir, "from-file-name.json");
      writeFileSync(unnamed, JSON.stringify({ steps: [{ kind: "noop" }] }));
      await runWorkflowCli(["save", "other", "--file", unnamed]);
      const named = join(dir, "x.json");
      writeFileSync(named, JSON.stringify({ name: "declared", steps: [{ kind: "noop" }] }));
      await runWorkflowCli(["save", "other", "--file", named]);
      expect(warnings[0]).toContain('file has no name; "from-file-name" is its file name');
      expect(warnings[0]).not.toContain("declares");
      expect(warnings[1]).toContain('file declares name "declared"');
    } finally {
      console.warn = realWarn;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
