/**
 * The action type of the deps-update upstream read (Phase 12 slice 7, invariant I66, static D53): one GitHub issue
 * search on the repository a dependency bump names, for open issues that mention the target version.
 *
 * Declared HERE because the dispatcher (`connectors/registry.ts`) must recognise the type and `connectors/` may not
 * import `agents/`. The only builder of such an action is the deps-update reader (`agents/_lib/deps-upstream.ts`),
 * which re-validates the repository and the version first. The dispatcher lets the type resolve ONLY to the GitHub
 * connector's {@link DEPS_READ_TOOL_ID} (bare or as its mesh key), and holds it to a read of the GitHub server, as a
 * runbook or a live investigation read is held to its own service. `serviceOf` names `github`, so its I29 egress row
 * is GitHub's. The type is not HITL-required, so the gate records it `not_required` unless org policy asks for
 * approval; the deps-read executor asks nobody (never-asked consent, no delegation), so such a read is refused.
 */
export const DEPS_READ_ACTION_TYPE = "github.deps.read";

/** The one tool a deps read may reach: the GitHub connector's issue search (no bodies, PRs dropped). */
export const DEPS_READ_TOOL_ID = "github_issue_search";

export function isDepsReadActionType(actionType: string): boolean {
  return actionType === DEPS_READ_ACTION_TYPE;
}
