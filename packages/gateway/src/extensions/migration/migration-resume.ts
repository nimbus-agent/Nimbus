/** Resuming a legacy service once its extension has taken over, from evaluate and from accept. */

import type { Database } from "bun:sqlite";
import type { ExtensionRow } from "../../automation/extension-store.ts";
import { enableSuffix } from "../../platform/register-extension-sync.ts";
import { resumeOrPauseForConfinement as resumeUnlessPreflightRefuses } from "../../sync/scheduler.ts";
import { pauseLegacyService } from "./migration-reasons.ts";

export function createMigrationResume(deps: {
  readonly db: Database;
  readonly scheduler: Parameters<typeof resumeUnlessPreflightRefuses>[0];
  readonly now: () => number;
}): {
  resumeOrPauseForConfinement(legacyServiceId: string): void;
  resumeInstalled(legacyServiceId: string, row: ExtensionRow): void;
} {
  const db = deps.db;

  /**
   * Resume the legacy service — unless the syncable now registered under it would refuse its first
   * run (the sandbox cannot confine the extension, or its preflight throws: fail closed). Then the
   * service is paused HERE with the reason that run's preflight would record, byte for byte (it
   * names `nimbus connector resume <legacy>`), so whoever reads the status right after accept — the
   * CLI's `migrate accept` — sees the pause rather than a sync that will never run. The same
   * decision the sync registrar takes when it lifts a re-approve / enable pause.
   */
  const resumeOrPauseForConfinement = (legacyServiceId: string): void => {
    // The shared scheduler helper, imported under another name only because this closure keeps
    // its own (callers and reviews grep for it).
    resumeUnlessPreflightRefuses(deps.scheduler, legacyServiceId);
  };

  /**
   * After a row was finished `approved` for an extension already installed: resume the legacy
   * service — unless the owner disabled the extension, which then would sync nothing. That pause
   * names `extension enable`, and the sync registrar resumes on registering after it (as it does
   * after a re-approval), so enabling the extension resumes the sync.
   */
  const resumeInstalled = (legacyServiceId: string, row: ExtensionRow): void => {
    if (row.enabled === 1) {
      resumeOrPauseForConfinement(legacyServiceId);
      return;
    }
    pauseLegacyService(
      db,
      legacyServiceId,
      `${row.id} is installed but disabled — ${enableSuffix(row.id)}`,
      deps.now(),
    );
  };

  return { resumeOrPauseForConfinement, resumeInstalled };
}
