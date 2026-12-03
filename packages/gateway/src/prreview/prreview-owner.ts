import type { Database } from "bun:sqlite";

import { resolveSelfPerson } from "../agents/_lib/self-person.ts";
import { loadNimbusUserFromConfigDir } from "../config/nimbus-toml.ts";

/**
 * The owner's person id for the pre-review brief's review notes: the SAME identity source `agents.oncall`,
 * the on-call push and the morning briefing use (`[user] me_person_id` in `nimbus.toml`, then
 * `resolveSelfPerson`'s git e-mail and OS user-name fallbacks). Never throws: a failure is `null`, and the
 * brief then quotes no review at all (fail closed).
 */
export async function resolvePrereviewOwner(
  db: Database,
  configDir: string | undefined,
): Promise<string | null> {
  try {
    const user = configDir === undefined ? {} : loadNimbusUserFromConfigDir(configDir);
    const r = await resolveSelfPerson(
      db,
      user.mePersonId === undefined ? {} : { override: user.mePersonId },
    );
    return r.personId;
  } catch {
    return null;
  }
}
