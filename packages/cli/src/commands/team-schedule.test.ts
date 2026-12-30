import { describe, expect, test } from "bun:test";
import { SCHEDULE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import {
  parseScheduleArgs,
  parseWhen,
  renderSchedule,
  runScheduleWith,
  runTeamSchedule,
} from "./team-schedule.ts";

const BLOCK = 30 * 60_000;
const NOW = Date.parse("2026-11-23T10:07:00");

describe("parseWhen", () => {
  test("now, relative and ISO forms", () => {
    expect(parseWhen("now", NOW)).toBe(NOW);
    expect(parseWhen("+90m", NOW)).toBe(NOW + 90 * 60_000);
    expect(parseWhen("+6h", NOW)).toBe(NOW + 6 * 3_600_000);
    expect(parseWhen("+3d", NOW)).toBe(NOW + 3 * 86_400_000);
    expect(parseWhen("2026-11-25T09:00", NOW)).toBe(Date.parse("2026-11-25T09:00"));
    expect(parseWhen("2026-11-25T09:00Z", NOW)).toBe(Date.parse("2026-11-25T09:00Z"));
    expect(parseWhen("2026-11-25", NOW)).toBe(Date.parse("2026-11-25T00:00"));
  });
  test.each(["", "tomorrow", "+3w", "11/25/2026", "2026-11-25 09:00", "+d"])("refuses %p", (s) => {
    expect(parseWhen(s, NOW)).toBeUndefined();
  });
});

describe("parseScheduleArgs", () => {
  test("rounds the window inward to whole blocks", () => {
    const a = parseScheduleArgs(
      ["peer:aa", "--from", "now", "--to", "+4h", "--duration", "45", "--json"],
      NOW,
    );
    expect(a?.fromMs).toBe(Math.ceil(NOW / BLOCK) * BLOCK);
    expect(a?.toMs).toBe(Math.floor((NOW + 4 * 3_600_000) / BLOCK) * BLOCK);
    expect(a).toMatchObject({ peerId: "peer:aa", durationMin: 45, json: true });
  });
  test("a missing peer, time or duration is a usage error", () => {
    expect(parseScheduleArgs([], NOW)).toBeUndefined();
    expect(parseScheduleArgs(["--from", "now"], NOW)).toBeUndefined();
    expect(parseScheduleArgs(["p", "--to", "+1h", "--duration", "30"], NOW)).toBeUndefined();
    expect(parseScheduleArgs(["p", "--from", "now", "--to", "+1h"], NOW)).toBeUndefined();
    expect(
      parseScheduleArgs(["p", "--from", "x", "--to", "+1h", "--duration", "30"], NOW),
    ).toBeUndefined();
  });
});

describe("rendering", () => {
  test("slots, none free and each refusal in words", () => {
    const slot = { startMs: NOW, endMs: NOW + BLOCK * 2 };
    expect(renderSchedule({ kind: "ok", durationMs: 30 * 60_000, slots: [slot] })).toContain(
      "Free for both",
    );
    expect(renderSchedule({ kind: "ok", durationMs: 30 * 60_000, slots: [] })).toContain(
      "No 30-minute slot",
    );
    expect(renderSchedule({ kind: "error", error: "declined" })).toContain("did not approve");
    expect(renderSchedule({ kind: "error", error: "mystery" })).toContain("Refused: mystery");
  });
  test("a long list is capped and says how many more", () => {
    const slots = Array.from({ length: 25 }, (_, i) => ({
      startMs: NOW + i * 4 * BLOCK,
      endMs: NOW + i * 4 * BLOCK + BLOCK,
    }));
    expect(renderSchedule({ kind: "ok", durationMs: BLOCK, slots })).toContain("and 5 more");
  });
});

describe("runScheduleWith", () => {
  const deps = (reply: unknown) => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const out: string[] = [];
    const err: string[] = [];
    return {
      calls,
      out,
      err,
      d: {
        nowMs: () => NOW,
        call: async (method: string, params: unknown) => {
          calls.push({ method, params });
          return reply;
        },
        out: (s: string) => out.push(s),
        err: (s: string) => err.push(s),
      },
    };
  };
  const argv = ["peer:aa", "--from", "+1h", "--to", "+5h", "--duration", "30"];
  test("asks over scheduling.ask and exits 0 when a slot exists", async () => {
    const t = deps({
      kind: "ok",
      durationMs: 1_800_000,
      slots: [{ startMs: NOW, endMs: NOW + BLOCK }],
    });
    expect(await runScheduleWith(argv, t.d)).toBe(0);
    expect(t.calls[0]?.method).toBe("scheduling.ask");
    expect(t.calls[0]?.params).toMatchObject({ peerId: "peer:aa", durationMin: 30 });
  });
  test("exits 1 for no slot or a refusal, 2 for a usage error, and --json prints the reply", async () => {
    expect(await runScheduleWith(argv, deps({ kind: "ok", durationMs: 1, slots: [] }).d)).toBe(1);
    const refused = deps({ kind: "error", error: "declined" });
    expect(await runScheduleWith([...argv, "--json"], refused.d)).toBe(1);
    expect(JSON.parse(refused.out.join(""))).toEqual({ kind: "error", error: "declined" });
    const bad = deps({});
    expect(await runScheduleWith(["x"], bad.d)).toBe(2);
    expect(bad.err.join("")).toContain("usage: nimbus team schedule");
    expect(bad.calls).toEqual([]);
  });
});

describe("runTeamSchedule", () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), nowMs: () => NOW },
    };
  };
  const argv = ["peer:aa", "--from", "+1h", "--to", "+5h", "--duration", "30"];
  const withExitCode = async (fn: () => Promise<void>): Promise<number | string | undefined> => {
    const before = process.exitCode;
    // Bun ignores `process.exitCode = undefined`, so an unset code is written as 0.
    process.exitCode = 0;
    try {
      await fn();
      return process.exitCode;
    } finally {
      process.exitCode = before ?? 0;
    }
  };

  test("declares the CLI, asks with a long timeout and sets the exit code", async () => {
    const calls: string[] = [];
    const t = io();
    let seenTimeout: number | undefined;
    const code = await withExitCode(() =>
      runTeamSchedule(
        argv,
        (async (
          fn: (c: never) => Promise<unknown>,
          _p: unknown,
          opts?: { requestTimeoutMs?: number },
        ) => {
          seenTimeout = opts?.requestTimeoutMs;
          return fn({
            call: async (m: string) => {
              calls.push(m);
              return m === "scheduling.ask" ? { kind: "error", error: "declined" } : {};
            },
          } as never);
        }) as never,
        t.io,
      ),
    );
    expect(calls).toEqual(["session.declareKind", "scheduling.ask"]);
    expect(seenTimeout).toBe(SCHEDULE_RPC_TIMEOUT_MS);
    expect(code).toBe(1);
    expect(t.out.join("")).toContain("did not approve");
  });

  test("a gateway that is not running is printed and exits 1", async () => {
    const t = io();
    const code = await withExitCode(() =>
      runTeamSchedule(
        argv,
        (async () => {
          throw new Error("Gateway is not running");
        }) as never,
        t.io,
      ),
    );
    expect(code).toBe(1);
    expect(t.err.join("")).toContain("not running");
  });
});

describe("a run that crosses midnight", () => {
  test("keeps its full end date; a same-day run shows the end time only", () => {
    const start = new Date(2026, 10, 25, 9, 0).getTime();
    const multi = renderSchedule({
      kind: "ok",
      durationMs: BLOCK,
      slots: [{ startMs: start, endMs: new Date(2026, 10, 27, 9, 0).getTime() }],
    });
    expect(multi).toContain("- Fri 2026-11-27 09:00");
    const same = renderSchedule({
      kind: "ok",
      durationMs: BLOCK,
      slots: [{ startMs: start, endMs: start + 2 * BLOCK }],
    });
    expect(same).toContain("2026-11-25 09:00 - 10:00");
  });
});

describe("parseWhen, the ISO date and time parts", () => {
  test.each([
    "2026-11-25T09:00:30",
    "2026-11-25T09:00:30Z",
    "2026-11-25T09:00+02:00",
    "2026-11-25T09:00:30-05:30",
  ])("accepts %p", (s) => {
    expect(parseWhen(s, NOW)).toBe(Date.parse(s));
  });
  test.each([
    "2026-11-25T",
    "2026-11-25T09",
    "2026-11-25T09:00+0200",
    "2026-11-25T09:00:30.5Z",
    "2026-11-2",
    "T09:00",
    "x2026-11-25",
  ])("refuses %p", (s) => {
    expect(parseWhen(s, NOW)).toBeUndefined();
  });
  test("a well-formed spelling of a date that does not exist is refused", () => {
    expect(parseWhen("2026-13-45", NOW)).toBeUndefined();
  });
});

describe("rendering, the edges", () => {
  test("an error code with no text of its own is shown as a refusal", () => {
    expect(renderSchedule({ kind: "error", error: "brand_new_code" } as never)).toBe(
      "Refused: brand_new_code\n",
    );
  });
});
