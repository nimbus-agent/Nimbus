import type { WorkflowStep } from "./workflow-steps.ts";

/** What a step is called where a person reads it: its label, or its number from 1. */
export function stepLabelOf(step: WorkflowStep, stepIndex: number): string {
  return step.label ?? `step-${String(stepIndex + 1)}`;
}
