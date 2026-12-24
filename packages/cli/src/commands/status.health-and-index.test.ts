import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runStatusImpl } from "./testing/status.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runStatusImpl", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  // ── verbose + connector health edge cases ────────────────────────────────

  it("skips connector health section when connectorHealth is empty array", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: [], index: null },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("Connector health:");
  });

  it("skips connector health section when connectorHealth is not an array", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: "not-an-array", index: null },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("Connector health:");
  });

  it("skips a health row when formatConnectorHealthLine returns null for a non-object row", async () => {
    // Mix a valid row with an invalid one (null element); the null row must be skipped
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [null, { connectorId: "ci", state: "healthy" }],
        index: null,
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("Connector health:");
    expect(out.stdout).toContain("ci: healthy");
  });

  it("counts the connectors nobody set up in one line, and lists the others", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [
          { connectorId: "github", state: "healthy" },
          { connectorId: "jira", state: "not_configured" },
          { connectorId: "slack", state: "not_configured" },
          // One that says more than "not configured" keeps its own line.
          { connectorId: "linear", state: "not_configured", lastError: "token refused" },
          // So does an error whose text ends with the state's name: the count is read from the
          // row's fields, not from the end of the printed line.
          { connectorId: "asana", state: "error", lastError: "workspace: not_configured" },
          { connectorId: "notion", state: "not_configured", retryAfterMs: 0 },
        ],
        index: null,
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("  github: healthy");
    expect(out.stdout).toContain("  linear: not_configured err=token refused");
    expect(out.stdout).toContain("  asana: error err=workspace: not_configured");
    expect(out.stdout).toContain("  notion: not_configured retry_after=1970-01-01T00:00:00.000Z");
    expect(out.stdout).toContain(
      "  2 connectors are not set up (nimbus connector list names them)",
    );
    expect(out.stdout).not.toContain("jira");
    expect(out.stdout).not.toContain("slack");
  });

  it("says 'connector is' for one, and nothing when every connector is set up", async () => {
    const one = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: [{ connectorId: "jira", state: "not_configured" }], index: null },
    ]);
    await runStatusImpl(
      one.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("  1 connector is not set up (nimbus connector list names them)");

    out.reset();
    const none = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: [{ connectorId: "github", state: "healthy" }], index: null },
    ]);
    await runStatusImpl(
      none.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("not set up");
  });

  it("prints the query time to one decimal, not the gateway's raw float", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: [], index: { totalItems: 36, queryLatencyP95Ms: 17.629540000003164 } },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("Index: total items=36  query p95=17.6 ms");
  });

  it("uses '?' placeholders when connectorId / state are not strings", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [{ connectorId: 42, state: null }],
        index: null,
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("?: ?");
  });

  it("appends retry_after and backoff_until when retryAfterMs and backoffUntilMs are finite numbers", async () => {
    // Use a fixed epoch offset so the ISO string is deterministic
    const retryAfterMs = 1_000_000_000_000; // a real timestamp (far future from epoch)
    const backoffUntilMs = 2_000_000_000_000;
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [
          {
            connectorId: "svc",
            state: "backoff",
            retryAfterMs,
            backoffUntilMs,
            lastError: "timeout",
          },
        ],
        index: null,
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("retry_after=");
    expect(out.stdout).toContain("backoff_until=");
    expect(out.stdout).toContain("err=timeout");
  });

  it("omits retry_after and backoff_until when those fields are non-finite", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [
          {
            connectorId: "svc",
            state: "err",
            retryAfterMs: Number.POSITIVE_INFINITY,
            backoffUntilMs: Number.NaN,
          },
        ],
        index: null,
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("retry_after=");
    expect(out.stdout).not.toContain("backoff_until=");
  });

  // ── verbose + index metrics edge cases ───────────────────────────────────

  it("skips index metrics when index is null", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: [], index: null },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("Index:");
  });

  it("skips index metrics when index is an array (not a plain object)", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: [], index: [1, 2, 3] },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("Index:");
  });

  it("skips index metrics when index is a primitive string", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      { connectorHealth: [], index: "bad" },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("Index:");
  });

  it("shows '—' placeholders when totalItems and queryLatencyP95Ms are non-finite", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [],
        index: { totalItems: Number.NaN, queryLatencyP95Ms: Number.POSITIVE_INFINITY },
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("total items=—");
    expect(out.stdout).toContain("query p95=—");
  });

  it("shows '—' placeholders when totalItems and queryLatencyP95Ms are not numbers", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [],
        index: { totalItems: "many", queryLatencyP95Ms: null },
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("total items=—");
    expect(out.stdout).toContain("query p95=—");
  });

  it("skips 'Items by service' section when itemCountByService is null", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [],
        index: { totalItems: 3, queryLatencyP95Ms: 5, itemCountByService: null },
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("Items by service:");
  });

  it("skips 'Items by service' section when itemCountByService is an array", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [],
        index: { totalItems: 3, queryLatencyP95Ms: 5, itemCountByService: ["a", "b"] },
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).not.toContain("Items by service:");
  });

  it("prints 'Items by service' when itemCountByService is a plain object", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [],
        index: {
          totalItems: 20,
          queryLatencyP95Ms: 8,
          itemCountByService: { github: 10, gitlab: 10 },
        },
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(out.stdout).toContain("Items by service:");
    expect(out.stdout).toContain("github: 10");
    expect(out.stdout).toContain("gitlab: 10");
  });
});
