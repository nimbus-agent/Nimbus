import { describe, expect, test } from "bun:test";
import type { BenchRunOptions } from "../types.ts";
import { FIRST_PAINT_MARKER, runDashboardFirstPaintOnce } from "./bench-dashboard-first-paint.ts";
import { DESKTOP_APP_UNSET_REASON } from "./bench-desktop-app.ts";
import { fakeAppSpawn } from "./testing/bench-desktop-fake.ts";

const OPTS: BenchRunOptions = { runs: 1, runner: "local-dev" };

describe("S3 dashboard first paint (Phase 9 slice 5c-2)", () => {
  test("launches the named app under NIMBUS_BENCH=1 and times each launch to the marker", async () => {
    const fake = fakeAppSpawn(["[desktop] first-paint\n"]);
    const samples = await runDashboardFirstPaintOnce(OPTS, {
      env: { NIMBUS_BENCH_DESKTOP_APP: "/apps/nimbus-desktop" },
      spawn: fake.spawn,
      samples: 2,
    });
    expect(samples).toHaveLength(2);
    for (const s of samples) expect(s).toBeGreaterThanOrEqual(0);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.cmd).toEqual(["/apps/nimbus-desktop"]);
    expect(fake.calls[0]?.env?.["NIMBUS_BENCH"]).toBe("1");
  });

  test("with no app named it refuses with the stub reason (bench-cli stubs it before this)", async () => {
    await expect(
      runDashboardFirstPaintOnce(OPTS, { env: { NIMBUS_BENCH_DESKTOP_APP: "  " } }),
    ).rejects.toThrow(DESKTOP_APP_UNSET_REASON);
  });

  test("the marker is the shell's line", () => {
    expect(FIRST_PAINT_MARKER.test("[desktop] first-paint")).toBe(true);
    expect(FIRST_PAINT_MARKER.test("[desktop] hitl-popup-paint 3")).toBe(false);
  });
});
