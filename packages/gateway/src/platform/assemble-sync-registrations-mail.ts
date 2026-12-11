import { fetchAppleCalendarEvents } from "../connectors/_lib/apple-caldav-fetch.ts";
import { fetchImapMessages } from "../connectors/_lib/imap-client.ts";
import { createAppleSyncable } from "../connectors/apple-sync.ts";
import { createFastmailSyncable } from "../connectors/fastmail-sync.ts";
import { createImapSyncable } from "../connectors/imap-sync.ts";
import type { LazyConnectorMesh } from "../connectors/lazy-mesh/index.ts";
import { createProtonmailSyncable } from "../connectors/protonmail-sync.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";

/** The mail and calendar connectors (IMAP, Fastmail, Protonmail, Apple): moved out of `assemble-sync-registrations.ts`, which is over its size limit. */
export function registerMailSyncables(
  syncScheduler: Pick<SyncScheduler, "register">,
  connectorMesh: LazyConnectorMesh,
): void {
  syncScheduler.register(
    createImapSyncable({
      ensureImapMcpRunning: () => connectorMesh.ensurePhase3BundleRunning(),
      fetchMessages: fetchImapMessages,
    }),
  );
  syncScheduler.register(
    createFastmailSyncable({
      ensureFastmailMcpRunning: () => connectorMesh.ensurePhase3BundleRunning(),
    }),
  );
  syncScheduler.register(
    createProtonmailSyncable({
      ensureProtonmailMcpRunning: () => connectorMesh.ensurePhase3BundleRunning(),
      fetchMessages: fetchImapMessages,
    }),
  );
  syncScheduler.register(
    createAppleSyncable({
      ensureAppleMcpRunning: () => connectorMesh.ensureAppleRunning(),
      fetchMessages: fetchImapMessages,
      fetchEvents: fetchAppleCalendarEvents,
    }),
  );
}
