/** Reads the V125 tables. */
import type { Database } from "bun:sqlite";
import type { OktaAccessRun, OktaAccessState, StoredAssignment, StoredOktaApp } from "./types.ts";

type AppRow = Omit<StoredOktaApp, "heldBack" | "assignments"> & { readonly held: number };

export function readOktaAccessRun(db: Database): OktaAccessRun | undefined {
  const row = db
    .query<OktaAccessRun, []>(
      `SELECT origin, log_next AS logNext, log_read_to AS logReadTo, covered_from AS coveredFrom,
         sso_seen_on AS ssoSeenOn, log_gap AS logGap, apps_at AS appsAt, apps_gap AS appsGap,
         other_apps AS otherApps, notice_at AS noticeAt
       FROM okta_access_run`,
    )
    .get();
  return row ?? undefined;
}

/** Undefined before the first run. */
export function readOktaAccess(db: Database): OktaAccessState | undefined {
  const run = readOktaAccessRun(db);
  if (run === undefined) return undefined;
  const byApp = new Map<string, StoredAssignment[]>();
  const assignments = db
    .query<StoredAssignment & { appId: string }, []>(
      `SELECT app_id AS appId, user_id AS userId, user_name AS userName, scope, status,
         created_at AS createdAt, first_seen_at AS firstSeenAt, last_used_on AS lastUsedOn
       FROM okta_access_assignment ORDER BY app_id, user_id`,
    )
    .all();
  for (const { appId, ...assignment } of assignments) {
    const list = byApp.get(appId);
    if (list === undefined) byApp.set(appId, [assignment]);
    else list.push(assignment);
  }
  const apps = db
    .query<AppRow, []>(
      `SELECT app_id AS appId, label, mode, assigned_at AS assignedAt, gap, held_back AS held,
         noticed_at AS noticedAt
       FROM okta_access_app ORDER BY app_id`,
    )
    .all()
    .map(({ held, ...app }) => ({
      ...app,
      heldBack: held === 1,
      assignments: byApp.get(app.appId) ?? [],
    }));
  return { run, apps };
}
