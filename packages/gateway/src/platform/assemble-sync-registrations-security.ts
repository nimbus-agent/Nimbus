import type { Database } from "bun:sqlite";
import { createFirehydrantSyncable } from "../connectors/firehydrant-sync.ts";
import { createGitguardianSyncable } from "../connectors/gitguardian-sync.ts";
import { createGithubSecuritySyncable } from "../connectors/github-security-sync.ts";
import { createOktaSyncable } from "../connectors/okta-sync.ts";
import { createSemgrepSyncable } from "../connectors/semgrep-sync.ts";
import { createWizSyncable } from "../connectors/wiz-sync.ts";
import { identityEventStore } from "../identity-events/store.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";
import { syncNeedsNoChild } from "../sync/types.ts";

/** The security scanners on the phase-3 bundle (Semgrep, Wiz, GitGuardian), GitHub's own alerts, FireHydrant and Okta: moved out of `assemble-sync-registrations.ts`, which is over its size limit. */
export function registerSecuritySyncables(
  syncScheduler: Pick<SyncScheduler, "register">,
  db: Database,
): void {
  syncScheduler.register(createSemgrepSyncable({ ensureSemgrepMcpRunning: syncNeedsNoChild }));
  syncScheduler.register(createWizSyncable({ ensureWizMcpRunning: syncNeedsNoChild }));
  syncScheduler.register(
    createGitguardianSyncable({ ensureGitguardianMcpRunning: syncNeedsNoChild }),
  );
  // Always, as the others: whether there is a token is asked before each run (`connector-configured.ts`).
  syncScheduler.register(createGithubSecuritySyncable());
  syncScheduler.register(
    createFirehydrantSyncable({ ensureFirehydrantMcpRunning: syncNeedsNoChild }),
  );
  // Okta's events go to a table of their own (I73), so its sync is the one that is handed the database.
  syncScheduler.register(
    createOktaSyncable({
      ensureOktaMcpRunning: syncNeedsNoChild,
      openStore: (signal) => identityEventStore(db, signal),
    }),
  );
}
