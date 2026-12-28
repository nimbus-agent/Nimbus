import { Link } from "react-router";
import { useKeyedLoad } from "../../hooks/useKeyedLoad";
import { createIpcClient } from "../../ipc/client";
import type { WorkflowRunHistoryEntry } from "../../ipc/types";

interface WorkflowRunHistoryDrawerProps {
  readonly workflowName: string;
  readonly onClose: () => void;
  readonly colSpan: number;
}

const HISTORY_LIMIT = 10;

async function loadRuns(workflowName: string): Promise<ReadonlyArray<WorkflowRunHistoryEntry>> {
  return (await createIpcClient().workflowListRuns(workflowName, HISTORY_LIMIT)).runs;
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toLocaleString();
}

function statusColor(status: string, dryRun: boolean): string {
  if (dryRun) return "text-[var(--color-warning-text)] italic";
  if (status === "error") return "text-[var(--color-danger-text)]";
  if (status === "done") return "text-[var(--color-ok)]";
  return "text-[var(--color-fg-muted)]";
}

function formatStatus(status: string, dryRun: boolean): string {
  return dryRun ? `preview (${status})` : status;
}

export function WorkflowRunHistoryDrawer({
  workflowName,
  onClose,
  colSpan,
}: WorkflowRunHistoryDrawerProps) {
  const { data: runs, error } = useKeyedLoad(workflowName, loadRuns);

  return (
    <tr>
      <td colSpan={colSpan} className="py-2 px-3 bg-[var(--color-bg-subtle)]">
        <div className="flex items-center justify-between mb-2">
          <span className="text-sm font-semibold">Last {HISTORY_LIMIT} runs</span>
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-[var(--color-fg-muted)] hover:text-[var(--color-fg)]"
          >
            Close
          </button>
        </div>
        {error && <p className="text-[var(--color-danger-text)] text-xs">{error}</p>}
        {runs === null && !error && (
          <p className="text-xs text-[var(--color-fg-muted)]">Loading…</p>
        )}
        {runs !== null && runs.length === 0 && (
          <p className="text-xs text-[var(--color-fg-muted)]">No runs yet.</p>
        )}
        {runs !== null && runs.length > 0 && (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-[var(--color-fg-muted)]">
                <th className="text-left px-2 py-1">Started</th>
                <th className="text-left px-2 py-1">Duration</th>
                <th className="text-left px-2 py-1">Status</th>
                <th className="text-left px-2 py-1">Audit</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="px-2 py-1 font-mono">{formatTimestamp(r.startedAt)}</td>
                  <td className="px-2 py-1 font-mono">
                    {r.durationMs === null ? "—" : `${r.durationMs} ms`}
                  </td>
                  <td className={`px-2 py-1 ${statusColor(r.status, r.dryRun)}`}>
                    {formatStatus(r.status, r.dryRun)}
                  </td>
                  <td className="px-2 py-1">
                    <Link
                      to={`/settings/audit?runId=${encodeURIComponent(r.id)}`}
                      className="text-[var(--color-accent)] hover:underline"
                    >
                      View audit entry
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </td>
    </tr>
  );
}
