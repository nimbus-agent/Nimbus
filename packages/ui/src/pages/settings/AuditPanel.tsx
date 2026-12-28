import { useSearchParams } from "react-router";
import { AuditFilterChips } from "../../components/settings/audit/AuditFilterChips";
import { PanelError } from "../../components/settings/PanelError";
import { PanelHeader } from "../../components/settings/PanelHeader";
import { StaleChip } from "../../components/settings/StaleChip";
import { useNimbusStore } from "../../store";
import { AuditTable } from "./audit/AuditTable";
import { type ToastState, useAuditActions } from "./audit/useAuditActions";
import { useAuditRows } from "./audit/useAuditRows";

function toastColorClass(kind: "success" | "error" | "info"): string {
  if (kind === "success") return "bg-green-700";
  if (kind === "error") return "bg-red-700";
  return "bg-blue-700";
}

function VerifyToast({
  toast,
  onDismiss,
}: {
  readonly toast: ToastState;
  readonly onDismiss: () => void;
}) {
  const colorClass = toastColorClass(toast.kind);
  return (
    <div
      role="status"
      aria-live="polite"
      className={`mt-3 rounded px-3 py-2 text-sm text-white flex items-start justify-between ${colorClass}`}
    >
      <span data-testid="audit-toast-text">{toast.text}</span>
      <button type="button" aria-label="Dismiss" onClick={onDismiss} className="ml-2 underline">
        ×
      </button>
    </div>
  );
}

export function AuditPanel() {
  const [searchParams] = useSearchParams();
  const runIdFilter = searchParams.get("runId");

  const connectionState = useNimbusStore((s) => s.connectionState);
  const filter = useNimbusStore((s) => s.auditFilter);
  const summary = useNimbusStore((s) => s.auditSummary);
  const inFlight = useNimbusStore((s) => s.auditActionInFlight);
  const setFilter = useNimbusStore((s) => s.setAuditFilter);
  const resetFilter = useNimbusStore((s) => s.resetAuditFilter);
  const offline = connectionState === "disconnected";
  const writeDisabled = offline || inFlight;

  const { listError, refetchList, totalCount, availableServices, rows } = useAuditRows(runIdFilter);
  const { toast, setToast, exportError, setExportError, onVerify, onExport } = useAuditActions();

  return (
    <section className="p-6 space-y-3">
      <PanelHeader
        title="Audit"
        description="Tamper-evident BLAKE3-chained audit log. Up to 1,000 most recent rows shown; verify or export the full chain below."
        livePill={offline ? <StaleChip /> : undefined}
      />

      {summary !== null && (
        <div className="text-xs text-[var(--color-text-muted)]">
          Total rows: {summary.total} · approved: {summary.byOutcome.approved ?? 0} · rejected:{" "}
          {summary.byOutcome.rejected ?? 0} · auto: {summary.byOutcome.not_required ?? 0}
        </div>
      )}

      <AuditFilterChips
        filter={filter}
        availableServices={availableServices}
        onChange={setFilter}
        onReset={resetFilter}
        disabled={offline}
      />

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onVerify}
          disabled={writeDisabled}
          className="px-3 py-1.5 text-sm rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
        >
          Verify chain
        </button>
        <button
          type="button"
          onClick={onExport}
          disabled={writeDisabled}
          className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
        >
          Export…
        </button>
        <span className="text-xs text-[var(--color-text-muted)]">
          {rows.length} of {totalCount} rows
        </span>
      </div>

      {listError !== null && (
        <PanelError
          message={`Failed to load audit log: ${listError}`}
          onRetry={() => refetchList()}
        />
      )}
      {exportError !== null && (
        <PanelError
          message={`Export failed: ${exportError}`}
          onRetry={() => setExportError(null)}
        />
      )}
      {toast !== null && <VerifyToast toast={toast} onDismiss={() => setToast(null)} />}

      {runIdFilter !== null && rows.length === 0 && (
        <p
          data-testid="audit-runid-banner"
          className="text-sm text-[var(--color-warning-text)] bg-[var(--color-warning-bg)] rounded p-3 my-2"
        >
          No audit entries found for run <code>{runIdFilter}</code>. It may have been pruned from
          the operational run history; the audit log row survives if it was ever created.
        </p>
      )}

      <AuditTable rows={rows} runIdFilter={runIdFilter} />
    </section>
  );
}
