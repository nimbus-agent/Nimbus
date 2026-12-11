/**
 * Phase 9 slice 5c-2: report a painted page to the shell for perf surfaces S3 (dashboard first
 * paint) and S5 (HITL popup paint). The shell ignores the report unless the app runs under
 * `NIMBUS_BENCH=1`, and judges the window itself, so a report is harmless in a normal run.
 */
import { invoke } from "@tauri-apps/api/core";

export type PaintKind = "dashboard" | "hitl-popup";

/** The S5 synthetic request's id (`bench_marks.rs` `BENCH_REQUEST_ID`). */
export const BENCH_REQUEST_ID = "bench-hitl-popup";

/**
 * After the next two animation frames, so the frame that shows the content has been painted (one
 * frame only reaches the frame being prepared), tell the shell. Returns a cancel for the effect's
 * cleanup; a failed or refused call is ignored.
 */
export function reportPaint(kind: PaintKind): () => void {
  let cancelled = false;
  let inner = 0;
  const outer = requestAnimationFrame(() => {
    if (cancelled) return;
    inner = requestAnimationFrame(() => {
      if (cancelled) return;
      invoke("bench_paint", { kind }).catch(() => undefined);
    });
  });
  return () => {
    cancelled = true;
    cancelAnimationFrame(outer);
    if (inner !== 0) cancelAnimationFrame(inner);
  };
}
