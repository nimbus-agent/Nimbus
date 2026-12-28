/** The line saying the model asked for an action. */

import type { ReactNode } from "react";

/**
 * The fixed line the CLI prompt also prints: the gateway sets `requestedBy: "model"` only for an
 * action the model asked for (its top-level origin), so only that exact value draws it.
 */
export function RequestedByModel({
  details,
}: {
  readonly details: Record<string, unknown>;
}): ReactNode {
  if (details["requestedBy"] !== "model") return null;
  return (
    <p data-testid="hitl-requested-by" className="text-sm font-semibold">
      Requested by: the model
    </p>
  );
}
