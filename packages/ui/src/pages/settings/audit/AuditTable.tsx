import { useCallback } from "react";
import { List, type RowComponentProps } from "react-window";
import type { useAuditRows } from "./useAuditRows";

const ROW_HEIGHT = 32;
const LIST_HEIGHT = 480;

function outcomeClass(outcome: string): string {
  if (outcome === "rejected") return "text-[var(--color-danger-text)] font-medium";
  if (outcome === "approved" || outcome === "standing_approved") {
    return "text-[var(--color-ok)] font-medium";
  }
  return "text-[var(--color-text-muted)]";
}

/** The virtualised table; the rows of the run named by `runIdFilter` are highlighted. */
export function AuditTable({
  rows,
  runIdFilter,
}: {
  readonly rows: ReturnType<typeof useAuditRows>["rows"];
  readonly runIdFilter: string | null;
}) {
  const Row = useCallback(
    ({ index, style, ariaAttributes }: RowComponentProps) => {
      const row = rows[index];
      if (!row) return null;
      const isMatch = runIdFilter !== null && row.runId === runIdFilter;
      return (
        <div
          {...ariaAttributes}
          style={style}
          className={`grid grid-cols-[180px_120px_1fr_100px] items-center px-3 text-xs border-b border-[var(--color-border)]${isMatch ? " bg-[var(--color-warning-bg)]" : ""}`}
          data-testid="audit-row"
          aria-current={isMatch ? "true" : undefined}
        >
          <span className="font-mono text-[var(--color-text-muted)]">{row.tsIso}</span>
          <span className="font-medium">{row.service}</span>
          <span>{row.action}</span>
          <span className={outcomeClass(row.outcome)}>{row.outcome}</span>
        </div>
      );
    },
    [rows, runIdFilter],
  );

  return (
    <div className="border border-[var(--color-border)] rounded">
      <div className="grid grid-cols-[180px_120px_1fr_100px] px-3 py-1.5 text-xs font-semibold border-b border-[var(--color-border)] bg-[var(--color-bg-subtle)]">
        <span>Timestamp</span>
        <span>Service</span>
        <span>Action</span>
        <span>Outcome</span>
      </div>
      <List
        style={{ height: LIST_HEIGHT, width: "100%" }}
        rowCount={rows.length}
        rowHeight={ROW_HEIGHT}
        rowComponent={Row}
        rowProps={{}}
      />
    </div>
  );
}
