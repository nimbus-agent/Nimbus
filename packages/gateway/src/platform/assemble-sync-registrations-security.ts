import { createGitguardianSyncable } from "../connectors/gitguardian-sync.ts";
import { createSemgrepSyncable } from "../connectors/semgrep-sync.ts";
import { createWizSyncable } from "../connectors/wiz-sync.ts";
import type { SyncScheduler } from "../sync/scheduler.ts";

/** The security scanners on the phase-3 bundle (Semgrep, Wiz, GitGuardian): moved out of `assemble-sync-registrations.ts`, which is over its size limit. */
export function registerSecuritySyncables(
  syncScheduler: Pick<SyncScheduler, "register">,
  phase3: () => Promise<void>,
): void {
  syncScheduler.register(createSemgrepSyncable({ ensureSemgrepMcpRunning: phase3 }));
  syncScheduler.register(createWizSyncable({ ensureWizMcpRunning: phase3 }));
  syncScheduler.register(createGitguardianSyncable({ ensureGitguardianMcpRunning: phase3 }));
}
