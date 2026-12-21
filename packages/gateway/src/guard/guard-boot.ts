import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { defaultRunGitConfigUserEmail } from "../agents/_lib/self-person.ts";
import { loadNimbusGuardFromConfigDir } from "../config/nimbus-toml/guard.ts";
import { markGuardStale } from "./fingerprints.ts";
import { rememberGuardOwnInputs, setGuardContext } from "./guard-context.ts";
import { guardNeedsRebuild, rebuildGuardFingerprints } from "./guard-rebuild.ts";
import { loadOwnDomains } from "./own-domains.ts";

/**
 * Sets the guard context once the salt and the index exist; call before anything can write an item.
 * When the fingerprints were never built, are marked stale, or were made under another salt, they are
 * rebuilt here to completion, so the IPC server never serves a half-built guard.
 */
export async function bootGuardContext(
  db: Database,
  configDir: string,
  salt: Uint8Array,
  sidecarStops: Array<() => void> = [],
  log?: Pick<Logger, "info" | "error">,
): Promise<void> {
  const configured = loadNimbusGuardFromConfigDir(configDir).ownDomains;
  const git = (await defaultRunGitConfigUserEmail())?.trim();
  const gitEmail = git === undefined || git === "" ? null : git;
  rememberGuardOwnInputs(configured, gitEmail);
  const ctx = { salt, own: loadOwnDomains(db, configured, gitEmail) };
  setGuardContext(ctx);
  if (guardNeedsRebuild(db, salt)) {
    const started = Date.now();
    try {
      const res = rebuildGuardFingerprints(db, ctx, {
        onProgress: (done, total) =>
          log?.info(`guard: fingerprinting ${String(done)}/${String(total)} items`),
      });
      log?.info(
        `guard: fingerprints rebuilt (${String(res.items)} items, ${String(res.marked)} customer) in ${String(Date.now() - started)} ms`,
      );
    } catch (e) {
      // The rebuild is one transaction, so the previous rows are intact; the next boot tries again.
      markGuardStale(db);
      log?.error(
        `guard: fingerprint rebuild failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  // Torn down with the other module-level state at gateway shutdown (`disposeSidecars`).
  sidecarStops.push(() => setGuardContext(undefined));
}
