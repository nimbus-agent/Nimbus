import type { PersonSyncHints } from "../../../people/person-types.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { stringField } from "../../unknown-record.ts";

/** Resolves a GitHub `user` object (login, and e-mail when the payload has one) to a person id. */
export function resolveGithubActorPersonId(
  resolvePerson: SyncContext["resolvePerson"],
  user: Record<string, unknown> | undefined,
): string | null {
  if (user === undefined) {
    return null;
  }
  const login = stringField(user, "login");
  if (login === undefined || login === "") {
    return null;
  }
  const emailRaw = stringField(user, "email");
  const email =
    emailRaw !== undefined && emailRaw !== "" ? emailRaw.trim().toLowerCase() : undefined;
  const hints: PersonSyncHints = {
    displayName: login,
    githubLogin: login,
  };
  if (email !== undefined) {
    return resolvePerson({ ...hints, canonicalEmail: email });
  }
  return resolvePerson(hints);
}

/** The `user.login` of a GitHub payload, or undefined. */
export function githubLoginOf(user: Record<string, unknown> | undefined): string | undefined {
  const login = user === undefined ? undefined : stringField(user, "login");
  return login === "" ? undefined : login;
}
