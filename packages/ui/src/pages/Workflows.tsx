import { Fragment, useState } from "react";
import { ListTable } from "../components/chrome/ListTable";
import { RunWithParamsDialog } from "../components/workflows/RunWithParamsDialog";
import { SaveWorkflowDialog } from "../components/workflows/SaveWorkflowDialog";
import { WorkflowRunHistoryDrawer } from "../components/workflows/WorkflowRunHistoryDrawer";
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
  readonly onRunWithParams: (w: WorkflowSummary) => void;
}

function WorkflowRow({
  workflow,
  dryRun,
  disabled,
  onRun,
  onEdit,
  onDelete,
  onToggleHistory,
  onRunWithParams,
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
        <button
          type="button"
          aria-label={`Run with params for ${workflow.name}`}
          disabled={disabled}
          onClick={() => onRunWithParams(workflow)}
          className="px-2 py-0.5 rounded border text-xs disabled:opacity-40"
        >
          Run with params…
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
  const [paramsDialogFor, setParamsDialogFor] = useState<WorkflowSummary | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  function reportFailure(action: "Run" | "Delete", name: string, reason: unknown) {
    const text = reason instanceof Error ? reason.message : String(reason);
    setFailure(`${action} of ${name} failed: ${text}`);
  }

  function reportRun(name: string, result: WorkflowRunResult) {
    if (result.status === "error") reportFailure("Run", name, failedRunReason(result));
  }

  async function handleRun(w: WorkflowSummary) {
    if (actionInFlight) return;
    setFailure(null);
    setActionInFlight(w.name);
    try {
      reportRun(w.name, await createIpcClient().workflowRun({ name: w.name, dryRun }));
    } catch (err) {
      reportFailure("Run", w.name, err);
    } finally {
      setActionInFlight(null);
    }
  }

  async function handleDelete(w: WorkflowSummary) {
    if (!globalThis.confirm(`Delete workflow "${w.name}"?`)) return;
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

  function openParamsDialog(w: WorkflowSummary) {
    setFailure(null);
    setParamsDialogFor(w);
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
              onRunWithParams={openParamsDialog}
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

      {paramsDialogFor !== null && (
        <RunWithParamsDialog
          workflowName={paramsDialogFor.name}
          dryRun={dryRun}
          onClose={() => setParamsDialogFor(null)}
          onRan={(result) => {
            setParamsDialogFor(null);
            reportRun(paramsDialogFor.name, result);
          }}
        />
      )}
    </div>
  );
}
