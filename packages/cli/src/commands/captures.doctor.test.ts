import { describe, expect, test } from "bun:test";
import { doctorCapturesLines, parseStatus } from "./captures-format.ts";
import { doctorPrintCaptures } from "./doctor-core.ts";
import { fake } from "./testing/captures.test-helpers.ts";

describe("doctor", () => {
  const BASE = {
    enabled: true,
    kinds: ["note"],
    pending: 0,
    maxPending: 100,
    maxPerHour: 30,
    refusedSinceStart: {},
    actionEnabled: false,
    actionPending: 0,
    actionMaxPending: 0,
    actionExpiringWithinHour: 0,
  };

  test("disabled → nothing printed, exit 0", () => {
    expect(doctorCapturesLines({ ...BASE, enabled: false, disabledReason: "config" })).toEqual({
      lines: [],
      exit: 0,
    });
  });

  test("enabled quiet → one ok line", () => {
    expect(doctorCapturesLines(BASE).lines).toEqual([
      "[ok] MCP capture sink: on (kinds: note). Review with `nimbus captures`.",
    ]);
  });

  test("pending below the cap → info line, exit 0", () => {
    const r = doctorCapturesLines({ ...BASE, pending: 3 });
    expect(r.exit).toBe(0);
    expect(r.lines.join("\n")).toContain("3 captures awaiting review");
  });

  test("queue full → warning, exit 1", () => {
    const r = doctorCapturesLines({ ...BASE, pending: 100 });
    expect(r.exit).toBe(1);
    expect(r.lines.join("\n")).toContain("capture queue full (100/100)");
  });

  test("approve_in = desktop → an info line, and the waiting count points at the app", () => {
    const status = { ...BASE, actionEnabled: true, actionMaxPending: 10, actionPending: 2 };
    const text = (approveIn?: string): string =>
      doctorCapturesLines(
        parseStatus({ ...status, ...(approveIn === undefined ? {} : { approveIn }) }),
      ).lines.join("\n");
    expect(text("desktop")).toContain("approved only in the desktop app");
    expect(text("desktop")).toContain("— Approvals page, Nimbus app");
    for (const other of [undefined, "anywhere"]) {
      expect(text(other)).not.toContain("desktop app");
      expect(text(other)).toContain("— nimbus approvals");
    }
  });

  test("refusals since start → info line naming codes and counts, but exit 0 (history, not a fault)", () => {
    const r = doctorCapturesLines({ ...BASE, refusedSinceStart: { ERR_CAPTURE_RATE_LIMITED: 4 } });
    expect(r.exit).toBe(0);
    expect(r.lines.join("\n")).toContain("[info]");
    expect(r.lines.join("\n")).toContain("ERR_CAPTURE_RATE_LIMITED×4");
  });

  test("policy lock-off → info line, exit 0", () => {
    expect(doctorCapturesLines({ ...BASE, enabled: false, disabledReason: "policy" })).toEqual({
      lines: ["[info] MCP capture sink: locked off by org policy (mcp_capture)."],
      exit: 0,
    });
  });

  test("config_error → warning, exit 1", () => {
    const r = doctorCapturesLines({ ...BASE, enabled: false, disabledReason: "config_error" });
    expect(r.exit).toBe(1);
    expect(r.lines[0]).toContain("[mcp_sink] is invalid");
  });

  test("doctorPrintCaptures: Method not found is quiet", async () => {
    const { client } = fake(() => {
      throw Object.assign(new Error("nope"), { code: -32601 });
    });
    expect(await doctorPrintCaptures(client)).toBe(0);
  });

  test("doctorPrintCaptures: other RPC failure and malformed response warn, exit 1", async () => {
    const a = fake(() => {
      throw new Error("down");
    });
    expect(await doctorPrintCaptures(a.client)).toBe(1);
    const b = fake(() => "garbage");
    expect(await doctorPrintCaptures(b.client)).toBe(1);
  });

  test("doctorPrintCaptures: healthy status exits 0", async () => {
    const { client } = fake(() => ({
      ...BASE,
      refusedSinceStart: { X: "bad", ERR_A: 1 },
      disabledReason: "config",
    }));
    expect(await doctorPrintCaptures(client)).toBe(0);
  });
});

describe("captures accept — act door", () => {
  test("doctor: action pending line", () => {
    const { lines } = doctorCapturesLines({
      enabled: true,
      kinds: ["action"],
      pending: 0,
      maxPending: 100,
      maxPerHour: 30,
      refusedSinceStart: {},
      actionEnabled: true,
      actionPending: 3,
      actionMaxPending: 10,
      actionExpiringWithinHour: 1,
    });
    expect(lines).toContain(
      "[info] MCP capture sink: 3 agent-proposed actions awaiting review (1 expire within 1h) — nimbus approvals",
    );
  });

  test("doctor: action queue full → warning, exit 1 (mirrors the native queue-full line)", () => {
    const { lines, exit } = doctorCapturesLines({
      enabled: true,
      kinds: ["action"],
      pending: 0,
      maxPending: 100,
      maxPerHour: 30,
      refusedSinceStart: {},
      actionEnabled: true,
      actionPending: 10,
      actionMaxPending: 10,
      actionExpiringWithinHour: 0,
    });
    expect(exit).toBe(1);
    expect(lines).toContain(
      "[warn] MCP capture sink: action queue full (10/10): new action proposals are being refused — nimbus approvals",
    );
    expect(lines.some((l) => l.includes("awaiting review"))).toBe(false);
  });

  test("doctor: an older gateway's status (no action fields) parses to act door off, no line", () => {
    const st = parseStatus({
      enabled: true,
      kinds: ["note"],
      pending: 0,
      maxPending: 100,
      maxPerHour: 30,
    });
    expect(st).toMatchObject({
      actionEnabled: false,
      actionPending: 0,
      actionMaxPending: 0,
      actionExpiringWithinHour: 0,
    });
    expect(doctorCapturesLines(st).lines).toEqual([
      "[ok] MCP capture sink: on (kinds: note). Review with `nimbus captures`.",
    ]);
  });
});
