import type { ReactNode } from "react";
import { useIpcQuery } from "../../hooks/useIpcQuery";
import { findingText } from "./finding-text";
import { asIncidentFindings } from "./guards";
import { safeText, stamp } from "./safe";

/** Read-only (IC10b): the open findings of the expectation radar and the anomaly baseline (IC8). */
export function IncidentFindings(): ReactNode {
  const { data, error } = useIpcQuery<unknown>("incident.findings", 60_000, { limit: 50 });
  const res = asIncidentFindings(data);
  if (error !== null && res === null) {
    return (
      <p role="alert" className="text-sm">
        {`Could not load the findings: ${safeText(error)}. From a terminal: nimbus incident findings`}
      </p>
    );
  }
  if (res === null) return null;
  return (
    <section aria-label="Findings" className="space-y-1">
      <h2 className="text-sm font-medium">Findings</h2>
      {res.findings.length === 0 ? (
        <p className="text-xs text-[var(--color-fg-muted)]">No open findings.</p>
      ) : (
        <ul className="space-y-1 text-xs">
          {res.findings.map((f) => {
            const { headline, figures } = findingText(f);
            return (
              <li key={f.id}>
                {`${headline} (since ${stamp(f.openedAtMs)}, last seen ${stamp(f.lastSeenAtMs)})`}
                <span className="block text-[var(--color-fg-muted)]">{figures}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
