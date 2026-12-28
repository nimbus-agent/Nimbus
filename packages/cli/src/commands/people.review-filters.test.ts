import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { fakePerson, runPeople } from "./testing/people.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runPeople — list --not-reviewed", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("sends notReviewed + sinceMs derived via the EXISTING parseSinceDurationToMs", async () => {
    const mock = createMockIpcClient([
      {
        people: [fakePerson()],
        meta: { limit: 100, total: 1 },
        gaps: { excludedNoGraphEntity: 0 },
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    const before = Date.now();
    await runPeople(["list", "--not-reviewed", "--since", "7d"]);
    const params = mock.calls[0]?.params as Record<string, unknown>;
    expect(params["notReviewed"]).toBe(true);
    const sinceMs = params["sinceMs"] as number;
    // 7d = 7 * 24 * 60 * 60 * 1000ms before "now" — same arithmetic query.ts already uses,
    // via the same parse-since.ts function, so the two commands cannot disagree about "7d".
    const expected = before - 7 * 24 * 60 * 60 * 1000;
    expect(Math.abs(sinceMs - expected)).toBeLessThan(5000);
  });

  it("omits sinceMs when --since is not given (all-time window)", async () => {
    const mock = createMockIpcClient([
      { people: [], meta: { limit: 100, total: 0 }, gaps: { excludedNoGraphEntity: 0 } },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--not-reviewed"]);
    expect(mock.calls[0]).toEqual({
      method: "people.list",
      params: { unlinkedOnly: false, limit: 100, notReviewed: true },
    });
  });

  it("--since with no duration is rejected, never silently widened to the all-time window", async () => {
    // The test above proves that OMITTING --since means all-time, deliberately and visibly. A
    // --since that lost its value must not land in that same place: the caller asked for a
    // window, and answering the wider question with no signal is the substitution this feature
    // exists to prevent. No fixture is set — the rejection must precede any IPC call, so a
    // "Gateway is not running" error here would mean the guard ran too late.
    await expect(runPeople(["list", "--not-reviewed", "--since"])).rejects.toThrow(
      /--since requires a duration/,
    );
  });

  it("makes the ALL-TIME window visible when --since is not given", async () => {
    const mock = createMockIpcClient([
      { people: [], meta: { limit: 100, total: 0 }, gaps: { excludedNoGraphEntity: 0 } },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--not-reviewed"]);
    expect(out.stdout).toMatch(/ALL TIME/);
  });

  it("makes the --since window visible (never lets an all-time answer read as recent)", async () => {
    const mock = createMockIpcClient([
      { people: [], meta: { limit: 100, total: 0 }, gaps: { excludedNoGraphEntity: 0 } },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--not-reviewed", "--since", "7d"]);
    expect(out.stdout).toContain("7d");
    expect(out.stdout).not.toMatch(/ALL TIME/);
  });

  it("prints the excludedNoGraphEntity gap labelled 'no graph entity of the required type'", async () => {
    const mock = createMockIpcClient([
      {
        people: [],
        meta: { limit: 100, total: 0 },
        gaps: { excludedNoGraphEntity: 6 },
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--not-reviewed"]);
    expect(out.stdout).toContain("6");
    expect(out.stdout).toContain("no graph entity of the required type");
    expect(out.stdout).not.toContain("not graphed");
  });

  it("a refusal exits 1 and prints message + remediation to stderr, widening --since named in remediation", async () => {
    const refusal = {
      status: "refused",
      reason: "missing_substrate",
      message:
        "no `reviewed` edges are indexed within the --since window, so who has not reviewed anything in that window cannot be verified",
      remediation:
        "widen the time window (`--since` on the CLI, `sinceDays` on the tool surfaces) to include older reviews, or sync a connector that populates PR review activity and run nimbus index regraph",
    };
    const mock = createMockIpcClient([refusal]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--not-reviewed", "--since", "1h"]);
    expect(process.exitCode).toBe(1);
    expect(out.stderr).toMatch(/missing_substrate|no .* indexed/i);
    expect(out.stderr).toContain("widen the time window");
    // The CLI's own advice must not be LOST while making the remediation surface-neutral.
    expect(out.stderr).toContain("--since");
    expect(out.stdout).not.toContain(refusal.message);
  });

  it("--json refusal is a SINGLE parseable document on stdout", async () => {
    const refusal = {
      status: "refused",
      reason: "missing_substrate",
      message: "no `reviewed` edges are indexed within the --since window",
      remediation: "widen --since to include older reviews",
    };
    const mock = createMockIpcClient([refusal]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--not-reviewed", "--json"]);
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
    expect(parsed["status"]).toBe("refused");
    expect(out.stderr).toBe("");
  });

  it("--json wraps people+gaps+window in ONE parseable document", async () => {
    const mock = createMockIpcClient([
      {
        people: [fakePerson()],
        meta: { limit: 100, total: 1 },
        gaps: { excludedNoGraphEntity: 2 },
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--not-reviewed", "--since", "7d", "--json"]);
    const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
    expect(Array.isArray(parsed["people"])).toBe(true);
    expect(parsed["gaps"]).toEqual({ excludedNoGraphEntity: 2 });
    expect(parsed["window"]).toMatchObject({ allTime: false });
  });

  it("a plain (non-negation) --json call prints the bare array, not a wrapped document", async () => {
    const mock = createMockIpcClient([[fakePerson()]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runPeople(["list", "--json"]);
    const parsed: unknown = JSON.parse(out.stdout);
    expect(Array.isArray(parsed)).toBe(true);
  });

  it("--json with no --since records the window as ALL TIME from 0, not a missing field", async () => {
    const mock = createMockIpcClient([
      { people: [], meta: { limit: 100, total: 0 }, gaps: { excludedNoGraphEntity: 0 } },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runPeople(["list", "--not-reviewed", "--json"]);
    const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
    expect(parsed["window"]).toEqual({ sinceMs: 0, allTime: true });
  });

  it("gaps with no meta print the gap line but no batch caveat", async () => {
    const mock = createMockIpcClient([{ people: [], gaps: { excludedNoGraphEntity: 4 } }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runPeople(["list", "--not-reviewed"]);
    expect(out.stdout).toContain("Gaps: 4 excluded (no graph entity of the required type)\n");
    expect(out.stdout).not.toContain("row(s) in this batch");
  });
});

describe("runPeople — list --explain", () => {
  const EXPLAIN = {
    sql: "SELECT id FROM person WHERE linked = ?",
    params: [1],
    substrate: { probeSql: "SELECT COUNT(*) FROM graph_edge", passed: true, rowCount: 12 },
  };

  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("asks the gateway for the explain block and prints it after the people", async () => {
    const mock = createMockIpcClient([{ people: [fakePerson()], explain: EXPLAIN }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runPeople(["list", "--explain"]);
    expect(mock.calls).toEqual([
      { method: "people.list", params: { unlinkedOnly: false, limit: 100, explain: true } },
    ]);
    expect(out.stdout).toContain(
      "\n── explain ──\nsql:    SELECT id FROM person WHERE linked = ?\nparams: [1]\n" +
        "substrate probe: SELECT COUNT(*) FROM graph_edge\n  passed=true rowCount=12\n",
    );
    // The person row comes first; the block is printed beneath it. The row's own position is
    // asserted first: indexOf's -1 for a row that was never printed would satisfy the ordering.
    const rowAt = out.stdout.indexOf("p1  linked  Alice  alice@example.com\n");
    expect(rowAt).toBeGreaterThanOrEqual(0);
    expect(rowAt).toBeLessThan(out.stdout.indexOf("── explain ──"));
    // --explain alone is not --not-reviewed: no window line.
    expect(out.stdout).not.toContain("Window:");
  });

  it("--explain --json folds the block into ONE document, with no window for a non-negation call", async () => {
    const mock = createMockIpcClient([{ people: [fakePerson()], explain: EXPLAIN }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runPeople(["list", "--explain", "--json"]);
    const parsed = JSON.parse(out.stdout) as Record<string, unknown>;
    expect(parsed["explain"]).toEqual(EXPLAIN);
    expect("window" in parsed).toBe(false);
    expect(out.stdout).not.toContain("── explain ──");
  });
});
