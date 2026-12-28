import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import { parseSinceDurationToMs } from "../lib/parse-since.ts";
import {
  COVERAGE_CLASS_LABELS,
  COVERED_COMPLETENESS,
  formatProveResult,
  resolvePruneBeforeTs,
  runEgressReport,
  runEgressVerify,
  UNCOVERED_COVERAGE,
} from "./testing/prove.test-helpers.ts";

type Call = { method: string; params: unknown };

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
  test("says its number is ledger rows of every kind, not the outbound count", async () => {
    // `egress verify` said "16 rows verified" beside an `egress` headline of 8: the same word for
    // two different numbers.
    out.reset();
    // biome-ignore lint/suspicious/noExplicitAny: fake client
    const c = fakeClient({ "egress.verify": { ok: true, verifiedRows: 16 } }) as any;
    await runEgressVerify(c);
    expect(out.stdout).toContain(
      "16 ledger rows verified (every row: markers and blocked rows as well as outbound events)",
    );
    process.exitCode = 0;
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

test("every coverage class has a hand-written label", () => {
  // The CLI cannot import the gateway, so this list is mirrored by hand. The drift test is the
  // only thing standing between a new class and `nimbus prove` printing a bare identifier.
  const CLASSES = ["chatops", "http", "mcp", "model", "peer", "session", "sync", "task"];
  for (const c of CLASSES) {
    expect(COVERAGE_CLASS_LABELS[c]).toBeDefined();
  }
});
