import type { Database } from "bun:sqlite";

import { githubLoginPersonId } from "../agents/_lib/github-login-person.ts";
import { resolveSelfPerson } from "../agents/_lib/self-person.ts";
import { loadNimbusUserFromConfigDir } from "../config/nimbus-toml.ts";

/**
 * The owner's person ids for the pre-review brief's review notes, as a set:
 *
 * - the self person, from the SAME identity source `agents.oncall`, the on-call push and the morning briefing
 *   use (`[user] me_person_id` in `nimbus.toml`, then `resolveSelfPerson`'s git e-mail and OS user-name
 *   fallbacks);
 * - the person whose GitHub login is the GitHub connector's authenticated login (`githubLoginPersonId`).
 *   Review rows are authored by the person their GitHub login resolves to, which need not be the self person.
 *
 * Never throws: a member that fails to resolve is left out, and an empty set quotes no review at all (fail
 * closed).
 */
export async function resolvePrereviewOwner(
  db: Database,
  configDir: string | undefined,
): Promise<readonly string[]> {
  const ids = new Set<string>();
  try {
    const user = configDir === undefined ? {} : loadNimbusUserFromConfigDir(configDir);
    const r = await resolveSelfPerson(
      db,
      user.mePersonId === undefined ? {} : { override: user.mePersonId },
    );
    if (r.personId !== null) ids.add(r.personId);
  } catch {
    // unresolved: the GitHub login may still name the owner
  }
  const viaLogin = githubLoginPersonId(db);
  if (viaLogin !== null) ids.add(viaLogin);
  return [...ids];
}
