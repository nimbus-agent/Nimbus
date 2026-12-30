/** The people a Jira or Linear issue names: its creator and its assignee. */

import type { PersonSyncHints } from "../people/person-types.ts";
import type { SyncContext } from "../sync/types.ts";
import { asRecord, stringField } from "./unknown-record.ts";

/** Where a tracker's user record keeps what a person row needs. */
export type TicketUserShape = {
  readonly account: "jiraAccountId" | "linearMemberId";
  readonly id: string;
  readonly email: string;
  readonly name: string;
};

const filled = (user: Record<string, unknown>, key: string): string | undefined => {
  const v = stringField(user, key);
  return v === undefined || v.trim() === "" ? undefined : v;
};

/**
 * The person row of a tracker's user. A name the tracker hides stays unknown: the id or the address in its place
 * would replace a name already known (B185).
 */
export function resolveTicketPerson(
  ctx: Pick<SyncContext, "resolvePerson">,
  user: Record<string, unknown> | undefined,
  shape: TicketUserShape,
): string | null {
  if (user === undefined) return null;
  const id = filled(user, shape.id);
  const canonicalEmail = filled(user, shape.email);
  const displayName = filled(user, shape.name);
  if (id === undefined && canonicalEmail === undefined) return null;
  const hints: PersonSyncHints = {
    ...(id === undefined ? {} : { [shape.account]: id }),
    ...(canonicalEmail === undefined ? {} : { canonicalEmail }),
    ...(displayName === undefined ? {} : { displayName }),
  };
  return ctx.resolvePerson(hints);
}

/**
 * An issue's `assignee` as the ids to store, its person row made or found on the way. Nobody only when the tracker
 * sent `null`; undefined when it sent no field, or a user without an id.
 */
export function ticketAssigneeIds(
  ctx: Pick<SyncContext, "resolvePerson">,
  assignee: unknown,
  shape: TicketUserShape,
): string[] | undefined {
  if (assignee === null) return [];
  const user = asRecord(assignee);
  const id = user === undefined ? undefined : filled(user, shape.id);
  if (id === undefined) return undefined;
  resolveTicketPerson(ctx, user, shape);
  return [id];
}
