import type { Database } from "bun:sqlite";

import { GITHUB_CURSOR_PREFIX } from "../../connectors/_lib/github/ids.ts";
import { decodeNimbusJsonCursorObject } from "../../connectors/nimbus-json-cursor.ts";
import { findPersonByAccount } from "../../people/person-store.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";

/**
 * The person whose `github_login` is the GitHub connector's authenticated login: the `login` its sync cursor
 * carries (`github-sync.ts` resolves it from `GET /user`). A read of the local index only. Null when the
 * connector never synced, its cursor carries no login, no person has that login, or the read fails.
 *
 * The rows the GitHub connector writes are authored by the person their GitHub login resolves to, which need
 * not be the self person `resolveSelfPerson` finds (git e-mail, OS user name).
 */
export function githubLoginPersonId(db: Database): string | null {
  try {
    const cursor = loadSchedulerState(db, "github")?.cursor ?? null;
    const login = decodeNimbusJsonCursorObject(cursor, GITHUB_CURSOR_PREFIX)?.["login"];
    if (typeof login !== "string" || login === "") return null;
    return findPersonByAccount(db, "githubLogin", login)?.id ?? null;
  } catch {
    return null;
  }
}
