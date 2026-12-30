import type { Database } from "bun:sqlite";

import { dbRun, escapeIdentifier } from "../db/write.ts";
import { writesBlameLines } from "../security/blame-store.ts";
import { ACCOUNT_COLUMNS } from "./person-store.ts";
import type { AccountField } from "./person-types.ts";

/** The services whose sync names people by each account. */
const SERVICES_BY_ACCOUNT: Readonly<Record<AccountField, readonly string[]>> = {
  githubLogin: ["github"],
  gitlabLogin: ["gitlab"],
  slackHandle: ["slack"],
  linearMemberId: ["linear"],
  jiraAccountId: ["jira", "confluence"],
  notionUserId: ["notion"],
  bitbucketUuid: ["bitbucket"],
  microsoftUserId: ["teams"],
  discordUserId: ["discord"],
  mondayUserId: ["monday"],
  azureDevopsId: ["azure_devops"],
};
const ACCOUNTS = (Object.keys(ACCOUNT_COLUMNS) as AccountField[]).map((account) => ({
  column: escapeIdentifier(ACCOUNT_COLUMNS[account]),
  services: SERVICES_BY_ACCOUNT[account],
}));

/** The account ids the tickets are assigned to. Whoever has one may have written nothing, and no graph edge names them. */
const ASSIGNEES = `SELECT a.value FROM item i,
    json_each(CASE WHEN json_valid(i.metadata) THEN i.metadata ELSE '{}' END, '$.assignee_ids') a
  WHERE a.value IS NOT NULL`;

/**
 * The people no other service knows: they have no account at one, no item of one names them as its author, and the
 * graph ties them to no node of one, and no Jira ticket is assigned to them (Confluence names people by the same account) (whoever an incident was assigned to authored nothing; a person is always at the
 * `from` end). Whoever nothing names any more and has no account goes with any service, because nothing else would
 * ever delete them. Reads the same before the service's own rows are deleted and after: `?2` is 0 for a service
 * whose blame lines say who owns which file, because that goes with it. `?1` is the service id.
 */
function noOtherServiceKnows(serviceId: string): string {
  const noOtherAccount = ACCOUNTS.filter(({ services }) => !services.includes(serviceId)).map(
    ({ column }) => `${column} IS NULL`,
  );
  return `${noOtherAccount.join(" AND ")}
  AND NOT EXISTS (SELECT 1 FROM item i WHERE i.author_id = person.id AND i.service <> ?1)
  AND (jira_account_id IS NULL OR jira_account_id NOT IN (${ASSIGNEES} AND i.service = 'jira' AND i.service <> ?1))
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
  for (const { column, services } of ACCOUNTS) {
    if (!services.includes(serviceId)) continue;
    const others = services.filter((service) => service !== serviceId);
    const theirs = `i.service IN (${others.map(() => "?").join(", ")})`;
    dbRun(
      db,
      `UPDATE person SET ${column} = NULL
        WHERE NOT EXISTS (SELECT 1 FROM item i WHERE i.author_id = person.id AND ${theirs})
          AND ${column} NOT IN (${ASSIGNEES} AND ${theirs})`,
      [...others, ...others],
    );
  }
}

/** Forgets every person's account at the service, and the people no other service knows. */
export function prunePeopleAfterServiceRemoval(db: Database, serviceId: string): void {
  forgetAccountsOfService(db, serviceId);
  dbRun(db, `DELETE FROM person WHERE ${noOtherServiceKnows(serviceId)}`, parametersFor(serviceId));
}
