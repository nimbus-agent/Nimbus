/**
 * BUG-03: `nimbus prove --since <dur>` used to make a SECOND, unwindowed `egress.proveWindow` call
 * whenever the window held egress, printing the headline twice and listing the oldest 1000 rows of
 * the whole ledger. The window is now asked once and answers both the headline and the rows.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

const { runProve } = await import("./prove.ts");

const COVERED = {
  coverage: { mcp: "per-call", task: "per-call", session: "none", sync: "none" },
  indeterminate: false,
};
const UNCOVERED = {
  coverage: { mcp: "none", task: "none", session: "none", sync: "none" },
  indeterminate: true,
};
const ROW = {
  timestamp: 1700000000000,
  destination: "email",
  method: "email.send",
  resultStatus: "authorized",
};

const out = captureOutput();
afterAll(() => {
  out.restore();
});

function wired(responses: unknown[]): ReturnType<typeof createMockIpcClient> {
  const ipc = createMockIpcClient(responses);
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
  });
  return ipc;
}

describe("runProve --since (no query)", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("asks for the window once, with since and until, and prints the headline once", async () => {
    const ipc = wired([
      {
        rows: [ROW],
        rowsTotal: 1,
        rowsTruncated: false,
        completeness: { ...COVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
      },
    ]);
    await runProve(["--since", "7d"]);
    expect(ipc.calls.map((c) => c.method)).toEqual(["egress.proveWindow"]);
    const params = ipc.calls[0]?.params as { since?: number; until?: number } | undefined;
    expect(typeof params?.since).toBe("number");
    expect(typeof params?.until).toBe("number");
    expect(out.stdout.split("outbound egress events").length - 1).toBe(1);
    expect(out.stdout).toContain("outbound egress events in this window");
    expect(out.stdout).not.toContain("during this query");
    expect(out.stdout).toContain("email.send");
  });

  it("an indeterminate window prints its headline once, names why, and exits 1", async () => {
    const ipc = wired([
      {
        rows: [ROW],
        completeness: { ...UNCOVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
      },
    ]);
    await runProve(["--since", "7d"]);
    expect(ipc.calls).toHaveLength(1);
    expect(out.stdout.split("indeterminate").length - 1).toBe(1);
    expect(out.stdout).toContain("no readable boot marker at or before the start of this window");
    expect(process.exitCode).toBe(1);
  });

  it("--receipt asks the one windowed call to sign and prints the receipt", async () => {
    const ipc = wired([
      {
        rows: [ROW],
        completeness: { ...COVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
        receipt: { digest: "abc123", sigB64: "c2lnbmF0dXJlLXNpZ25hdHVyZQ==", pubkeyB64: "k" },
      },
    ]);
    await runProve(["--since", "1d", "--receipt"]);
    expect(ipc.calls).toHaveLength(1);
    expect((ipc.calls[0]?.params as { sign?: boolean } | undefined)?.sign).toBe(true);
    expect(out.stdout).toContain("receipt: digest=abc123");
  });

  it("--receipt prints the receipt for a zero-egress window too (that is the proof)", async () => {
    wired([
      {
        rows: [],
        completeness: { ...COVERED, outboundEgressEvents: 0 },
        verify: { ok: true },
        receipt: { digest: "zero000", sigB64: "c2lnbmF0dXJlLXNpZ25hdHVyZQ==", pubkeyB64: "k" },
      },
    ]);
    await runProve(["--since", "1d", "--receipt"]);
    expect(out.stdout).toContain("in the covered classes: 0");
    expect(out.stdout).toContain("receipt: digest=zero000");
    expect(out.stdout).not.toContain("showing the oldest");
  });
});
