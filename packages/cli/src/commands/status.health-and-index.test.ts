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
