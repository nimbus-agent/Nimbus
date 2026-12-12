import type { ReactNode } from "react";

interface Props {
  readonly profile: string;
  readonly aggregateHealth: "normal" | "amber" | "red";
  /** Connectors in `error`/`unauthenticated` (red) and `degraded`/`rate_limited` (amber). */
  readonly redConnectors?: number;
  readonly amberConnectors?: number;
}

function dotColour(h: Props["aggregateHealth"]): string {
  switch (h) {
    case "normal":
      return "bg-[var(--color-ok)]";
    case "amber":
      return "bg-[var(--color-amber)]";
    case "red":
      return "bg-[var(--color-error)]";
  }
}

function connectorCount(n: number): string {
  return n === 1 ? "1 connector" : `${n} connectors`;
}

/**
 * Red and amber come from connector health alone (a stopped gateway has its own banner), so the
 * pill says which connectors, not "unavailable": the 2026-12-12 Windows smoke pass read
 * "unavailable" with the gateway up and three Google connectors needing a sign-in.
 */
function statusText(h: Props["aggregateHealth"], red: number, amber: number): string {
  if (h === "red") {
    if (red === 0) return "needs attention";
    return `${connectorCount(red)} ${red === 1 ? "needs" : "need"} attention`;
  }
  if (h === "amber") return amber === 0 ? "degraded" : `${connectorCount(amber)} degraded`;
  return "all healthy";
}

export function ProfileHealthPill({
  profile,
  aggregateHealth,
  redConnectors = 0,
  amberConnectors = 0,
}: Props): ReactNode {
  return (
    <span className="inline-flex items-center gap-2 text-xs text-[var(--color-fg-muted)] bg-[var(--color-bg)] border border-[var(--color-border)] rounded-full px-3 py-1">
      <span>{profile}</span>
      <span>·</span>
      <span
        aria-hidden="true"
        className={`inline-block w-2 h-2 rounded-full ${dotColour(aggregateHealth)}`}
      />
      <span>{statusText(aggregateHealth, redConnectors, amberConnectors)}</span>
    </span>
  );
}
