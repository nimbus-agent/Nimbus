import { describe, expect, test } from "bun:test";
import type { BenchRunOptions } from "../types.ts";
import { POPUP_PAINT_MARKER, runHitlPopupOnce } from "./bench-hitl-popup.ts";
import { fakeAppSpawn } from "./testing/bench-desktop-fake.ts";

const OPTS: BenchRunOptions = { runs: 1, runner: "local-dev" };
const ENV = { NIMBUS_BENCH_DESKTOP_APP: "/apps/nimbus-desktop" };

describe("S5 HITL popup paint (Phase 9 slice 5c-2)", () => {
  test("takes the app's own measurement from the marker, not the launch time", async () => {
    const fake = fakeAppSpawn(["[desktop] first-paint\n", "[desktop] hitl-popup-paint 123.4\n"]);
    const samples = await runHitlPopupOnce(OPTS, { env: ENV, spawn: fake.spawn, samples: 1 });
    expect(samples).toEqual([123.4]);
    expect(fake.calls[0]?.cmd).toEqual(["/apps/nimbus-desktop", "--bench-hitl-popup"]);
  });

  test("a chunk boundary inside the number does not cut it short", async () => {
    const fake = fakeAppSpawn(["[desktop] hitl-popup-paint 12", "3.45\n"]);
    expect(await runHitlPopupOnce(OPTS, { env: ENV, spawn: fake.spawn, samples: 1 })).toEqual([
      123.45,
    ]);
  });

  test("an app that exits before its marker (a running copy took over) fails plainly", async () => {
    const fake = fakeAppSpawn([], 0);
    await expect(
      runHitlPopupOnce(OPTS, { env: ENV, spawn: fake.spawn, samples: 1 }),
    ).rejects.toThrow(/exited with code 0 before marker matched/);
  });

  test("the marker needs its line break", () => {
    expect(POPUP_PAINT_MARKER.exec("[desktop] hitl-popup-paint 12")).toBeNull();
    expect(POPUP_PAINT_MARKER.exec("[desktop] hitl-popup-paint 12.5\r\n")?.[1]).toBe("12.5");
  });
});
