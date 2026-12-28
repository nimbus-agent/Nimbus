/** What an update installs beside the new version, and the connectors the owner must connect. */

import type { ReactNode } from "react";
import type { AddedPackageView, AutoUpdatePayload, Permissions } from "./auto-update-payload";

/**
 * The CLI plan text's publisher words: `publisher <id> (<16-char fingerprint>…), verified` (or
 * `unverified`), or `unsigned`. 16 characters, as the CLI shows them: 4 are too few to compare.
 */
function addedPublisherText(
  publisher: { id: string; fingerprint: string } | null,
  verified: boolean,
): string {
  if (publisher === null) return "unsigned";
  return `publisher ${publisher.id} (${publisher.fingerprint.slice(0, 16)}…), ${verified ? "verified" : "unverified"}`;
}

function AddedPackageItem({ p }: { readonly p: AddedPackageView }): ReactNode {
  if (p.unreadable) {
    return <span className="text-[var(--color-danger-text)]">unreadable package entry</span>;
  }
  return (
    <>
      <code>
        {p.id}@{p.version}
      </code>{" "}
      — {p.registry === null ? "a local folder" : `registry ${p.registry}`} —{" "}
      {addedPublisherText(p.publisher, p.publisherBadge !== undefined)}
      {p.starterPack && " — starter pack (no code to run)"}
      {p.publisherBadge !== undefined && (
        <div className="text-xs text-[var(--color-ok)]">{p.publisherBadge}</div>
      )}
      {p.publisherChangeNote !== undefined && (
        <div className="text-xs text-[var(--color-warning-text)]">{p.publisherChangeNote}</div>
      )}
      <div className="text-xs">{permissionsText(p.permissions)}</div>
    </>
  );
}

function listOrNone(values: readonly string[]): string {
  return values.length === 0 ? "none" : values.join(", ");
}

/** One line per axis, as the CLI's plan text shows a package's permissions. */
function permissionsText(p: Permissions): string {
  return `network: ${listOrNone(p.network)} · read: ${listOrNone(p.filesystem.read)} · write: ${listOrNone(p.filesystem.write)}`;
}

/**
 * What the update installs alongside the new version, and the connectors the owner must connect:
 * the same facts the CLI's plan text shows (spec § 4), so a desktop approval never hides a package.
 */
export function AddedByUpdate({ payload }: { readonly payload: AutoUpdatePayload }): ReactNode {
  const added = payload.addedPackages;
  return (
    <>
      {added.length > 0 && (
        <section
          data-testid="auto-update-added-packages"
          className="border rounded p-2 bg-[var(--color-warning-bg)] border-[var(--color-warning-border)]"
        >
          <h3 className="text-sm font-semibold mb-1">This update adds {added.length} package(s)</h3>
          <ul className="list-disc pl-4 text-sm">
            {added.map((p) => (
              <li key={p.key} data-testid="auto-update-added-package">
                <AddedPackageItem p={p} />
              </li>
            ))}
          </ul>
          {payload.addedUnion !== undefined && (
            <p data-testid="auto-update-added-union" className="text-xs mt-1">
              The added packages together: {permissionsText(payload.addedUnion)}
            </p>
          )}
        </section>
      )}
      {payload.needs.length > 0 && (
        <section data-testid="auto-update-needs" className="text-sm">
          <h3 className="font-semibold">Needs</h3>
          <ul className="list-disc pl-4">
            {payload.needs.map((n) => (
              <li key={n.connector}>
                {n.connector}: {n.text}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
