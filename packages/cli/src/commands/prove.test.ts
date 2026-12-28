import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { forceOwnerTty } from "../../test/helpers/owner-tty.ts";
import {
  COVERED_COMPLETENESS,
  runEgress,
  runProve,
  UNCOVERED_COVERAGE,
} from "./testing/prove.test-helpers.ts";

/** The scope clause a real six-class gateway produces: both observed classes, alphabetical by key. */
const REAL_SCOPE = "agents.* briefs served to MCP clients, gated connector actions";

const wiredGateway = (call: unknown): void => {
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: { call, connect: () => {}, disconnect: () => {} },
  });
};

const out = captureOutput();
afterAll(() => {
  out.restore();
});

describe("runProve (dispatcher through withConsentIpc)", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  // The defect being fixed: a zero-delta window used to print a bare "outbound egress events
  // during this query: 0 ✓" from a head-count diff alone, with no chain verify and no coverage
  // check. runProve now ALWAYS consults egress.proveWindow, and the zero case must name its scope
  // (and list what wasn't observed) instead of asserting a clean checkmark.
  it("names the scope for a zero-delta window — never prints a bare '0 ✓'", async () => {
    const ipc = createMockIpcClient([
      {}, // agent.invoke
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      }, // egress.proveWindow({ since, until })
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["what time is it"]);
    // Pinned to the REAL six-class output. A five-class fixture used to make this line read
    // "(scope: gated connector actions)", which no shipped gateway can produce.
    expect(out.stdout).toContain(
      `outbound egress events during this query, in the covered classes: 0 (scope: ${REAL_SCOPE})`,
    );
    expect(out.stdout).toContain("not observed: model, peer, session, sync");
    expect(out.stdout).not.toContain("0 ✓");
    expect(ipc.calls.map((c) => c.method)).toEqual(["agent.invoke", "egress.proveWindow"]);
  });

  // FIX B: the headline must come from `egress.proveWindow`'s own since/until query, using the
  // SAME counting rule (authorized, non-marker rows) as the report — never a raw `egress.head`
  // before/after diff, which would also count blocked rows, boot/degraded markers, and any
  // concurrent append from another session.
  it("calls egress.proveWindow with a since/until window bracketing the query — never egress.head", async () => {
    const ipc = createMockIpcClient([
      {}, // agent.invoke
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      }, // egress.proveWindow({ since, until })
    ]);
    wiredGateway(ipc.client.call);
    const t0 = Date.now();
    await runProve(["what time is it"]);
    const t1 = Date.now();
    expect(ipc.calls.map((c) => c.method)).not.toContain("egress.head");
    const proveCall = ipc.calls.find((c) => c.method === "egress.proveWindow");
    const params = proveCall?.params as { since?: number; until?: number } | undefined;
    expect(typeof params?.since).toBe("number");
    expect(typeof params?.until).toBe("number");
    expect(params?.since as number).toBeGreaterThanOrEqual(t0);
    expect(params?.until as number).toBeLessThanOrEqual(t1);
    expect(params?.since as number).toBeLessThanOrEqual(params?.until as number);
  });

  it("skips agent.invoke when no query is given (flags only), still consults proveWindow", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      }, // egress.proveWindow({ since, until })
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["--receipt"]);
    expect(ipc.calls.map((c) => c.method)).toEqual(["egress.proveWindow"]);
    expect(out.stdout).toContain(`scope: ${REAL_SCOPE}`);
    expect(out.stdout).not.toContain("0 ✓");
  });

  it("--since <dur> is a window, never the query: agent.invoke is not called with the duration", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      }, // egress.proveWindow
    ]);
    wiredGateway(ipc.client.call);
    const t0 = Date.now();
    await runProve(["--since", "7d"]);
    expect(ipc.calls.map((c) => c.method)).toEqual(["egress.proveWindow"]);
    const params = ipc.calls[0]?.params as { since?: number } | undefined;
    const week = 7 * 24 * 60 * 60 * 1000;
    expect(params?.since as number).toBeLessThanOrEqual(t0 - week + 5_000);
    expect(params?.since as number).toBeGreaterThanOrEqual(t0 - week - 5_000);
  });

  it("--since with no value is a usage error before any IPC call", async () => {
    const ipc = createMockIpcClient([]);
    wiredGateway(ipc.client.call);
    await expect(runProve(["--since"])).rejects.toThrow("--since needs a value");
    await expect(runProve(["--since", "--receipt"])).rejects.toThrow("--since needs a value");
    expect(ipc.calls).toEqual([]);
  });

  it("a repeated --since is a usage error and its operand is never sent to agent.invoke", async () => {
    const ipc = createMockIpcClient([]);
    wiredGateway(ipc.client.call);
    await expect(runProve(["--since", "7d", "--since", "1d"])).rejects.toThrow("more than once");
    expect(ipc.calls.map((c) => c.method)).not.toContain("agent.invoke");
    expect(ipc.calls).toEqual([]);
  });

  it("reports the egress window when the head advances (one proveWindow call)", async () => {
    const ipc = createMockIpcClient([
      {}, // agent.invoke
      {
        rows: [
          {
            timestamp: 1700000000000,
            destination: "email",
            method: "email.send",
            resultStatus: "authorized",
          },
        ],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 1 },
        verify: { ok: true },
      }, // egress.proveWindow — headline AND rows come from this one call
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["send the email"]);
    expect(out.stdout).toContain(
      "outbound egress events during this query, in the covered classes: 1",
    );
    expect(out.stdout).toContain("email.send");
    expect(ipc.calls.map((c) => c.method)).toEqual(["agent.invoke", "egress.proveWindow"]);
  });

  it("reports indeterminate and exits 1 when no boot marker covers the window", async () => {
    const ipc = createMockIpcClient([
      {}, // agent.invoke
      {
        rows: [],
        completeness: {
          coverage: UNCOVERED_COVERAGE,
          outboundEgressEvents: 0,
          indeterminate: true,
        },
        verify: { ok: true },
      }, // egress.proveWindow
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["what time is it"]);
    expect(out.stdout).toContain("indeterminate");
    expect(out.stdout).not.toContain("0 ✓");
    expect(process.exitCode).toBe(1);
  });

  // Regression: a BLOCKED (denied) row must not inflate the headline. `proveWindow` on the
  // gateway already excludes non-"authorized" rows from `outboundEgressEvents` — this test pins
  // that the CLI trusts THAT computed count (`completeness.outboundEgressEvents`) for its
  // headline rather than deriving a count itself (e.g. from `rows.length`, which would include
  // the blocked row and silently inflate the number).
  it("a blocked row present in the window does not inflate the headline count", async () => {
    const ipc = createMockIpcClient([
      {}, // agent.invoke
      {
        rows: [
          {
            timestamp: 1700000000000,
            destination: "email",
            method: "email.send",
            resultStatus: "blocked",
          },
        ],
        // The gateway computed this excluding the blocked row above — one denied action, zero
        // authorized egress.
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      }, // egress.proveWindow
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["send the email"]);
    expect(out.stdout).toContain(
      "outbound egress events during this query, in the covered classes: 0",
    );
    expect(out.stdout).not.toContain("during this query: 1");
  });
});

describe("runEgress (dispatcher)", () => {
  let restoreTty: () => void = () => {};
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
    restoreTty = forceOwnerTty();
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
    restoreTty();
  });

  it("dispatches 'verify' through withIpc", async () => {
    const ipc = createMockIpcClient([{ ok: true, verifiedRows: 9 }]);
    wiredGateway(ipc.client.call);
    await runEgress(["verify"]);
    expect(ipc.calls[0]?.method).toBe("egress.verify");
    expect(out.stdout).toContain("9 ledger rows verified");
  });

  it("dispatches 'prune' and prints the approved result", async () => {
    const ipc = createMockIpcClient([{ approved: true, prunedCount: 4 }]);
    wiredGateway(ipc.client.call);
    await runEgress(["prune", "--older-than", "30d"]);
    expect(ipc.calls[0]?.method).toBe("egress.prune");
    expect(out.stdout).toContain("pruned 4 egress rows");
  });

  it("prints the denied message when prune approval is refused", async () => {
    const ipc = createMockIpcClient([{ approved: false, prunedCount: 0 }]);
    wiredGateway(ipc.client.call);
    await runEgress(["prune", "--before", "1700"]);
    expect(out.stdout).toContain("[denied] prune not approved");
    expect(process.exitCode).toBe(1);
  });

  it("takes the default report path with --since/--json", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      },
    ]);
    wiredGateway(ipc.client.call);
    await runEgress(["--since", "24h", "--json"]);
    expect(ipc.calls[0]?.method).toBe("egress.proveWindow");
    const params = ipc.calls[0]?.params as { since?: number };
    expect(typeof params.since).toBe("number");
    expect(out.stdout).toContain('"indeterminate": false');
  });

  it("ignores --since when immediately followed by another flag", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      },
    ]);
    wiredGateway(ipc.client.call);
    await runEgress(["--since", "--json"]);
    const params = ipc.calls[0]?.params as { since?: number };
    expect(params.since).toBeUndefined();
  });

  it("ignores a dangling --since with no value", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      },
    ]);
    wiredGateway(ipc.client.call);
    await runEgress(["--since"]);
    const params = ipc.calls[0]?.params as { since?: number };
    expect(params.since).toBeUndefined();
  });

  it("throws the gateway-not-running error when no gateway state exists", async () => {
    setFixture({});
    await expect(runEgress(["verify"])).rejects.toThrow(
      "Gateway is not running. Start with: nimbus start",
    );
  });

  it("a bare `nimbus egress` asks for the WHOLE ledger: no since, no sign", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      },
    ]);
    wiredGateway(ipc.client.call);
    await runEgress([]);
    expect(ipc.calls).toEqual([{ method: "egress.proveWindow", params: {} }]);
    expect(out.stdout).toContain(
      "outbound egress events in this window, in the covered classes: 0",
    );
  });

  it("`nimbus egress --sign` forwards sign and prints the receipt line", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
        receipt: { sigB64: "0123456789abcdefXYZ", pubkeyB64: "pk", digest: "cafe" },
      },
    ]);
    wiredGateway(ipc.client.call);
    await runEgress(["--sign"]);
    expect(ipc.calls).toEqual([{ method: "egress.proveWindow", params: { sign: true } }]);
    expect(out.stdout).toContain("receipt: digest=cafe sig=0123456789abcdef…");
  });
});
