import type { Database } from "bun:sqlite";
import { defaultRunGitConfigUserEmail } from "../agents/_lib/self-person.ts";
import { loadNimbusGuardFromConfigDir } from "../config/nimbus-toml/guard.ts";
import { rememberGuardOwnInputs, setGuardContext } from "./guard-context.ts";
import { loadOwnDomains } from "./own-domains.ts";

/** Sets the guard context once the salt and the index exist; call before anything can write an item. */
export async function bootGuardContext(
  db: Database,
  configDir: string,
  salt: Uint8Array,
  sidecarStops: Array<() => void> = [],
): Promise<void> {
  const configured = loadNimbusGuardFromConfigDir(configDir).ownDomains;
  const git = (await defaultRunGitConfigUserEmail())?.trim();
  const gitEmail = git === undefined || git === "" ? null : git;
  rememberGuardOwnInputs(configured, gitEmail);
  setGuardContext({ salt, own: loadOwnDomains(db, configured, gitEmail) });
  // Torn down with the other module-level state at gateway shutdown (`disposeSidecars`).
  sidecarStops.push(() => setGuardContext(undefined));
}
