import { emptyPromptDraft, type StepDraft } from "../../lib/workflow-step-drafts";

interface StepListEditorProps {
  readonly steps: readonly StepDraft[];
  readonly onChange: (steps: StepDraft[]) => void;
}

export function StepListEditor({ steps, onChange }: StepListEditorProps) {
  function update(next: StepDraft) {
    onChange(steps.map((s) => (s.id === next.id ? next : s)));
  }

  function remove(index: number) {
    const next = steps.filter((_, i) => i !== index);
    onChange(next.length > 0 ? next : [emptyPromptDraft()]);
  }

  return (
    <div className="flex flex-col gap-3">
      {steps.map((step, index) => (
        <div
          key={step.id}
          className="border rounded p-3 flex flex-col gap-2 bg-[var(--color-bg-subtle)]"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--color-fg-muted)]">
              Step {index + 1}
            </span>
            <button
              type="button"
              aria-label={`Remove step ${index + 1}`}
              onClick={() => remove(index)}
              className="text-[var(--color-danger-text)] text-xs"
            >
              Remove
            </button>
          </div>

          {step.kind === "prompt" ? (
            <label className="flex flex-col gap-1 text-sm">
              <span>Prompt</span>
              <textarea
                aria-label={`Step ${index + 1} prompt`}
                placeholder="What should Nimbus do in this step?"
                className="border rounded px-2 py-1 text-sm"
                rows={3}
                value={step.prompt}
                onChange={(e) => update({ ...step, prompt: e.target.value })}
              />
            </label>
          ) : (
            <label className="flex flex-col gap-1 text-sm">
              <span>Step (JSON)</span>
              <textarea
                aria-label={`Step ${index + 1} (JSON)`}
                className="border rounded px-2 py-1 font-mono text-xs"
                rows={6}
                value={step.json}
                onChange={(e) => update({ ...step, json: e.target.value })}
              />
            </label>
          )}
        </div>
      ))}

      <button
        type="button"
        onClick={() => onChange([...steps, emptyPromptDraft()])}
        className="self-start px-3 py-1 rounded border text-sm"
      >
        Add step
      </button>
    </div>
  );
}
