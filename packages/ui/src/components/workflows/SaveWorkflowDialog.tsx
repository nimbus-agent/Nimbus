import { useState } from "react";
import { createIpcClient } from "../../ipc/client";
import type { WorkflowSummary } from "../../ipc/types";
import { draftsFromStepsJson, stepsJsonFromDrafts } from "../../lib/workflow-step-drafts";
import { FormDialog } from "../chrome/FormDialog";
import { StepListEditor } from "./StepListEditor";

interface SaveWorkflowDialogProps {
  readonly initial?: WorkflowSummary;
  /** The names in use. The gateway saves by name, so a new workflow would replace the old one. */
  readonly takenNames: readonly string[];
  readonly onClose: () => void;
  readonly onSaved: () => void;
}

export function SaveWorkflowDialog({
  initial,
  takenNames,
  onClose,
  onSaved,
}: SaveWorkflowDialogProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [steps, setSteps] = useState(() => draftsFromStepsJson(initial?.steps_json ?? "[]"));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A save without a schedule clears it, so the stored one goes back with the save.
  const schedule = initial?.schedule ?? null;
  const scheduleTz = initial?.schedule_tz ?? null;

  async function handleSubmit(e: React.SyntheticEvent) {
    e.preventDefault();
    if (steps === null) return;
    const trimmedName = name.trim();
    if (initial === undefined && takenNames.includes(trimmedName)) {
      setError(`A workflow named "${trimmedName}" exists already. Use Edit to change it.`);
      return;
    }
    const built = stepsJsonFromDrafts(steps);
    if (!built.ok) {
      setError(built.message);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const trimmedDesc = description.trim();
      await createIpcClient().workflowSave({
        name: trimmedName,
        stepsJson: built.stepsJson,
        ...(trimmedDesc ? { description: trimmedDesc } : {}),
        ...(schedule === null ? {} : { schedule }),
        ...(scheduleTz === null ? {} : { scheduleTz }),
      });
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <FormDialog
      label="Save workflow"
      title={initial ? "Edit Workflow" : "New Workflow"}
      widthClass="max-w-lg"
      error={error}
      submitDisabled={submitting || steps === null || name.trim() === ""}
      submitText={submitting ? "Saving…" : "Save"}
      onSubmit={handleSubmit}
      onClose={onClose}
    >
      <label className="flex flex-col gap-1 text-sm">
        <span>Name</span>
        <input
          aria-label="Workflow name"
          className="border rounded px-2 py-1"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          readOnly={!!initial}
        />
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span>Description (optional)</span>
        <input
          aria-label="Workflow description"
          className="border rounded px-2 py-1"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>

      {schedule !== null && (
        <p className="text-sm text-[var(--color-fg-muted)]">
          Runs on a schedule: {scheduleTz === null ? schedule : `${schedule} (${scheduleTz})`}.
          Saving keeps it.
        </p>
      )}

      <div className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Steps</span>
        {steps === null ? (
          <p>
            The steps of this workflow cannot be read here, so it cannot be saved from this app.
          </p>
        ) : (
          <StepListEditor steps={steps} onChange={setSteps} />
        )}
      </div>
    </FormDialog>
  );
}
