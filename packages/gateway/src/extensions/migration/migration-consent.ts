/** What the owner is shown under `extension.migrate`, and what is recorded about who accepted. */

import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import { sortedNames } from "../extension-credentials.ts";
import { describeNetworkReach, type ReachRunner } from "../extension-reach.ts";
import type { ExtensionManifest } from "../manifest.ts";
import { displayNameOf } from "./migration-reasons.ts";
import type { MigrationRow } from "./migration-store.ts";

/**
 * What the owner is shown under `extension.migrate`. Field names avoid every word the consent and
 * audit redactors mask (`key`, `token`, `credential`, `auth`, …): the publisher key's fingerprint is
 * `fingerprint`, as in the install and run prompts. No Vault key and no secret appear anywhere.
 */
export interface MigrationConsentPayload {
  readonly migrationId: string;
  readonly extensionId: string;
  readonly summary: string;
  readonly publisher: { readonly id: string; readonly fingerprint: string };
  readonly version: string;
  readonly network: string;
  /** Present only when the sandbox cannot confine the policy the extension will run under. */
  readonly sandbox?: string;
  readonly readTools: string;
  readonly knownLoss: string;
  /**
   * I46 audit field: whether the accept arrived on the desktop's bridge connection. It rides in the
   * prompt's payload, so the gate's audit row for this decision records it. Audit only: no check
   * anywhere reads it, and it never comes from a caller's params.
   */
  readonly fromRenderer: boolean;
}

/**
 * Where an accept came from, as the IPC layer determined it from the CONNECTION (never a request
 * field). Recorded, never decided on: every check in `accept` is the same for every caller.
 */
export interface MigrationAcceptOrigin {
  readonly fromRenderer: boolean;
}

export type MigrationConsent = (payload: MigrationConsentPayload) => Promise<boolean>;

export function buildConsentPayload(
  row: MigrationRow,
  entry: ContinuityEntry,
  manifest: ExtensionManifest,
  sandbox: ReachRunner,
  confineRefusal: string | null,
  origin: MigrationAcceptOrigin,
): MigrationConsentPayload {
  const name = displayNameOf(entry);
  const network = describeNetworkReach(sandbox, entry.expectedPermissions.network).text;
  const credentialNames = sortedNames(entry.credentials).join(", ");
  return {
    migrationId: row.id,
    extensionId: entry.extensionId,
    summary: `${name} moved out of the built-in set and is now an extension from the official Nimbus registry. Keep it? It needs the same access as before: ${network}, your existing ${name} ${credentialNames}.`,
    publisher: {
      id: manifest.publisher?.id ?? "unsigned",
      fingerprint: publisherKeyFingerprint(entry.publisherKey),
    },
    version: manifest.version,
    network,
    ...(confineRefusal === null
      ? {}
      : { sandbox: `sync will stay paused until the sandbox is fixed: ${confineRefusal}` }),
    readTools: `${name}'s live read tools now need your approval per call and are not offered to the model unless you run \`nimbus extension approve ${entry.extensionId} --model\`; questions are still answered from your index.`,
    knownLoss:
      "A few rare items may not carry over: items dated before 1970, or whose metadata is larger than 64 KiB.",
    fromRenderer: origin.fromRenderer,
  };
}

/** An accept with no stated origin did not come from the renderer (I46's audit field). */
export const NOT_FROM_RENDERER: MigrationAcceptOrigin = { fromRenderer: false };
