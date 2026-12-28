/** The progress of the running pull, or that it has gone quiet. */

import type { ReactNode } from "react";
import type { LlmPullProgressPayload } from "../../../../ipc/types";
import { pullPercent } from "../../../../lib/pull-percent";

function pullStatusText(
  pullStalled: boolean,
  activeRow: LlmPullProgressPayload | undefined,
  percent: number,
): ReactNode {
  if (pullStalled) return <span className="text-[var(--color-warning-text)]">Connecting…</span>;
  if (activeRow !== undefined)
    return (
      <span>
        {activeRow.status} · {percent}%
      </span>
    );
  return null;
}

export function PullProgressBar({
  stalled,
  row,
}: {
  readonly stalled: boolean;
  readonly row: LlmPullProgressPayload | undefined;
}) {
  const percent = pullPercent(row);
  return (
    <div className="mb-4">
      <div className="w-full h-2 rounded-full bg-[var(--color-border)] overflow-hidden">
        <progress
          value={percent}
          max={100}
          aria-valuenow={percent}
          className="h-full bg-[var(--color-accent)]"
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="mt-1 text-xs text-[var(--color-text-muted)]">
        {pullStatusText(stalled, row, percent)}
      </div>
    </div>
  );
}
