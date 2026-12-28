/**
 * A stored workflow's `steps_json` as editor drafts, and back. The shapes are the gateway's
 * (`automation/workflow-steps.ts`); `scripts/ui/workflow-editor-contract.test.ts` holds them equal.
 */

type StepRecord = Readonly<Record<string, unknown>>;

export type StepDraft =
  /** `rest` is the stored step: its label, `when` and other keys go back as they were. */
  | {
      readonly id: string;
      readonly kind: "prompt";
      readonly prompt: string;
      readonly rest: StepRecord;
    }
  | { readonly id: string; readonly kind: "json"; readonly json: string };

export type StepsJsonResult =
  | { readonly ok: true; readonly stepsJson: string }
  | { readonly ok: false; readonly message: string };

let draftCounter = 0;
function newDraftId(): string {
  draftCounter += 1;
  return `step-${String(draftCounter)}`;
}

export function emptyPromptDraft(): Extract<StepDraft, { kind: "prompt" }> {
  return { id: newDraftId(), kind: "prompt", prompt: "", rest: {} };
}

function isRecord(v: unknown): v is StepRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The gateway runs a step with no kind, or kind `run`, as a prompt. */
function isPromptKind(step: StepRecord): boolean {
  return step["kind"] === undefined || step["kind"] === "run";
}

function toDraft(step: StepRecord): StepDraft {
  const run = step["run"];
  if (isPromptKind(step) && typeof run === "string") {
    return { id: newDraftId(), kind: "prompt", prompt: run, rest: step };
  }
  return { id: newDraftId(), kind: "json", json: JSON.stringify(step, null, 2) };
}

/** `null` when the text is not a JSON array of objects: saving over it would lose it. */
export function draftsFromStepsJson(stepsJson: string): StepDraft[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stepsJson);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || !parsed.every(isRecord)) return null;
  return parsed.length === 0 ? [emptyPromptDraft()] : parsed.map(toDraft);
}

function hasText(v: unknown): boolean {
  return typeof v === "string" && v.trim() !== "";
}

/** The step a draft stands for, or the sentence that says why it cannot be saved. */
function toStep(draft: StepDraft, name: string): StepRecord | string {
  if (draft.kind === "prompt") {
    if (!hasText(draft.prompt)) return `${name} has no prompt.`;
    return { ...draft.rest, run: draft.prompt };
  }
  let step: unknown;
  try {
    step = JSON.parse(draft.json);
  } catch {
    return `${name} is not valid JSON.`;
  }
  if (!isRecord(step)) return `${name} is not a JSON object.`;
  // The gateway drops such a step without a word. Every other kind is its decision.
  if (isPromptKind(step) && !hasText(step["run"])) {
    return step["kind"] === undefined
      ? `${name} has no prompt and no kind, so it would never run.`
      : `${name} has no prompt.`;
  }
  return step;
}

export function stepsJsonFromDrafts(drafts: readonly StepDraft[]): StepsJsonResult {
  const steps: StepRecord[] = [];
  for (const [index, draft] of drafts.entries()) {
    const step = toStep(draft, `Step ${String(index + 1)}`);
    if (typeof step === "string") return { ok: false, message: step };
    steps.push(step);
  }
  return { ok: true, stepsJson: JSON.stringify(steps) };
}
