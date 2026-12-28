import { fetchAppleCalendarEvents } from "../connectors/_lib/apple-caldav-fetch.ts";
import { fetchImapMessages } from "../connectors/_lib/imap-client.ts";
import { createAppleSyncable } from "../connectors/apple-sync.ts";
import { createFastmailSyncable } from "../connectors/fastmail-sync.ts";
import { createImapSyncable } from "../connectors/imap-sync.ts";
import { createProtonmailSyncable } from "../connectors/protonmail-sync.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";
import { syncNeedsNoChild } from "../sync/types.ts";

/** The mail and calendar connectors (IMAP, Fastmail, Protonmail, Apple): moved out of `assemble-sync-registrations.ts`, which is over its size limit. */
export function registerMailSyncables(syncScheduler: Pick<SyncScheduler, "register">): void {
  syncScheduler.register(
    createImapSyncable({
      ensureImapMcpRunning: syncNeedsNoChild,
      fetchMessages: fetchImapMessages,
    }),
  );
  syncScheduler.register(
    createFastmailSyncable({
      ensureFastmailMcpRunning: syncNeedsNoChild,
    }),
  );
  syncScheduler.register(
    createProtonmailSyncable({
      ensureProtonmailMcpRunning: syncNeedsNoChild,
      fetchMessages: fetchImapMessages,
    }),
  );
  syncScheduler.register(
    createAppleSyncable({
      ensureAppleMcpRunning: syncNeedsNoChild,
      fetchMessages: fetchImapMessages,
      fetchEvents: fetchAppleCalendarEvents,
    }),
  );
}
