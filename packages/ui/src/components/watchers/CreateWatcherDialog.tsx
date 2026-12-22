/** The Create Watcher form's fields. */

import { FormDialog } from "../chrome/FormDialog";
import { ACTION_TYPES, CONDITION_TYPES, type ConditionType } from "./condition-types";
import { GraphConditionBuilder } from "./GraphConditionBuilder";
import { useCreateWatcherForm } from "./useCreateWatcherForm";

interface CreateDialogProps {
  onClose: () => void;
  onCreated: () => void;
}

export function CreateWatcherDialog({ onClose, onCreated }: Readonly<CreateDialogProps>) {
  const form = useCreateWatcherForm(onCreated);

  return (
    <FormDialog
      label="Create watcher"
      title="Create Watcher"
      widthClass="max-w-md"
      error={form.error}
      submitDisabled={form.submitDisabled}
      submitText={form.submitting ? "Creating…" : "Create"}
      onSubmit={form.handleSubmit}
      onClose={onClose}
    >
      <label className="flex flex-col gap-1 text-sm">
        <span>Name</span>
        <input
          aria-label="Watcher name"
          className="border rounded px-2 py-1"
          value={form.name}
          onChange={(e) => form.setName(e.target.value)}
          required
        />
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span>Condition type</span>
        <select
          aria-label="Condition type"
          className="border rounded px-2 py-1"
          value={form.conditionType}
          onChange={(e) => form.setConditionType(e.target.value as ConditionType)}
        >
          {CONDITION_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span>Condition JSON</span>
        <textarea
          aria-label="Condition JSON"
          className="border rounded px-2 py-1 font-mono text-xs"
          rows={3}
          value={form.conditionJson}
          onChange={(e) => form.setConditionJson(e.target.value)}
        />
      </label>

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          aria-label="Narrow with a graph predicate"
          checked={form.useGraphPredicate}
          onChange={(e) => form.setUseGraphPredicate(e.target.checked)}
        />
        <span>Narrow with a graph predicate</span>
      </label>

      {form.useGraphPredicate && (
        <GraphConditionBuilder
          value={form.graphFields}
          onChange={form.setGraphFields}
          candidateRelations={form.candidateRelations}
        />
      )}

      <label className="flex flex-col gap-1 text-sm">
        <span>Action type</span>
        <select
          aria-label="Action type"
          className="border rounded px-2 py-1"
          value={form.actionType}
          onChange={(e) => form.setActionType(e.target.value)}
        >
          {ACTION_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span>Action JSON</span>
        <textarea
          aria-label="Action JSON"
          className="border rounded px-2 py-1 font-mono text-xs"
          rows={3}
          value={form.actionJson}
          onChange={(e) => form.setActionJson(e.target.value)}
        />
      </label>
    </FormDialog>
  );
}
