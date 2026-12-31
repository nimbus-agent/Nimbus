import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../db/write.ts";
import { mergePersonNodes } from "../graph/person-nodes.ts";
import { isAutomatedSenderEmail } from "./automated-sender.ts";
import { NIMBUS_PERSON_NAMESPACE_UUID, uuidV5 } from "./person-id.ts";
import {
  deletePersonById,
  findPersonByAccount,
  findPersonByCanonicalEmail,
  getPersonById,
  insertPerson,
  normalizeEmail,
  peopleWithAccount,
  rememberFormerIds,
  updatePersonHandles,
} from "./person-store.ts";
import type { PersonRecord, PersonSyncHints } from "./person-types.ts";

function nonEmpty(s: string | undefined): s is string {
  return s !== undefined && s.trim() !== "";
}

/**
 * The account handles a sync can report, in precedence order. `source` is the namespace a
 * handle-only person's id is derived under, so changing one re-mints every such id.
 */
const HANDLES = [
  { field: "githubLogin", source: "github" },
  { field: "gitlabLogin", source: "gitlab" },
  { field: "slackHandle", source: "slack" },
  { field: "linearMemberId", source: "linear" },
  { field: "jiraAccountId", source: "jira" },
  { field: "notionUserId", source: "notion" },
  { field: "bitbucketUuid", source: "bitbucket" },
  { field: "microsoftUserId", source: "microsoft" },
  { field: "discordUserId", source: "discord" },
  { field: "mondayUserId", source: "monday" },
  { field: "azureDevopsId", source: "azure_devops" },
] as const;

type Handle = (typeof HANDLES)[number];

/** Accounts whose id says nothing to a reader: a person known only by one has no name, and does not get the id as one. */
const OPAQUE_ACCOUNTS: ReadonlySet<string> = new Set([
  "linearMemberId",
  "jiraAccountId",
  "mondayUserId",
  "azureDevopsId",
]);

/** The trimmed value of one handle, or `undefined` when the hints leave it blank. */
function handleValue(hints: PersonSyncHints, handle: Handle): string | undefined {
  const v = hints[handle.field];
  return nonEmpty(v) ? v.trim() : undefined;
}

/** Whether the hints carry an account identity, which an email address alone is not. */
function hasAccountIdentity(hints: PersonSyncHints): boolean {
  return HANDLES.some((handle) => handleValue(hints, handle) !== undefined);
}

export function resolvePersonForSync(db: Database, hints: PersonSyncHints): string | null {
  const accountIdentity = hasAccountIdentity(hints);
  if (!nonEmpty(hints.canonicalEmail) && !accountIdentity) return null;

  // A send-only mailbox is not a person (F7). `nimbus people list` filled with `newsletter@`,
  // `jobalerts-noreply@` and friends because every gmail `From:` became a graph entity — which
  // dilutes `nimbus expert` and the involvement weighting F3 depends on.
  //
  // Only when email is the ONLY identity on offer. A hint carrying a GitHub login or a Slack
  // handle alongside the address is a real account that happens to send from a no-reply address,
  // and dropping it would lose a genuine collaborator.
  if (isAutomatedSenderEmail(hints.canonicalEmail) && !accountIdentity) return null;

  const email = nonEmpty(hints.canonicalEmail) ? normalizeEmail(hints.canonicalEmail) : undefined;

  if (email !== undefined) {
    const byEmail = findPersonByCanonicalEmail(db, email);
    if (byEmail !== null) {
      joinAccountHolders(db, byEmail.id, hints);
      mergeHintsIntoPerson(db, byEmail.id, hints, { forceLinked: true });
      return byEmail.id;
    }
    const handleMatch = findExistingPersonByHandles(db, hints);
    if (handleMatch !== null) {
      updatePersonHandles(db, handleMatch.id, {
        canonicalEmail: email,
        displayName: hints.displayName ?? handleMatch.displayName,
        githubLogin: hints.githubLogin ?? handleMatch.githubLogin,
        gitlabLogin: hints.gitlabLogin ?? handleMatch.gitlabLogin,
        slackHandle: hints.slackHandle ?? handleMatch.slackHandle,
        linearMemberId: hints.linearMemberId ?? handleMatch.linearMemberId,
        jiraAccountId: hints.jiraAccountId ?? handleMatch.jiraAccountId,
        notionUserId: hints.notionUserId ?? handleMatch.notionUserId,
        bitbucketUuid: hints.bitbucketUuid ?? handleMatch.bitbucketUuid,
        microsoftUserId: hints.microsoftUserId ?? handleMatch.microsoftUserId,
        discordUserId: hints.discordUserId ?? handleMatch.discordUserId,
        mondayUserId: hints.mondayUserId ?? handleMatch.mondayUserId,
        azureDevopsId: hints.azureDevopsId ?? handleMatch.azureDevopsId,
        linked: true,
      });
      return handleMatch.id;
    }
    const id = uuidV5(`email:${email}`, NIMBUS_PERSON_NAMESPACE_UUID);
    if (rejoinPerson(db, id, hints)) return id;
    insertPerson(db, {
      id,
      displayName: hints.displayName ?? null,
      canonicalEmail: email,
      githubLogin: hints.githubLogin ?? null,
      gitlabLogin: hints.gitlabLogin ?? null,
      slackHandle: hints.slackHandle ?? null,
      linearMemberId: hints.linearMemberId ?? null,
      jiraAccountId: hints.jiraAccountId ?? null,
      notionUserId: hints.notionUserId ?? null,
      bitbucketUuid: hints.bitbucketUuid ?? null,
      microsoftUserId: hints.microsoftUserId ?? null,
      discordUserId: hints.discordUserId ?? null,
      mondayUserId: hints.mondayUserId ?? null,
      azureDevopsId: hints.azureDevopsId ?? null,
      linked: true,
      metadata: {},
    });
    return id;
  }

  return resolveHandleOnlyPerson(db, hints);
}

/**
 * One account is one person. An item naming only the account makes a person without an address, so once the account
 * arrives with the address of `id`, that person is joined to `id`. A holder with another address (the user changed
 * theirs) stays, and only gives up the account.
 */
function joinAccountHolders(db: Database, id: string, hints: PersonSyncHints): void {
  for (const handle of HANDLES) {
    const v = handleValue(hints, handle);
    if (v === undefined) continue;
    for (const holder of peopleWithAccount(db, handle.field, v)) {
      if (holder.id === id) continue;
      if (holder.canonicalEmail === null) mergePeople(db, id, holder.id);
      else updatePersonHandles(db, holder.id, { [handle.field]: null });
    }
  }
}

function findExistingPersonByHandles(db: Database, hints: PersonSyncHints): PersonRecord | null {
  for (const handle of HANDLES) {
    const v = handleValue(hints, handle);
    if (v === undefined) {
      continue;
    }
    const p = findPersonByAccount(db, handle.field, v);
    if (p !== null) {
      return p;
    }
  }
  return null;
}

function mergeHintsIntoPerson(
  db: Database,
  id: string,
  hints: PersonSyncHints,
  options: { forceLinked: boolean },
): void {
  const cur = getPersonById(db, id);
  if (cur === null) {
    return;
  }
  const patch: Parameters<typeof updatePersonHandles>[2] = {
    displayName: hints.displayName ?? cur.displayName,
    githubLogin: hints.githubLogin ?? cur.githubLogin,
    gitlabLogin: hints.gitlabLogin ?? cur.gitlabLogin,
    slackHandle: hints.slackHandle ?? cur.slackHandle,
    linearMemberId: hints.linearMemberId ?? cur.linearMemberId,
    jiraAccountId: hints.jiraAccountId ?? cur.jiraAccountId,
    notionUserId: hints.notionUserId ?? cur.notionUserId,
    bitbucketUuid: hints.bitbucketUuid ?? cur.bitbucketUuid,
    microsoftUserId: hints.microsoftUserId ?? cur.microsoftUserId,
    discordUserId: hints.discordUserId ?? cur.discordUserId,
    mondayUserId: hints.mondayUserId ?? cur.mondayUserId,
    azureDevopsId: hints.azureDevopsId ?? cur.azureDevopsId,
  };
  if (options.forceLinked) {
    patch.linked = true;
  }
  updatePersonHandles(db, id, patch);
}

/**
 * An id is derived from the account or address a person was first known by, and stays theirs. So whoever has it
 * already is that person, even when the account was taken off them since (its service was removed) or replaced by a
 * newer one. What they have now stays; the hints fill only what is missing, a name included. False when nobody has the id.
 */
function rejoinPerson(db: Database, id: string, hints: PersonSyncHints): boolean {
  const known = getPersonById(db, id);
  if (known === null) return false;
  const patch: Parameters<typeof updatePersonHandles>[2] = {};
  for (const handle of HANDLES) {
    const v = handleValue(hints, handle);
    if (known[handle.field] === null && v !== undefined) patch[handle.field] = v;
  }
  if (known.displayName === null && nonEmpty(hints.displayName))
    patch.displayName = hints.displayName;
  updatePersonHandles(db, id, patch);
  return true;
}

function resolveHandleOnlyPerson(db: Database, hints: PersonSyncHints): string | null {
  const existing = findExistingPersonByHandles(db, hints);
  if (existing !== null) {
    mergeHintsIntoPerson(db, existing.id, hints, { forceLinked: false });
    return existing.id;
  }

  for (const handle of HANDLES) {
    const v = handleValue(hints, handle);
    if (v === undefined) {
      continue;
    }
    const id = uuidV5(`${handle.source}:${v}`, NIMBUS_PERSON_NAMESPACE_UUID);
    if (rejoinPerson(db, id, hints)) return id;
    insertPerson(db, {
      id,
      displayName: hints.displayName ?? (OPAQUE_ACCOUNTS.has(handle.field) ? null : v),
      canonicalEmail: null,
      githubLogin: null,
      gitlabLogin: null,
      slackHandle: null,
      linearMemberId: null,
      jiraAccountId: null,
      notionUserId: null,
      bitbucketUuid: null,
      microsoftUserId: null,
      discordUserId: null,
      mondayUserId: null,
      azureDevopsId: null,
      [handle.field]: v,
      linked: false,
      metadata: {},
    });
    return id;
  }
  return null;
}

/** Two people are one: `personIdA` stays and gets what B wrote, did and is known by. A's own values win. */
export function mergePeople(db: Database, personIdA: string, personIdB: string): string {
  if (personIdA === personIdB) {
    return personIdA;
  }
  const a = getPersonById(db, personIdA);
  const b = getPersonById(db, personIdB);
  if (a === null || b === null) {
    throw new Error(`unknown person id "${a === null ? personIdA : personIdB}"`);
  }
  const emailA = a.canonicalEmail;
  const emailB = b.canonicalEmail;
  if (emailA !== null && emailB !== null && emailA !== emailB) {
    throw new Error("the two people have conflicting canonical emails");
  }
  const mergedEmail = emailA ?? emailB;
  const linked = mergedEmail === null ? a.linked || b.linked : true;
  const displayName = a.displayName ?? b.displayName;
  dbTransaction(db, () => {
    dbRun(db, "UPDATE item SET author_id = ? WHERE author_id = ?", [personIdA, personIdB]);
    mergePersonNodes(db, { id: personIdA, label: displayName ?? personIdA }, personIdB);
    // B goes before A takes B's address: no two rows may hold one.
    deletePersonById(db, personIdB);
    updatePersonHandles(db, personIdA, {
      displayName,
      canonicalEmail: mergedEmail,
      githubLogin: a.githubLogin ?? b.githubLogin,
      gitlabLogin: a.gitlabLogin ?? b.gitlabLogin,
      slackHandle: a.slackHandle ?? b.slackHandle,
      linearMemberId: a.linearMemberId ?? b.linearMemberId,
      jiraAccountId: a.jiraAccountId ?? b.jiraAccountId,
      notionUserId: a.notionUserId ?? b.notionUserId,
      bitbucketUuid: a.bitbucketUuid ?? b.bitbucketUuid,
      microsoftUserId: a.microsoftUserId ?? b.microsoftUserId,
      discordUserId: a.discordUserId ?? b.discordUserId,
      mondayUserId: a.mondayUserId ?? b.mondayUserId,
      azureDevopsId: a.azureDevopsId ?? b.azureDevopsId,
      linked,
    });
    rememberFormerIds(db, a, b);
  });
  return personIdA;
}
