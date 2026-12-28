/** The approval view of an extension update or rollback. */

import type { ReactNode } from "react";
import { AddedByUpdate } from "./AddedByUpdate";
import type { AutoUpdatePayload, SignatureStatus } from "./auto-update-payload";
import { BadgeAndNotes } from "./publisher";

/** The signature chip: about the SIGNATURE only; none on a key conflict (it was never checked). */
function SignatureChip({ status }: { readonly status: SignatureStatus | undefined }): ReactNode {
  if (status === "verified")
    return <span className="text-xs text-[var(--color-ok)]">signature verified</span>;
  if (status === "signature_failed") {
    return <span className="text-xs text-[var(--color-danger-text)]">signature failed</span>;
  }
  return null;
}

function PermissionRow({
  axis,
  added,
  removed,
}: {
  readonly axis: string;
  readonly added: string[];
  readonly removed: string[];
}): ReactNode {
  if (added.length === 0 && removed.length === 0) return null;
  return (
    <tr>
      <td className="py-1 pr-3 text-[var(--color-fg-muted)] align-top text-sm">{axis}</td>
      <td className="py-1 pr-3 align-top text-sm">
        {added.length === 0 ? (
          <span className="text-[var(--color-fg-muted)]">—</span>
        ) : (
          <ul className="list-disc pl-4">
            {added.map((entry) => (
              <li key={entry} className="text-[var(--color-warning-text)]">
                <code>{entry}</code>
              </li>
            ))}
          </ul>
        )}
      </td>
      <td className="py-1 align-top text-sm">
        {removed.length === 0 ? (
          <span className="text-[var(--color-fg-muted)]">—</span>
        ) : (
          <ul className="list-disc pl-4">
            {removed.map((entry) => (
              <li key={entry} className="text-[var(--color-fg-muted)]">
                <code>{entry}</code>
              </li>
            ))}
          </ul>
        )}
      </td>
    </tr>
  );
}

export function AutoUpdatePreview({
  payload,
  direction,
}: {
  readonly payload: AutoUpdatePayload;
  readonly direction: "upgrade" | "downgrade";
}): ReactNode {
  const added = payload.addedPermissions;
  const removed = payload.removedPermissions;
  const wider =
    (added?.network?.length ?? 0) > 0 ||
    (added?.filesystem?.read?.length ?? 0) > 0 ||
    (added?.filesystem?.write?.length ?? 0) > 0;
  return (
    <div data-testid="auto-update-preview" className="flex flex-col gap-3">
      <p className="text-sm">
        {direction === "upgrade" ? "Update extension" : "Roll back extension"}{" "}
        <code>{payload.displayName ?? ""}</code>
      </p>
      <p className="text-sm">
        <strong>{payload.fromVersion ?? ""}</strong> → <strong>{payload.toVersion ?? ""}</strong>{" "}
        {payload.channel !== undefined && (
          <span className="px-1.5 py-0.5 rounded bg-[var(--color-border)] text-xs">
            {payload.channel}
          </span>
        )}{" "}
        <SignatureChip status={payload.signature} />
      </p>
      <BadgeAndNotes badge={payload.badge} notes={payload.notes} />
      {payload.qualityChange !== undefined && (
        <p data-testid="auto-update-quality-change" className="text-sm">
          {payload.qualityChange}
        </p>
      )}
      <AddedByUpdate payload={payload} />
      {(payload.networkReach !== undefined || payload.fileAccess !== undefined) && (
        <section data-testid="auto-update-access" className="text-sm">
          <h3 className="font-semibold">
            {direction === "upgrade"
              ? "What the new version can reach here"
              : "What the restored version can reach here"}
          </h3>
          {payload.networkReach !== undefined && (
            <p data-testid="auto-update-network-reach">Network: {payload.networkReach}</p>
          )}
          {payload.fileAccess !== undefined && (
            <p data-testid="auto-update-file-access">Files: {payload.fileAccess}</p>
          )}
        </section>
      )}
      {payload.changelog !== undefined && payload.changelog !== "" && (
        <details>
          <summary className="text-sm cursor-pointer">Changelog</summary>
          <pre
            data-testid="auto-update-changelog"
            className="text-xs whitespace-pre-wrap bg-[var(--color-bg-subtle)] border rounded p-2 mt-1"
          >
            {payload.changelog}
          </pre>
        </details>
      )}
      {wider && (
        <section
          data-testid="auto-update-permission-diff"
          className="border rounded p-2 bg-[var(--color-warning-bg)] border-[var(--color-warning-border)]"
        >
          <h3 className="text-sm font-semibold mb-1">Permission changes</h3>
          <table className="w-full">
            <thead>
              <tr className="text-[var(--color-fg-muted)] text-xs text-left">
                <th className="pr-3">Axis</th>
                <th className="pr-3">Added</th>
                <th>Removed</th>
              </tr>
            </thead>
            <tbody>
              <PermissionRow
                axis="network"
                added={added?.network ?? []}
                removed={removed?.network ?? []}
              />
              <PermissionRow
                axis="filesystem.read"
                added={added?.filesystem?.read ?? []}
                removed={removed?.filesystem?.read ?? []}
              />
              <PermissionRow
                axis="filesystem.write"
                added={added?.filesystem?.write ?? []}
                removed={removed?.filesystem?.write ?? []}
              />
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
