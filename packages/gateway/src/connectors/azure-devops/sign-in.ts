/** What Azure DevOps says of a new token: whose it is, and whether it has the two rights. Three requests. */

import { UnauthenticatedError } from "../../sync/types.ts";
import { asRecord, stringField } from "../unknown-record.ts";
import {
  type AdoCreds,
  type AdoFetch,
  AdoNotAllowed,
  type AdoRequest,
  adoRequest,
} from "./request.ts";

export const SIGN_IN_WHAT = "Azure DevOps sign-in";
/** Whoever asks without a valid token, in an organization with public projects. */
const ANONYMOUS_USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

export type TokenOwner =
  | { readonly kind: "ok"; readonly userId: string }
  | { readonly kind: "anonymous" | "unnamed" | "no_ticket_right" | "no_project_right" };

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
  // Azure DevOps has just accepted the token, so a "sign in again" is about the right, too.
  const allowed = async (req: AdoRequest): Promise<boolean> => {
    try {
      await adoRequest(creds, req, options);
      return true;
    } catch (err) {
      if (err instanceof AdoNotAllowed || err instanceof UnauthenticatedError) return false;
      throw err;
    }
  };
  // The one list that needs the right to read tickets and no project.
  if (!(await allowed({ path: ["_apis", "wit", "workitemrelationtypes"] }))) {
    return { kind: "no_ticket_right" };
  }
  if (!(await allowed({ path: ["_apis", "projects"], query: { $top: "1" } }))) {
    return { kind: "no_project_right" };
  }
  return { kind: "ok", userId };
}
