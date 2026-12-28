/** The plan of a plan-bound write, shown in full. */

import type { ReactNode } from "react";
import { readPlan } from "./plan.ts";

/**
 * The plan, shown in FULL: ONE `<pre>` text node (no per-line elements, no collapse, never cut)
 * inside a bounded scroll box. The gateway's own footer is the last line, so none is added here.
 * Text nodes only (I8). Malformed input is an error and nothing else.
 */
export function PlanView({ raw }: { readonly raw: unknown }): ReactNode {
  if (raw === undefined) return null;
  const plan = readPlan(raw);
  if (plan === undefined) {
    return (
      <p
        data-testid="connector-write-plan-error"
        role="alert"
        className="text-sm text-[var(--color-error)]"
      >
        The plan could not be displayed in full, so it cannot be approved here. Reject it.
      </p>
    );
  }
  return (
    <section data-testid="connector-write-plan" className="flex flex-col gap-1">
      <h3 className="text-sm font-semibold">Plan</h3>
      {plan.sha256 !== undefined && (
        <p className="text-xs text-[var(--color-fg-muted)] break-all">SHA-256: {plan.sha256}</p>
      )}
      <div className="max-h-96 overflow-auto rounded border border-[var(--color-border)] p-2">
        <pre
          data-testid="connector-write-plan-text"
          className="whitespace-pre-wrap break-words font-mono text-xs"
        >
          {plan.lines.join("\n")}
        </pre>
      </div>
    </section>
  );
}
