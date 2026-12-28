import type { Database } from "bun:sqlite";

import { dbRun, escapeIdentifier } from "../db/write.ts";
import { writesBlameLines } from "../security/blame-store.ts";
import type { PersonSyncHints } from "./person-types.ts";

type AccountField = Exclude<keyof PersonSyncHints, "displayName" | "canonicalEmail">;

/** Where each account of a person is stored, and the services whose sync names people by it. */
const ACCOUNTS: Readonly<Record<AccountField, readonly [column: string, ...services: string[]]>> = {
  githubLogin: ["github_login", "github"],
  gitlabLogin: ["gitlab_login", "gitlab"],
  slackHandle: ["slack_handle", "slack"],
  linearMemberId: ["linear_member_id", "linear"],
  jiraAccountId: ["jira_account_id", "jira", "confluence"],
  notionUserId: ["notion_user_id", "notion"],
  bitbucketUuid: ["bitbucket_uuid", "bitbucket"],
  microsoftUserId: ["microsoft_user_id", "teams"],
  discordUserId: ["discord_user_id", "discord"],
  mondayUserId: ["monday_user_id", "monday"],
};

/**
 * The people no other service knows: they have no account at one, no item of one names them as its author, and the
 * graph ties them to no node of one (whoever an incident was assigned to authored nothing; a person is always at the
 * `from` end). Whoever nothing names any more and has no account goes with any service, because nothing else would
 * ever delete them. Reads the same before the service's own rows are deleted and after: `?2` is 0 for a service
 * whose blame lines say who owns which file, because that goes with it. `?1` is the service id.
 */
function noOtherServiceKnows(serviceId: string): string {
  const noOtherAccount = Object.values(ACCOUNTS)
    .filter(([, ...services]) => !services.includes(serviceId))
    .map(([column]) => `${escapeIdentifier(column)} IS NULL`);
  return `${noOtherAccount.join(" AND ")}
  AND NOT EXISTS (SELECT 1 FROM item i WHERE i.author_id = person.id AND i.service <> ?1)
  AND NOT EXISTS (
    SELECT 1 FROM graph_entity me
      JOIN graph_relation r ON r.from_id = me.id
      JOIN graph_entity other ON other.id = r.to_id
     WHERE me.type = 'person' AND me.external_id = person.id AND other.service IS NOT ?1
       AND (r.type <> 'owns' OR ?2 = 1)
  )`;
}

const parametersFor = (serviceId: string): [string, number] => [
  serviceId,
  writesBlameLines(serviceId) ? 0 : 1,
];

/** How many people `prunePeopleAfterServiceRemoval` will delete, asked before anything is deleted. */
export function countPeopleOfServiceOnly(db: Database, serviceId: string): number {
  const row = db
    .query(`SELECT COUNT(*) AS c FROM person WHERE ${noOtherServiceKnows(serviceId)}`)
    .get(...parametersFor(serviceId)) as { c: number };
  return row.c;
}

/** Takes the service's account off everyone, except off those whom another service still names by it. */
function forgetAccountsOfService(db: Database, serviceId: string): void {
  for (const [column, ...services] of Object.values(ACCOUNTS)) {
    if (!services.includes(serviceId)) continue;
    const others = services.filter((service) => service !== serviceId);
    dbRun(
      db,
      `UPDATE person SET ${escapeIdentifier(column)} = NULL
        WHERE NOT EXISTS (SELECT 1 FROM item i
                           WHERE i.author_id = person.id AND i.service IN (${others.map(() => "?").join(", ")}))`,
      others,
    );
  }
}

/** Forgets every person's account at the service, and the people no other service knows. */
export function prunePeopleAfterServiceRemoval(db: Database, serviceId: string): void {
  forgetAccountsOfService(db, serviceId);
  dbRun(db, `DELETE FROM person WHERE ${noOtherServiceKnows(serviceId)}`, parametersFor(serviceId));
}
