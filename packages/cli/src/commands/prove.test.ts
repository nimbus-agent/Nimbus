import { afterAll, afterEach, beforeEach, describe, expect, it, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import { parseSinceDurationToMs } from "../lib/parse-since.ts";

// Imported AFTER cli-mocks installs the gateway-process / ipc-client module mocks (mirrors
// audit.test.ts) so the withIpc/withConsentIpc paths resolve the fake gateway state + IPC client.
const proveMod = await import("./prove.ts");
const {
  COVERAGE_CLASS_LABELS,
  formatProveResult,
  resolvePruneBeforeTs,
  runEgress,
  runEgressReport,
  runEgressVerify,
  runProve,
} = proveMod;

type Call = { method: string; params: unknown };

// Mirrors the gateway's THIS_BINARY_COVERAGE (`gateway/src/egress/egress-coverage.ts`): SIX
// classes, of which `task` and `mcp` are observed per-call and the rest are `none`. A
// correctly-booted gateway with an intact chain looks like this.
//
// This is a HAND-MAINTAINED MIRROR and nothing typechecks it: `ProveCompleteness.coverage` is
// `Record<string, string>` because the dependency rule forbids the CLI importing gateway source,
// so a fixture that has gone stale stays green while asserting output no real gateway can produce.
// It did exactly that once — this fixture modelled five classes for a release after `mcp` landed,
// which is how the missing `mcp` entry in COVERAGE_CLASS_LABELS reached production. If you change
// COVERAGE_CLASSES gateway-side, change this too, and check the asserted scope strings below.
const COVERED_COMPLETENESS = {
  coverage: {
    mcp: "per-call",
    task: "per-call",
    session: "none",
    sync: "none",
    model: "none",
    peer: "none",
  },
  indeterminate: false,
};

/** The all-none vector a gateway reports when no boot marker covers the window. */
const UNCOVERED_COVERAGE = {
  mcp: "none",
  task: "none",
  session: "none",
  sync: "none",
  model: "none",
  peer: "none",
};

/** The scope clause a real six-class gateway produces: both observed classes, alphabetical by key. */
const REAL_SCOPE = "agents.* briefs served to MCP clients, gated connector actions";

// Direct fake client for the functions that take an IPCClient argument (no withIpc round-trip).
function fakeClient(responses: Record<string, unknown>): {
  calls: Call[];
  call: <T>(method: string, params: unknown) => Promise<T>;
} {
  const calls: Call[] = [];
  return {
    calls,
    call: async <T>(method: string, params: unknown): Promise<T> => {
      calls.push({ method, params });
      return responses[method] as T;
    },
  };
}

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

describe("runEgressVerify", () => {
  test("exit code 0 on a clean chain", async () => {
    process.exitCode = 0;
    // biome-ignore lint/suspicious/noExplicitAny: fake client
    const c = fakeClient({ "egress.verify": { ok: true, verifiedRows: 3 } }) as any;
    await runEgressVerify(c);
    expect(process.exitCode).toBe(0);
  });
  test("exit code 1 on a tampered chain", async () => {
    process.exitCode = 0;
    const c = fakeClient({
      "egress.verify": { ok: false, brokenAt: 7, reason: "row_hash mismatch at id 7" },
      // biome-ignore lint/suspicious/noExplicitAny: fake client
    }) as any;
    await runEgressVerify(c);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
  test("falls back to 'unknown' reason when omitted on a break", async () => {
    process.exitCode = 0;
    // biome-ignore lint/suspicious/noExplicitAny: fake client
    const c = fakeClient({ "egress.verify": { ok: false, brokenAt: 2 } }) as any;
    await runEgressVerify(c);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });
});

describe("runEgressReport", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
  });

  test("calls egress.proveWindow with sign when --sign is passed", async () => {
    const c = fakeClient({
      "egress.proveWindow": {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      },
      // biome-ignore lint/suspicious/noExplicitAny: fake client
    }) as any;
    await runEgressReport(c, { json: false, sign: true });
    expect(c.calls[0]?.method).toBe("egress.proveWindow");
    expect((c.calls[0]?.params as { sign?: boolean } | undefined)?.sign).toBe(true);
  });

  test("a degraded (unverifiable) chain prints indeterminate and exits non-zero", async () => {
    const c = fakeClient({
      "egress.proveWindow": {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: false, brokenAt: 4 },
      },
      // biome-ignore lint/suspicious/noExplicitAny: fake client
    }) as any;
    await runEgressReport(c, { json: false });
    expect(process.exitCode).toBe(1);
    expect(out.stdout).toContain("indeterminate");
  });

  // Fix round 1: an intact chain (verify.ok === true) with no boot marker covering the window
  // (completeness.indeterminate === true) must still exit non-zero — an unprovable window is not
  // a clean report. Previously exitCode was only set inside the `!out.verify.ok` branch, so this
  // combination fell through to the default exitCode (0) despite printing "indeterminate".
  test("an intact chain with no covering boot marker (indeterminate) prints indeterminate and exits non-zero", async () => {
    const c = fakeClient({
      "egress.proveWindow": {
        rows: [],
        completeness: {
          coverage: UNCOVERED_COVERAGE,
          outboundEgressEvents: 0,
          indeterminate: true,
        },
        verify: { ok: true },
      },
      // biome-ignore lint/suspicious/noExplicitAny: fake client
    }) as any;
    await runEgressReport(c, { json: false });
    expect(out.stdout).toContain("indeterminate");
    expect(process.exitCode).toBe(1);
  });

  test("--json prints the raw proveWindow payload and returns early", async () => {
    const payload = {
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
    };
    // biome-ignore lint/suspicious/noExplicitAny: fake client
    const c = fakeClient({ "egress.proveWindow": payload }) as any;
    await runEgressReport(c, { json: true });
    expect(out.stdout).toContain('"indeterminate": false');
    expect(out.stdout).toContain('"outboundEgressEvents": 1');
  });

  test("prints the row table + receipt line, and forwards --since", async () => {
    const c = fakeClient({
      "egress.proveWindow": {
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
        receipt: { sigB64: "AAAABBBBCCCCDDDDEEEE", pubkeyB64: "pk", digest: "deadbeef" },
      },
      // biome-ignore lint/suspicious/noExplicitAny: fake client
    }) as any;
    await runEgressReport(c, { json: false, since: 123, until: 456 });
    expect((c.calls[0]?.params as { since?: number } | undefined)?.since).toBe(123);
    expect((c.calls[0]?.params as { until?: number } | undefined)?.until).toBe(456);
    // `runEgressReport` is the `nimbus egress`/`--since` whole-window (or --since-windowed) total,
    // never a per-query delta — it must be labeled "in this window", NOT "during this query" (the
    // label `runProve` uses for its own, different, head-count-diff number). Pinned so the two
    // call sites cannot regress back to sharing an identical, scope-lying label.
    expect(out.stdout).toContain(
      "outbound egress events in this window, in the covered classes: 1",
    );
    expect(out.stdout).not.toContain("during this query");
    expect(out.stdout).toContain("email.send");
    expect(out.stdout).toContain("receipt: digest=deadbeef");
  });

  // Fix wave: pins the runEgressReport scope label so it cannot regress to the query-scoped
  // wording — this is the surface `formatProveResult`'s unit tests alone cannot cover, since both
  // existing queued fixtures happened to return a delta of 1 either way.
  test("labels the count 'in this window', never 'during this query'", async () => {
    const c = fakeClient({
      "egress.proveWindow": {
        rows: [],
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 0 },
        verify: { ok: true },
      },
      // biome-ignore lint/suspicious/noExplicitAny: fake client
    }) as any;
    await runEgressReport(c, { json: false });
    expect(out.stdout).toContain(
      "outbound egress events in this window, in the covered classes: 0",
    );
    expect(out.stdout).not.toContain("during this query");
  });
});

describe("resolvePruneBeforeTs", () => {
  const NOW = 1_000_000_000_000;

  test("--older-than 30d resolves to now - parseSinceDurationToMs('30d')", () => {
    expect(resolvePruneBeforeTs(["--older-than", "30d"], NOW)).toBe(
      NOW - parseSinceDurationToMs("30d"),
    );
  });
  test("--before <epoch> still works (absolute form preserved)", () => {
    expect(resolvePruneBeforeTs(["--before", "1700"], NOW)).toBe(1700);
  });
  test("--before <ISO> parses an ISO date", () => {
    expect(resolvePruneBeforeTs(["--before", "2023-11-14T22:13:20.000Z"], NOW)).toBe(
      Date.parse("2023-11-14T22:13:20.000Z"),
    );
  });
  test("--before with an unparseable value is rejected", () => {
    expect(() => resolvePruneBeforeTs(["--before", "not-a-date"], NOW)).toThrow(/Invalid --before/);
  });
  test("passing BOTH --before and --older-than is rejected", () => {
    expect(() => resolvePruneBeforeTs(["--before", "1700", "--older-than", "30d"], NOW)).toThrow(
      /not both/,
    );
  });
  test("neither form present is rejected", () => {
    expect(() => resolvePruneBeforeTs([], NOW)).toThrow(/--before|--older-than/);
  });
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

  it("reports the egress window when the head advances — from ONE proveWindow call", async () => {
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
      }, // egress.proveWindow (the only one)
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["send the email"]);
    expect(out.stdout).toContain(
      "outbound egress events during this query, in the covered classes: 1",
    );
    expect(out.stdout).toContain("email.send");
    expect(ipc.calls.map((c) => c.method)).toEqual(["agent.invoke", "egress.proveWindow"]);
  });

  // BUG-03: a non-zero --since window used to trigger a SECOND, unwindowed egress.proveWindow
  // that printed the headline again and listed the oldest 1000 rows of the whole ledger.
  it("--since with egress in the window: one windowed call, headline printed once", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [
          {
            timestamp: 1700000000000,
            destination: "email",
            method: "email.send",
            resultStatus: "authorized",
          },
        ],
        rowsTotal: 1,
        rowsTruncated: false,
        completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 1 },
        verify: { ok: true },
      },
    ]);
    wiredGateway(ipc.client.call);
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

  it("--since on an indeterminate window prints the headline once and exits 1", async () => {
    const ipc = createMockIpcClient([
      {
        rows: [
          {
            timestamp: 1700000000000,
            destination: "email",
            method: "email.send",
            resultStatus: "authorized",
          },
        ],
        completeness: {
          coverage: UNCOVERED_COVERAGE,
          outboundEgressEvents: 1,
          indeterminate: true,
        },
        verify: { ok: true },
      },
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["--since", "7d"]);
    expect(ipc.calls).toHaveLength(1);
    expect(out.stdout.split("indeterminate").length - 1).toBe(1);
    expect(out.stdout).toContain("no readable boot marker at or before the start of this window");
    expect(process.exitCode).toBe(1);
  });

  it("--receipt asks the single windowed call to sign and prints the receipt", async () => {
    const ipc = createMockIpcClient([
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
        receipt: { digest: "abc123", sigB64: "c2lnbmF0dXJlLXNpZ25hdHVyZQ==", pubkeyB64: "k" },
      },
    ]);
    wiredGateway(ipc.client.call);
    await runProve(["--since", "1d", "--receipt"]);
    expect(ipc.calls).toHaveLength(1);
    expect((ipc.calls[0]?.params as { sign?: boolean } | undefined)?.sign).toBe(true);
    expect(out.stdout).toContain("receipt: digest=abc123");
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
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("dispatches 'verify' through withIpc", async () => {
    const ipc = createMockIpcClient([{ ok: true, verifiedRows: 9 }]);
    wiredGateway(ipc.client.call);
    await runEgress(["verify"]);
    expect(ipc.calls[0]?.method).toBe("egress.verify");
    expect(out.stdout).toContain("9 rows verified");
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

// The listing below the count is a PAGE of at most 1000 rows; the count itself covers the whole
// window. A truncated page must say so, or the listing reads as the complete set of what left.
describe("runEgressReport — a truncated row page says it is one", () => {
  const ROW = {
    timestamp: 1_700_000_000_000,
    destination: "github",
    method: "github.pr.comment",
    resultStatus: "authorized",
  };

  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
  });

  function clientFor(payload: unknown): ReturnType<typeof fakeClient> {
    return fakeClient({ "egress.proveWindow": payload });
  }

  test("names how many of the window's rows the page shows", async () => {
    const c = clientFor({
      rows: [ROW, { ...ROW, timestamp: ROW.timestamp + 1 }],
      rowsTotal: 1500,
      rowsTruncated: true,
      completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 1500 },
      verify: { ok: true },
    });
    await runEgressReport(c as unknown as IPCClient, { json: false });
    expect(out.stdout).toContain(
      "  … showing the oldest 2 of 1500 rows in this window (the count above covers all of them)",
    );
    expect(out.stdout).toContain("in the covered classes: 1500");
  });

  test("falls back to the page size when an older gateway omits rowsTotal", async () => {
    const c = clientFor({
      rows: [ROW],
      rowsTruncated: true,
      completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 1 },
      verify: { ok: true },
    });
    await runEgressReport(c as unknown as IPCClient, { json: false });
    expect(out.stdout).toContain("  … showing the oldest 1 of 1 rows in this window");
  });

  test("an untruncated page prints no footer at all", async () => {
    const c = clientFor({
      rows: [ROW],
      rowsTotal: 1,
      rowsTruncated: false,
      completeness: { ...COVERED_COMPLETENESS, outboundEgressEvents: 1 },
      verify: { ok: true },
    });
    await runEgressReport(c as unknown as IPCClient, { json: false });
    expect(out.stdout).toContain("github.pr.comment");
    expect(out.stdout).not.toContain("showing the oldest");
  });
});

test("an observed class with no hand-written label prints its raw name, never 'undefined'", () => {
  const line = formatProveResult({
    delta: 0,
    completeness: {
      coverage: { task: "per-call", zz_future_class: "per-call", peer: "none" },
      outboundEgressEvents: 0,
      indeterminate: false,
    },
    chainOk: true,
    label: "in this window",
  });
  expect(line).toBe(
    "outbound egress events in this window, in the covered classes: 0 (scope: gated connector actions, zz_future_class)\n  not observed: peer",
  );
});

describe("the prove headline names its own narrowness (F9)", () => {
  // Four real outbound attempts to `api.anthropic.com` were made during the audit — the remote
  // intent classifier, a class this ledger does not cover — and `nimbus prove` reported 0. The
  // scope label was honest and the count was correct; the HEADLINE still read as "nothing left
  // the machine", which is the shape `egress-claim-must-match-real-outbound` exists to pre-empt.
  test("the qualifier sits BEFORE the number, in the same clause", () => {
    const line = formatProveResult({
      delta: 0,
      chainOk: true,
      label: "during this query",
      completeness: {
        outboundEgressEvents: 0,
        indeterminate: false,
        coverage: { task: "per-action", sync: "per-run", model: "none" },
      },
    });
    const head = line.split("\n")[0] ?? "";
    expect(head).toContain("in the covered classes");
    // Before the number, not appended after it — a trailing qualifier is the parenthetical that
    // already existed and that readers already skip.
    expect(head.indexOf("in the covered classes")).toBeLessThan(head.indexOf(": 0"));
  });

  test("a non-zero count carries the same qualifier", () => {
    const line = formatProveResult({
      delta: 7,
      chainOk: true,
      label: "in this window",
      completeness: {
        outboundEgressEvents: 7,
        indeterminate: false,
        coverage: { task: "per-action" },
      },
    });
    expect(line).toContain("in the covered classes: 7");
  });

  test("the uncovered classes are still named on their own line", () => {
    const line = formatProveResult({
      delta: 0,
      chainOk: true,
      label: "during this query",
      completeness: {
        outboundEgressEvents: 0,
        indeterminate: false,
        coverage: { task: "per-action", model: "none" },
      },
    });
    expect(line).toContain("not observed: model");
  });
});

test("every coverage class has a hand-written label", () => {
  // The CLI cannot import the gateway, so this list is mirrored by hand. The drift test is the
  // only thing standing between a new class and `nimbus prove` printing a bare identifier.
  const CLASSES = ["chatops", "http", "mcp", "model", "peer", "session", "sync", "task"];
  for (const c of CLASSES) {
    expect(COVERAGE_CLASS_LABELS[c]).toBeDefined();
  }
});
