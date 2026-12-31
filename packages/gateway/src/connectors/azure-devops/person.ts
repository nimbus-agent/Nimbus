/** Who an Azure DevOps identity is in the index. */

import type { PersonSyncHints } from "../../people/person-types.ts";
import type { SyncContext } from "../../sync/types.ts";
import { asRecord, stringField } from "../unknown-record.ts";

/** The person row of an identity; a group is no person. */
export function personOf(ctx: Pick<SyncContext, "resolvePerson">, raw: unknown): string | null {
  const identity = asRecord(raw);
  const id = stringField(identity ?? {}, "id") ?? "";
  if (identity === undefined || id === "" || identity["isContainer"] === true) return null;
  const hints: PersonSyncHints = { azureDevopsId: id };
  const account = stringField(identity, "uniqueName") ?? "";
  if (account.includes("@")) hints.canonicalEmail = account;
  const name = stringField(identity, "displayName") ?? "";
  if (name !== "") hints.displayName = name;
  return ctx.resolvePerson(hints);
}
