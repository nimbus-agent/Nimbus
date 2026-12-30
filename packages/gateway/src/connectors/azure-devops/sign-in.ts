/** What Azure DevOps says of a new token: whose it is, and whether it may read tickets. Two requests. */

import { asRecord, stringField } from "../unknown-record.ts";
import { type AdoCreds, type AdoFetch, AdoNotAllowed, adoRequest } from "./request.ts";

export const SIGN_IN_WHAT = "Azure DevOps sign-in";
/** Whoever asks without a valid token, in an organization with public projects. */
const ANONYMOUS_USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

export type TokenOwner =
  | { readonly kind: "ok"; readonly userId: string }
  | { readonly kind: "anonymous" | "unnamed" | "no_ticket_right" };

/** Throws what `adoRequest` throws when an answer is not a good one. */
export async function lookUpTokenOwner(
  creds: AdoCreds,
  fetch?: AdoFetch | undefined,
): Promise<TokenOwner> {
  const options = { what: SIGN_IN_WHAT, now: Date.now, fetch };
  const { data } = await adoRequest(
    creds,
    { path: ["_apis", "connectionData"], apiVersion: "7.1-preview" },
    options,
  );
  const userId = stringField(asRecord(data["authenticatedUser"]) ?? {}, "id") ?? "";
  if (userId === "") return { kind: "unnamed" };
  if (userId === ANONYMOUS_USER_ID) return { kind: "anonymous" };
  try {
    // The one list that needs the right to read tickets and no project.
    await adoRequest(creds, { path: ["_apis", "wit", "workitemrelationtypes"] }, options);
  } catch (err) {
    if (err instanceof AdoNotAllowed) return { kind: "no_ticket_right" };
    throw err;
  }
  return { kind: "ok", userId };
}
