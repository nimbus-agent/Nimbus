import type { Database } from "bun:sqlite";

import { dbRun, dbTransaction, escapeIdentifier } from "../db/write.ts";
import type { AccountField, PersonRecord } from "./person-types.ts";

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

type PersonRow = {
  id: string;
  display_name: string | null;
  canonical_email: string | null;
  github_login: string | null;
  gitlab_login: string | null;
  slack_handle: string | null;
  linear_member_id: string | null;
  jira_account_id: string | null;
  notion_user_id: string | null;
  bitbucket_uuid?: string | null;
  microsoft_user_id?: string | null;
  discord_user_id?: string | null;
  monday_user_id?: string | null;
  azure_devops_id?: string | null;
  linked: number;
  metadata: string | null;
};

function rowToRecord(row: PersonRow): PersonRecord {
  let meta: Record<string, unknown> | null = null;
  if (row.metadata != null && row.metadata !== "") {
    try {
      const p: unknown = JSON.parse(row.metadata);
      if (p !== null && typeof p === "object" && !Array.isArray(p)) {
        meta = p as Record<string, unknown>;
      }
    } catch {
      meta = null;
    }
  }
  return {
    id: row.id,
    displayName: row.display_name,
    canonicalEmail: row.canonical_email,
    githubLogin: row.github_login,
    gitlabLogin: row.gitlab_login,
    slackHandle: row.slack_handle,
    linearMemberId: row.linear_member_id,
    jiraAccountId: row.jira_account_id,
    notionUserId: row.notion_user_id,
    bitbucketUuid: row.bitbucket_uuid ?? null,
    microsoftUserId: row.microsoft_user_id ?? null,
    discordUserId: row.discord_user_id ?? null,
    mondayUserId: row.monday_user_id ?? null,
    azureDevopsId: row.azure_devops_id ?? null,
    linked: row.linked === 1,
    metadata: meta,
  };
}

export function getPersonById(db: Database, id: string): PersonRecord | null {
  const row = db.query("SELECT * FROM person WHERE id = ?").get(id) as PersonRow | null | undefined;
  if (row === null || row === undefined) {
    return null;
  }
  return rowToRecord(row);
}

export function findPersonByCanonicalEmail(db: Database, email: string): PersonRecord | null {
  const row = db.query("SELECT * FROM person WHERE canonical_email = ?").get(email) as
    | PersonRow
    | null
    | undefined;
  if (row === null || row === undefined) {
    return null;
  }
  return rowToRecord(row);
}

/** The column each account of a person is stored in. */
export const ACCOUNT_COLUMNS: Readonly<Record<AccountField, string>> = {
  githubLogin: "github_login",
  gitlabLogin: "gitlab_login",
  slackHandle: "slack_handle",
  linearMemberId: "linear_member_id",
  jiraAccountId: "jira_account_id",
  notionUserId: "notion_user_id",
  bitbucketUuid: "bitbucket_uuid",
  microsoftUserId: "microsoft_user_id",
  discordUserId: "discord_user_id",
  mondayUserId: "monday_user_id",
  azureDevopsId: "azure_devops_id",
};

/** Everyone the account is stored with. One person, but an index that older versions filled can hold more. */
export function peopleWithAccount(
  db: Database,
  field: AccountField,
  account: string,
): PersonRecord[] {
  const rows = db
    .query(`SELECT * FROM person WHERE ${escapeIdentifier(ACCOUNT_COLUMNS[field])} = ?`)
    .all(account) as PersonRow[];
  return rows.map(rowToRecord);
}

export function findPersonByAccount(
  db: Database,
  field: AccountField,
  account: string,
): PersonRecord | null {
  return peopleWithAccount(db, field, account)[0] ?? null;
}

/** The ids of the people who turned out to be this one. */
function formerIdsOf(person: PersonRecord): string[] {
  const { formerIds: ids } = person.metadata ?? {};
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** `gone` turned out to be `kept`: keeps the ids they had with `kept`, for `currentPersonId`. */
export function rememberFormerIds(db: Database, kept: PersonRecord, gone: PersonRecord): void {
  const formerIds = [...new Set([...formerIdsOf(kept), gone.id, ...formerIdsOf(gone)])];
  dbRun(db, "UPDATE person SET metadata = ? WHERE id = ?", [
    JSON.stringify({ ...gone.metadata, ...kept.metadata, formerIds }),
    kept.id,
  ]);
}

/**
 * Whom an id that was written down stands for now: a sync can find out that two people are one, and only one of the
 * two ids stays. An id nobody has or had is returned as it is.
 */
export function currentPersonId(db: Database, id: string): string {
  if (getPersonById(db, id) !== null) return id;
  const rows = db.query("SELECT * FROM person WHERE instr(metadata, ?) > 0").all(id) as PersonRow[];
  return rows.map(rowToRecord).find((person) => formerIdsOf(person).includes(id))?.id ?? id;
}

export function insertPerson(
  db: Database,
  row: {
    id: string;
    displayName: string | null;
    canonicalEmail: string | null;
    githubLogin: string | null;
    gitlabLogin: string | null;
    slackHandle: string | null;
    linearMemberId: string | null;
    jiraAccountId: string | null;
    notionUserId: string | null;
    bitbucketUuid?: string | null;
    microsoftUserId?: string | null;
    discordUserId?: string | null;
    mondayUserId?: string | null;
    azureDevopsId?: string | null;
    linked: boolean;
    metadata: Record<string, unknown>;
  },
): void {
  const meta = JSON.stringify(row.metadata);
  dbRun(
    db,
    `INSERT INTO person (
      id, display_name, canonical_email, github_login, gitlab_login, slack_handle,
      linear_member_id, jira_account_id, notion_user_id, bitbucket_uuid, microsoft_user_id, discord_user_id,
      monday_user_id, azure_devops_id, linked, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.displayName,
      row.canonicalEmail,
      row.githubLogin,
      row.gitlabLogin,
      row.slackHandle,
      row.linearMemberId,
      row.jiraAccountId,
      row.notionUserId,
      row.bitbucketUuid ?? null,
      row.microsoftUserId ?? null,
      row.discordUserId ?? null,
      row.mondayUserId ?? null,
      row.azureDevopsId ?? null,
      row.linked ? 1 : 0,
      meta,
    ],
  );
}

export function updatePersonHandles(
  db: Database,
  id: string,
  patch: {
    displayName?: string | null;
    canonicalEmail?: string | null;
    githubLogin?: string | null;
    gitlabLogin?: string | null;
    slackHandle?: string | null;
    linearMemberId?: string | null;
    jiraAccountId?: string | null;
    notionUserId?: string | null;
    bitbucketUuid?: string | null;
    microsoftUserId?: string | null;
    discordUserId?: string | null;
    mondayUserId?: string | null;
    azureDevopsId?: string | null;
    linked?: boolean;
  },
): void {
  dbTransaction(db, () => {
    if (patch.displayName !== undefined) {
      dbRun(db, "UPDATE person SET display_name = ? WHERE id = ?", [patch.displayName, id]);
    }
    if (patch.canonicalEmail !== undefined) {
      dbRun(db, "UPDATE person SET canonical_email = ? WHERE id = ?", [patch.canonicalEmail, id]);
    }
    if (patch.githubLogin !== undefined) {
      dbRun(db, "UPDATE person SET github_login = ? WHERE id = ?", [patch.githubLogin, id]);
    }
    if (patch.gitlabLogin !== undefined) {
      dbRun(db, "UPDATE person SET gitlab_login = ? WHERE id = ?", [patch.gitlabLogin, id]);
    }
    if (patch.slackHandle !== undefined) {
      dbRun(db, "UPDATE person SET slack_handle = ? WHERE id = ?", [patch.slackHandle, id]);
    }
    if (patch.linearMemberId !== undefined) {
      dbRun(db, "UPDATE person SET linear_member_id = ? WHERE id = ?", [patch.linearMemberId, id]);
    }
    if (patch.jiraAccountId !== undefined) {
      dbRun(db, "UPDATE person SET jira_account_id = ? WHERE id = ?", [patch.jiraAccountId, id]);
    }
    if (patch.notionUserId !== undefined) {
      dbRun(db, "UPDATE person SET notion_user_id = ? WHERE id = ?", [patch.notionUserId, id]);
    }
    if (patch.bitbucketUuid !== undefined) {
      dbRun(db, "UPDATE person SET bitbucket_uuid = ? WHERE id = ?", [patch.bitbucketUuid, id]);
    }
    if (patch.microsoftUserId !== undefined) {
      dbRun(db, "UPDATE person SET microsoft_user_id = ? WHERE id = ?", [
        patch.microsoftUserId,
        id,
      ]);
    }
    if (patch.discordUserId !== undefined) {
      dbRun(db, "UPDATE person SET discord_user_id = ? WHERE id = ?", [patch.discordUserId, id]);
    }
    if (patch.mondayUserId !== undefined) {
      dbRun(db, "UPDATE person SET monday_user_id = ? WHERE id = ?", [patch.mondayUserId, id]);
    }
    if (patch.azureDevopsId !== undefined) {
      dbRun(db, "UPDATE person SET azure_devops_id = ? WHERE id = ?", [patch.azureDevopsId, id]);
    }
    if (patch.linked !== undefined) {
      dbRun(db, "UPDATE person SET linked = ? WHERE id = ?", [patch.linked ? 1 : 0, id]);
    }
  });
}

export type PersonListQueryParams = {
  readonly unlinkedOnly?: boolean;
  readonly limit: number;
  /**
   * Restrict via `id IN (<sql>)` where `<sql>` is a caller-supplied SELECT — e.g. a negation
   * predicate's own query (`buildNotReviewedSql`), embedded as a subquery rather than
   * materialised into a bind-parameter list. Mirrors `ItemListQueryParams.idInSql`
   * (`index/item-list-query.ts`) for the same reason: a large matching set must not hit SQLite's
   * per-statement bind-parameter ceiling.
   *
   * `sql` MUST use only plain, unnumbered `?` placeholders — never `?1`-style numbered ones, for
   * the same desynchronization reason documented there. A predicate built with numbered
   * placeholders must be renumbered first (see `toPositionalSubquery` in
   * `index/negation-predicates.ts`).
   */
  readonly idInSql?: { readonly sql: string; readonly vals: readonly (string | number)[] };
};

/**
 * Builds the `listPersons` query without running it, so a caller (`ipc/people-rpc.ts`'s
 * `--explain`) can report the exact SQL/params that shaped a result without a second, drifting
 * copy of the query text. `listPersons` itself is this function plus execution — the same split
 * `buildItemListSql` / `LocalIndex.listItems` uses for items.
 */
export function buildPersonListSql(params: PersonListQueryParams): {
  sql: string;
  vals: Array<string | number>;
} {
  const lim = Math.min(500, Math.max(1, params.limit));
  const filters: string[] = [];
  const vals: Array<string | number> = [];
  if (params.unlinkedOnly === true) {
    filters.push("linked = 0");
  }
  if (params.idInSql !== undefined) {
    filters.push(`id IN (${params.idInSql.sql})`);
    vals.push(...params.idInSql.vals);
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
  const sql = `SELECT * FROM person ${where} ORDER BY id LIMIT ?`;
  vals.push(lim);
  return { sql, vals };
}

export function listPersons(db: Database, options: PersonListQueryParams): PersonRecord[] {
  const { sql, vals } = buildPersonListSql(options);
  const rows = db.query(sql).all(...vals) as PersonRow[];
  return rows.map(rowToRecord);
}

export function searchPersons(db: Database, query: string, limit: number): PersonRecord[] {
  const lim = Math.min(100, Math.max(1, limit));
  const q = query.trim().toLowerCase();
  if (q === "") {
    return listPersons(db, { limit: lim });
  }
  const rows = db
    .query(
      `SELECT * FROM person WHERE
        instr(lower(coalesce(display_name, '')), ?) > 0 OR
        instr(lower(coalesce(canonical_email, '')), ?) > 0 OR
        instr(lower(coalesce(github_login, '')), ?) > 0 OR
        instr(lower(coalesce(gitlab_login, '')), ?) > 0 OR
        instr(lower(coalesce(slack_handle, '')), ?) > 0 OR
        instr(lower(coalesce(linear_member_id, '')), ?) > 0 OR
        instr(lower(coalesce(jira_account_id, '')), ?) > 0 OR
        instr(lower(coalesce(notion_user_id, '')), ?) > 0 OR
        instr(lower(coalesce(bitbucket_uuid, '')), ?) > 0 OR
        instr(lower(coalesce(microsoft_user_id, '')), ?) > 0 OR
        instr(lower(coalesce(discord_user_id, '')), ?) > 0 OR
        instr(lower(coalesce(monday_user_id, '')), ?) > 0 OR
        instr(lower(coalesce(azure_devops_id, '')), ?) > 0
      ORDER BY id LIMIT ?`,
    )
    .all(...Array.from({ length: 13 }, () => q), lim) as PersonRow[];
  return rows.map(rowToRecord);
}

export function countItemsByAuthor(db: Database, personId: string): number {
  const row = db.query("SELECT COUNT(*) as c FROM item WHERE author_id = ?").get(personId) as
    | { c: number }
    | null
    | undefined;
  const c = row?.c;
  return typeof c === "number" && Number.isFinite(c) ? Math.floor(c) : 0;
}

export function deletePersonById(db: Database, id: string): void {
  dbRun(db, "DELETE FROM person WHERE id = ?", [id]);
}
