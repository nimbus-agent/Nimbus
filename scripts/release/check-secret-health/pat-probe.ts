/** What a probe of a personal access token or of the App token mint means. */

export type PatStrategy =
  | { readonly kind: "repo-write"; readonly targetRepos: readonly string[] }
  | { readonly kind: "scopes"; readonly required: readonly string[] }
  | { readonly kind: "alive" };
export type PatStatus = "ok" | "dead" | "insufficient" | "indeterminate" | "not-configured";

/**
 * Classic-PAT scope implication: `<required>` → the broader scopes that satisfy it.
 *
 * `repo` grants everything `public_repo` does (and private repos besides), but
 * `x-oauth-scopes` reports only the name that was ticked — so a literal membership
 * test calls a perfectly working `repo`-scoped token `insufficient`.
 *
 * This is load-bearing, not a courtesy: ticking `workflow` in the classic-PAT UI
 * pulls in the whole `repo` group, so `public_repo` + `workflow` is not a
 * combination GitHub will issue. Every real WINGET_PAT therefore reports
 * `repo, workflow`, and without this map the check would reject the ONLY obtainable
 * token — crying wolf at a healthy credential, which is how a real finding gets
 * ignored, which is the failure this whole file exists to prevent.
 *
 * Widening here is safe ONLY where the broader scope genuinely subsumes the
 * narrower one. It is not a place to record "close enough".
 */
const SCOPE_IMPLIED_BY: Record<string, readonly string[]> = {
  public_repo: ["repo"],
};

export function classifyPatProbe(
  strategy: PatStrategy,
  probe: { status: number; scopes: string | null; push?: boolean },
): PatStatus {
  if (probe.status === 401) return "dead";
  if (probe.status !== 200) return "indeterminate";
  if (strategy.kind === "repo-write") return probe.push === true ? "ok" : "insufficient";
  if (strategy.kind === "scopes") {
    // EVERY required scope must be present. A PAT holding only some of them is
    // `insufficient`, not `ok` — a partial grant is exactly how the winget channel
    // broke silently at v1.20.0 (see the WINGET_PAT entry below).
    const have = (probe.scopes ?? "").split(",").map((s) => s.trim());
    return strategy.required.every(
      (r) => have.includes(r) || (SCOPE_IMPLIED_BY[r] ?? []).some((b) => have.includes(b)),
    )
      ? "ok"
      : "insufficient";
  }
  return "ok";
}

/**
 * The release-bot GitHub App health probe: a scoped-mint step (`actions/create-github-app-token`)
 * runs before this check, and its `steps.<id>.outcome` is passed in via `APP_MINT_STATUS`.
 * Fail-closed — only an explicit "success" outcome is "ok"; any other outcome (`failure`,
 * `skipped`, unset/empty) is "dead", so a missing App secret or a skipped mint step alerts
 * rather than silently passing.
 */
export function classifyAppMint(outcome: string): PatStatus {
  return outcome === "success" ? "ok" : "dead";
}

/**
 * The `detail` column for a probed PAT.
 *
 * A `dead` row is the single most urgent thing this monitor can say, and the
 * bare strategy kind ("alive", "scopes") said none of it. Both loud outcomes now
 * name their own provenance in words, so the row still reads correctly when it
 * is quoted out of the table — the mirror of what the deadline details do.
 */
export function describePatOutcome(status: PatStatus, strategy: PatStrategy): string {
  if (status === "dead") {
    return `${strategy.kind} probe: the provider REJECTED this credential — it is revoked or expired NOW`;
  }
  if (status === "insufficient") {
    return `${strategy.kind} probe: authenticates, but lacks the authorization the release path needs`;
  }
  return strategy.kind;
}
