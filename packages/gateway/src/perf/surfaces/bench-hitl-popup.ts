import { spawnAndCaptureMarker } from "../process-spawn-bench.ts";
import type { BenchRunOptions } from "../types.ts";
import {
  DESKTOP_SAMPLES_PER_RUN,
  DESKTOP_TIMEOUT_MS,
  type DesktopRunOptions,
  requireDesktopApp,
} from "./bench-desktop-app.ts";

/**
 * The popup's paint of the synthetic request, in ms since the shell created the popup
 * (`bench_marks.rs` `popup_mark_line`). Ends at the line break, so a chunk boundary inside the
 * number cannot cut it short.
 */
export const POPUP_PAINT_MARKER = /\[desktop\] hitl-popup-paint (\d+(?:\.\d+)?)\r?\n/;

/**
 * S5: the HITL popup's own open → paint time, as the app measured it, over one synthetic request
 * (never sent to a gateway). Not the gateway → shell → popup hop, and not the app's start.
 */
export async function runHitlPopupOnce(
  _opts: BenchRunOptions,
  runOpts: DesktopRunOptions = {},
): Promise<number[]> {
  const app = requireDesktopApp(runOpts);
  const samples: number[] = [];
  const launch = {
    cmd: app,
    args: ["--bench-hitl-popup"],
    marker: POPUP_PAINT_MARKER,
    env: { NIMBUS_BENCH: "1" },
    timeoutMs: DESKTOP_TIMEOUT_MS,
    ...(runOpts.spawn !== undefined && { spawn: runOpts.spawn }),
  };
  for (let i = 0; i < (runOpts.samples ?? DESKTOP_SAMPLES_PER_RUN); i++) {
    const hit = await spawnAndCaptureMarker(launch); // NOSONAR S9382: each sample is a fresh app launch; overlapping launches would skew the popup paint time being measured
    const ms = Number.parseFloat(hit.match[1] ?? "");
    if (!Number.isFinite(ms)) throw new Error(`unreadable popup paint marker: ${hit.match[0]}`);
    samples.push(ms);
  }
  return samples;
}
