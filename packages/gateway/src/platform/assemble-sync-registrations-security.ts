import type { Database } from "bun:sqlite";
import { createFirehydrantSyncable } from "../connectors/firehydrant-sync.ts";
import { createGitguardianSyncable } from "../connectors/gitguardian-sync.ts";
import { createOktaSyncable } from "../connectors/okta-sync.ts";
import { createSemgrepSyncable } from "../connectors/semgrep-sync.ts";
import { createWizSyncable } from "../connectors/wiz-sync.ts";
import { identityEventStore } from "../identity-events/store.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";

/** The security scanners on the phase-3 bundle (Semgrep, Wiz, GitGuardian), FireHydrant and Okta: moved out of `assemble-sync-registrations.ts`, which is over its size limit. */
export function registerSecuritySyncables(
  syncScheduler: Pick<SyncScheduler, "register">,
  phase3: () => Promise<void>,
  db: Database,
): void {
  syncScheduler.register(createSemgrepSyncable({ ensureSemgrepMcpRunning: phase3 }));
  syncScheduler.register(createWizSyncable({ ensureWizMcpRunning: phase3 }));
  syncScheduler.register(createGitguardianSyncable({ ensureGitguardianMcpRunning: phase3 }));
  syncScheduler.register(createFirehydrantSyncable({ ensureFirehydrantMcpRunning: phase3 }));
  // Okta's events go to a table of their own (I72), so its sync is the one that is handed the database.
  syncScheduler.register(
    createOktaSyncable({
      ensureOktaMcpRunning: phase3,
      openStore: (signal) => identityEventStore(db, signal),
    }),
  );
}
