import { Fragment, useState } from "react";
import { ListTable } from "../components/chrome/ListTable";
import { SaveWorkflowDialog } from "../components/workflows/SaveWorkflowDialog";
import { WorkflowRunHistoryDrawer } from "../components/workflows/WorkflowRunHistoryDrawer";
import { useConfirm } from "../hooks/useConfirm";
import { useIpcQuery } from "../hooks/useIpcQuery";
import { createIpcClient } from "../ipc/client";
import type { WorkflowListResult, WorkflowRunResult, WorkflowSummary } from "../ipc/types";
import { useNimbusStore } from "../store";

/** Why a run that answered did not succeed: its last failed step is the one that stopped it. */
function failedRunReason(result: WorkflowRunResult): string {
  const failed = result.stepResults?.findLast((s) => s.status === "error");
  return failed?.error ?? "no reason was given";
}

interface WorkflowRowProps {
  readonly workflow: WorkflowSummary;
  readonly dryRun: boolean;
  readonly disabled: boolean;
  readonly onRun: (w: WorkflowSummary) => void;
  readonly onEdit: (w: WorkflowSummary) => void;
  readonly onDelete: (w: WorkflowSummary) => void;
  readonly onToggleHistory: (name: string) => void;
}

function WorkflowRow({
  workflow,
  dryRun,
  disabled,
  onRun,
  onEdit,
  onDelete,
  onToggleHistory,
}: WorkflowRowProps) {
  return (
    <tr>
      <td className="py-2 px-3 font-medium">{workflow.name}</td>
      <td className="py-2 px-3 text-sm text-[var(--color-fg-muted)]">
        {workflow.description ?? "—"}
      </td>
      <td className="py-2 px-3 flex gap-2">
        <button
          type="button"
          aria-label={`Run workflow ${workflow.name}`}
          disabled={disabled}
          onClick={() => onRun(workflow)}
          className="px-2 py-0.5 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] text-xs disabled:opacity-40"
        >
          {dryRun ? "Dry run" : "Run"}
        </button>
        <button
          type="button"
          aria-label={`Edit workflow ${workflow.name}`}
          disabled={disabled}
          onClick={() => onEdit(workflow)}
          className="px-2 py-0.5 rounded border text-xs disabled:opacity-40"
        >
          Edit
        </button>
        <button
          type="button"
          aria-label={`Delete workflow ${workflow.name}`}
          disabled={disabled}
          onClick={() => onDelete(workflow)}
          className="px-2 py-0.5 rounded text-[var(--color-danger-text)] text-xs disabled:opacity-40"
        >
          Delete
        </button>
        <button
          type="button"
          aria-label={`Show history for ${workflow.name}`}
          disabled={disabled}
          onClick={() => onToggleHistory(workflow.name)}
          className="px-2 py-0.5 rounded border text-xs disabled:opacity-40"
        >
          History
        </button>
      </td>
    </tr>
  );
}

export function Workflows() {
  const connectionState = useNimbusStore((s) => s.connectionState);
  const offline = connectionState !== "connected";

  const { data, error, isLoading, refetch } = useIpcQuery<WorkflowListResult>(
    "workflow.list",
    30_000,
  );

  const [showSave, setShowSave] = useState<WorkflowSummary | "new" | null>(null);
  const [dryRun, setDryRun] = useState(false);
  const [actionInFlight, setActionInFlight] = useState<string | null>(null);
  const [openHistoryForName, setOpenHistoryForName] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const confirm = useConfirm();

  function reportFailure(action: "Run" | "Delete", name: string, reason: unknown) {
    const text = reason instanceof Error ? reason.message : String(reason);
    setFailure(`${action} of ${name} failed: ${text}`);
  }

  async function handleRun(w: WorkflowSummary) {
    if (actionInFlight) return;
    setFailure(null);
    setActionInFlight(w.name);
    try {
      const result = await createIpcClient().workflowRun({ name: w.name, dryRun });
      if (result.status === "error") reportFailure("Run", w.name, failedRunReason(result));
    } catch (err) {
      reportFailure("Run", w.name, err);
    } finally {
      setActionInFlight(null);
    }
  }

  async function handleDelete(w: WorkflowSummary) {
    const ok = await confirm({
      title: `Delete workflow "${w.name}"?`,
      description: "The workflow is deleted. This cannot be undone.",
      confirmLabel: "Delete",
    });
    if (!ok) return;
    setFailure(null);
    setActionInFlight(w.name);
    try {
      await createIpcClient().workflowDelete(w.name);
      refetch();
    } catch (err) {
      reportFailure("Delete", w.name, err);
    } finally {
      setActionInFlight(null);
    }
  }

  function openSave(target: WorkflowSummary | "new") {
    setFailure(null);
    setShowSave(target);
  }

  function toggleHistory(name: string) {
    setFailure(null);
    setOpenHistoryForName(openHistoryForName === name ? null : name);
  }

  return (
    <div className="p-6 flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Workflows</h1>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-sm select-none">
            <input
              type="checkbox"
              aria-label="Dry run"
              checked={dryRun}
              onChange={(e) => setDryRun(e.target.checked)}
            />
            <span>Dry run</span>
          </label>
          <button
            type="button"
            disabled={offline}
            onClick={() => openSave("new")}
            className="px-3 py-1 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] text-sm disabled:opacity-40"
          >
            New workflow
          </button>
        </div>
      </div>

      {failure !== null && (
        <p role="alert" className="text-[var(--color-danger-text)] text-sm">
          {failure}
        </p>
      )}

      <ListTable
        isLoading={isLoading}
        error={error}
        headers={["Name", "Description", "Actions"]}
        rows={data?.workflows.map((w) => (
          <Fragment key={w.id}>
            <WorkflowRow
              workflow={w}
              dryRun={dryRun}
              disabled={offline || actionInFlight !== null}
              onRun={handleRun}
              onEdit={openSave}
              onDelete={handleDelete}
              onToggleHistory={toggleHistory}
            />
            {openHistoryForName === w.name && (
              <WorkflowRunHistoryDrawer
                workflowName={w.name}
                onClose={() => setOpenHistoryForName(null)}
                colSpan={3}
              />
            )}
          </Fragment>
        ))}
      />

      {confirm.modal}
      {showSave !== null && (
        <SaveWorkflowDialog
          {...(showSave === "new" ? {} : { initial: showSave })}
          takenNames={data?.workflows.map((w) => w.name) ?? []}
          onClose={() => setShowSave(null)}
          onSaved={() => {
            setShowSave(null);
            refetch();
          }}
        />
      )}
    </div>
  );
}
