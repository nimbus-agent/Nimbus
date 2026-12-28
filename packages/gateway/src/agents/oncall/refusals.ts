/**
 * Raised when auto-detection found no active incident assigned to the local owner.
 *
 * **Why this refuses rather than emitting an empty brief.** Every section is anchored to a
 * selected incident, so with none there is nothing to anchor: the brief would be six headings
 * over nothing, which reads as "your incident has no deploy, no change and no chatter" rather
 * than "you have no incident". The distinction matters most in exactly the situation this
 * command exists for — somebody typing one word while a page is going off — and `standup`
 * already set this precedent for the same reason, as did the W6-B negation queries, which refuse
 * on an empty substrate rather than answering over it.
 *
 * A dedicated class rather than a bare `Error` so `ipc/agents-rpc/handlers-core.ts` can map it to a JSON-RPC
 * code without string-matching a message, declared HERE rather than imported from `ipc/` so the
 * dependency direction stays `ipc/` → `agents/`.
 */
export class OncallNoActiveIncidentError extends Error {
  constructor(scope: string) {
    super(
      `ERR_ONCALL_NO_ACTIVE_INCIDENT: no active incident ${scope}. An incident counts as active ` +
        "until the index has seen it resolved, so this also means no unresolved incident has " +
        "been synced. Name one explicitly with `--incident <item-id>` (including a resolved one, " +
        "which is accepted), widen with `--service <name>`, or check that the PagerDuty " +
        "connector has synced recently with `nimbus index health`.",
    );
    this.name = "OncallNoActiveIncidentError";
  }
}

/** Raised when `--incident <id>` names something that is not an indexed incident. */
export class OncallIncidentNotFoundError extends Error {
  constructor(itemId: string) {
    super(
      `ERR_ONCALL_INCIDENT_NOT_FOUND: no indexed incident has the id \`${itemId}\`. Incident ids ` +
        "are index item ids, not PagerDuty incident numbers — find one with " +
        "`nimbus query --type incident`.",
    );
    this.name = "OncallIncidentNotFoundError";
  }
}

/**
 * Raised when auto-detection cannot tell who the local owner is.
 *
 * Distinct from {@link OncallNoActiveIncidentError}, and the two must not be collapsed: "nobody
 * is paging you" and "I do not know who you are" have opposite fixes, and reporting the first
 * when the second is true tells an on-call engineer they are clear when nothing was ever checked.
 * Only the zero-parameter shape can raise it — `--incident` and `--service` need no identity.
 */
export class OncallIdentityUnresolvedError extends Error {
  constructor() {
    super(
      "ERR_ONCALL_IDENTITY_UNRESOLVED: could not resolve which indexed person you are, so the " +
        "incidents assigned to you cannot be found. Nimbus tried `git config user.email` and the " +
        "account GitHub is connected with against indexed people; it does not guess from your OS username. Set " +
        "`[user] me_person_id` in nimbus.toml (find yours with `nimbus people list`), or pass " +
        "`--service <name>` to skip identity entirely.",
    );
    this.name = "OncallIdentityUnresolvedError";
  }
}
