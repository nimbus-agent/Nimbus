import { type SpawnAndTimeOptions, spawnAndTimeToMarker } from "../process-spawn-bench.ts";
import type { BenchRunOptions } from "../types.ts";
import {
  DESKTOP_SAMPLES_PER_RUN,
  DESKTOP_TIMEOUT_MS,
  type DesktopRunOptions,
  requireDesktopApp,
} from "./bench-desktop-app.ts";

/** The dashboard's first painted frame (`bench_marks.rs` `FIRST_PAINT_MARK`). */
export const FIRST_PAINT_MARKER = /\[desktop\] first-paint/;

/**
 * S3: wall time from launching the built app to its dashboard's first painted frame, the desktop
 * twin of S4 (TUI first paint). Each sample is a fresh launch; the bench kills the app after it.
 */
export async function runDashboardFirstPaintOnce(
  _opts: BenchRunOptions,
  runOpts: DesktopRunOptions = {},
): Promise<number[]> {
  const app = requireDesktopApp(runOpts);
  const samples: number[] = [];
  const launch: SpawnAndTimeOptions = {
    cmd: app,
    args: [],
    mode: "marker",
    marker: FIRST_PAINT_MARKER,
    env: { NIMBUS_BENCH: "1" },
    timeoutMs: DESKTOP_TIMEOUT_MS,
    ...(runOpts.spawn !== undefined && { spawn: runOpts.spawn }),
  };
  for (let i = 0; i < (runOpts.samples ?? DESKTOP_SAMPLES_PER_RUN); i++) {
    samples.push(await spawnAndTimeToMarker(launch)); // NOSONAR S9382: each sample is a fresh app launch; overlapping launches would skew the first-paint time being measured
  }
  return samples;
}
