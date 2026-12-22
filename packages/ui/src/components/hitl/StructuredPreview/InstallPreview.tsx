/** The approval view of `extension.install`. */

import type { ReactNode } from "react";
import { asText } from "../payload-read";
import { PreviewRows } from "./preview-rows";
import { BadgeAndNotes, NOTE_FIELDS, readNotes, readPublisherBadge } from "./publisher";

/** Fields `InstallPreview` renders as the badge or a note; everything else is shown generically. */
const INSTALL_RENDERED = new Set([
  "verifiedPublisher",
  "publisherBadge",
  "networkReach",
  "fileAccess",
  "baseline",
  "tested",
  "history",
  "checked",
  "evidenceScope",
  ...NOTE_FIELDS,
]);

const INSTALL_EVIDENCE_ROWS: ReadonlyArray<{
  readonly key: string;
  readonly id: string;
  readonly label: string;
}> = [
  { key: "baseline", id: "install-baseline", label: "Baseline" },
  { key: "tested", id: "install-tested", label: "Tested" },
  { key: "history", id: "install-history", label: "History" },
  { key: "checked", id: "install-checked", label: "Checked" },
];

/** What the gateway states about the package; absent lines (an older gateway) are simply not drawn. */
function InstallEvidence({ details }: { readonly details: Record<string, unknown> }): ReactNode {
  const rows = INSTALL_EVIDENCE_ROWS.filter((r) => asText(details[r.key]) !== undefined);
  const scope = asText(details["evidenceScope"]);
  if (rows.length === 0 && scope === undefined) return null;
  return (
    <section data-testid="install-evidence" className="text-sm">
      <h3 className="font-semibold">What is known about it</h3>
      {rows.map((r) => (
        <p key={r.key} data-testid={r.id}>
          {r.label}: {asText(details[r.key])}
        </p>
      ))}
      {scope !== undefined && (
        <p data-testid="install-evidence-scope" className="text-[var(--color-fg-muted)]">
          {scope}
        </p>
      )}
    </section>
  );
}

/**
 * `extension.install`: the verified-publisher badge and the notes first, then EVERY other field the
 * gateway sent, generically — a new field can never be hidden from the owner. Not renderer-callable
 * (I7), but a CLI-started install's consent can still reach this popup.
 */
export function InstallPreview({
  details,
}: {
  readonly details: Record<string, unknown>;
}): ReactNode {
  const rest = Object.fromEntries(
    Object.entries(details).filter(([k]) => !INSTALL_RENDERED.has(k)),
  );
  return (
    <div data-testid="install-preview" className="flex flex-col gap-3">
      <BadgeAndNotes badge={readPublisherBadge(details)} notes={readNotes(details)} />
      {(asText(details["networkReach"]) !== undefined ||
        asText(details["fileAccess"]) !== undefined) && (
        <section data-testid="install-access" className="text-sm">
          <h3 className="font-semibold">What this install can reach here</h3>
          {asText(details["networkReach"]) !== undefined && (
            <p data-testid="install-network-reach">Network: {asText(details["networkReach"])}</p>
          )}
          {asText(details["fileAccess"]) !== undefined && (
            <p data-testid="install-file-access">Files: {asText(details["fileAccess"])}</p>
          )}
        </section>
      )}
      <InstallEvidence details={details} />
      <PreviewRows record={rest} depth={0} />
    </div>
  );
}
