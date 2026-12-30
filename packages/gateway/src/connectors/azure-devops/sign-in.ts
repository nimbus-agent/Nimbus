/** What Azure DevOps says of a new token: whose it is, and whether it has the rights it needs. Five requests. */

import { UnauthenticatedError } from "../../sync/types.ts";
import { asRecord, extractRecords, stringField } from "../unknown-record.ts";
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

/** What the token could not read in the one project it was asked in: it lacks the right, or its owner has no access. */
export type Refused = {
  readonly project: string;
  readonly pullRequests: boolean;
  readonly builds: boolean;
};

export type TokenOwner =
  | { readonly kind: "ok"; readonly userId: string; readonly refused: Refused | null }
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
  const answerTo = async (req: AdoRequest): Promise<Record<string, unknown> | null> => {
    try {
      return (await adoRequest(creds, req, options)).data;
    } catch (err) {
      if (err instanceof AdoNotAllowed || err instanceof UnauthenticatedError) return null;
      throw err;
    }
  };
  /** Asked through a project. Without one, or when no answer comes, nothing is claimed about the rights. */
  const refusedIn = async (project: Record<string, unknown>): Promise<Refused | null> => {
    const id = stringField(project, "id");
    if (id === undefined) return null;
    const isRefused = async (...list: readonly string[]): Promise<boolean> => {
      const req = { path: [id, "_apis", ...list], query: { $top: "1" } };
      return (await answerTo(req).catch(() => undefined)) === null;
    };
    const pullRequests = await isRefused("git", "pullrequests");
    const builds = await isRefused("build", "builds");
    if (!pullRequests && !builds) return null;
    return { project: stringField(project, "name") ?? id, pullRequests, builds };
  };
  // The one list that needs the right to read tickets and no project.
  if ((await answerTo({ path: ["_apis", "wit", "workitemrelationtypes"] })) === null) {
    return { kind: "no_ticket_right" };
  }
  const projects = await answerTo({ path: ["_apis", "projects"], query: { $top: "1" } });
  if (projects === null) return { kind: "no_project_right" };
  const [first = {}] = extractRecords(projects, "value");
  return { kind: "ok", userId, refused: await refusedIn(first) };
}
