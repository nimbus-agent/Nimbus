import type { Database } from "bun:sqlite";
import { updateWorkflowRunStepRow } from "./workflow-store.ts";

/** Records how a step ended, on its step row. */
export function finishStepRow(
  p: { readonly db: Database },
  runId: string,
  stepIndex: number,
  status: string,
  detail: unknown,
): void {
  updateWorkflowRunStepRow(p.db, runId, stepIndex, {
    status,
    resultJson: JSON.stringify(detail),
    finishedAt: Date.now(),
  });
}
