/**
 * Every text a migration stores, shows or records as a legacy service's paused reason, and the one
 * way it pauses that service.
 */

import type { Database } from "bun:sqlite";
import { RegistryError } from "@nimbus-dev/registry-format";
import {
  defaultSyncIntervalMsForService,
  normalizeConnectorServiceId,
} from "../../connectors/connector-catalog.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { reapproveSuffix } from "../../platform/register-extension-sync.ts";
import { setPaused, upsertSchedulerRegistration } from "../../sync/scheduler-store.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";

// ---- paused reasons ------------------------------------------------------------------------------

export const RETRY = "`nimbus connector migrate retry`";

/** The paused reason while the owner's decision is pending (the brief's wording, verbatim). */
export function awaitingApprovalReason(displayName: string, migrationId: string): string {
  return `${displayName} moved to an extension — run \`nimbus connector migrate accept ${migrationId}\` or answer it on the Marketplace page of the desktop app (Pending migrations)`;
}

export function failedReason(error: string): string {
  return error.includes(RETRY) ? error : `${error} — run ${RETRY}`;
}

/*
 * An extension id that is already installed. None of these texts ever says "remove it": removing a
 * bound extension (`nimbus extension remove`) purges every item under the legacy id and the legacy
 * credential, so that advice would destroy exactly what the migration exists to keep.
 */

/** Installed, but not bound to this entry (another source or publisher, or it no longer verifies). */
export function notOfficialText(entry: ContinuityEntry): string {
  const name = displayNameOf(entry);
  return `${entry.extensionId} already installed, but not as the official ${name} extension this release moves ${name} to; your ${name} items are untouched — inspect it with \`nimbus extension list\``;
}

/**
 * Installed and bound, but its run grant is missing or no longer covers the legacy credential (C10:
 * approved before the binding existed) or the installed version (an update, ruling B39). Ends with
 * the registrar's stale-grant hint, so the re-approval itself resumes the legacy service.
 */
export function staleGrantText(entry: ContinuityEntry): string {
  const name = displayNameOf(entry);
  return `${entry.extensionId} is installed, but its run approval is missing or out of date (given before this release or before an update); your ${name} items are untouched — ${reapproveSuffix(entry.extensionId)}`;
}

/** An error's message, or the thrown value as text. */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The text a failed prepare records: an install that raced the fetch, else the error's message. */
export function prepareFailureText(entry: ContinuityEntry, e: unknown): string {
  if (e instanceof RegistryError && e.code === "ERR_REGISTRY_ALREADY_INSTALLED") {
    return `${entry.extensionId} was installed while this migration was being prepared — run ${RETRY} to check it again`;
  }
  return errorText(e);
}

/** C12: the runtime is off, so a migration could never be accepted. Nothing is fetched. */
export function runtimeOffReason(displayName: string): string {
  return `${displayName} moved to an extension, and the extension runtime is off (\`[extensions] runtime = false\`) — turn it on, then run ${RETRY}`;
}

export function declinedReason(displayName: string): string {
  return `${displayName} stays off: moving it to an extension was declined (your items are kept) — run ${RETRY} to change your mind`;
}

const DEFAULT_PAUSED_INTERVAL_MS = 600_000;

function intervalFor(serviceId: string): number {
  const known = normalizeConnectorServiceId(serviceId);
  return known === null ? DEFAULT_PAUSED_INTERVAL_MS : defaultSyncIntervalMsForService(known);
}

/**
 * The ONE way the migration pauses a legacy service. Upserts the `scheduler_state` row first —
 * `setPaused` alone is an UPDATE and silently does nothing when no row exists — then sets
 * `paused = 1` and records the reason on the health row, where `connector status`, `nimbus doctor`
 * and the desktop read it. An existing row keeps its cursor and interval.
 */
export function pauseLegacyService(
  db: Database,
  serviceId: string,
  reason: string,
  now: number = Date.now(),
): void {
  upsertSchedulerRegistration(db, serviceId, intervalFor(serviceId), now, false);
  setPaused(db, serviceId, true);
  transitionHealth(db, serviceId, { type: "paused", reason });
}

// ---- the consent payload -------------------------------------------------------------------------

export function displayNameOf(entry: ContinuityEntry): string {
  return entry.displayName ?? entry.legacyServiceId;
}
