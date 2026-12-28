/** What the provenance check of a published npm package found. */

export type ProvenanceStatus = "ok" | "missing-provenance" | "source-mismatch" | "indeterminate";

/**
 * The `verify-npm-provenance` composite action runs in monitor mode before this
 * check and its `steps.<id>.outputs.status` is passed in via env — the same
 * shape as the App-mint probe above. Fail closed: an unset value means the step
 * never ran, and an unrecognised value is never silently "ok".
 *
 * An empty string is NOT the same situation as an absent PAT/cert secret
 * (`not-configured` there is a genuine, intentional healthy state). Here it
 * means the probe never reported at all: a
 * renamed step id, a skipped step, or an action that exits before writing its
 * output all interpolate to "" with no workflow error. `not-configured` sits
 * in neither the `hard` nor `warn` set in `summarize`, so returning it here
 * took the issue-closing "healthy" branch for a probe that told us nothing —
 * a false `ok` for "we have no idea". Map it to `indeterminate` instead, so
 * it lands in the warn path (review finding #1).
 */
export function classifyProvenanceOutcome(status: string): ProvenanceStatus {
  if (status === "") return "indeterminate";
  if (
    status === "ok" ||
    status === "missing-provenance" ||
    status === "source-mismatch" ||
    status === "indeterminate"
  ) {
    return status;
  }
  return "indeterminate";
}

/**
 * Composes a provenance row's `detail` from the resolved version and the
 * `verify-npm-provenance` action's own `detail` output (e.g. `repository
 * https://github.com/attacker/x != https://github.com/nimbus-agent/nimbus-sdk`
 * or `no SLSA provenance predicate — publish degraded`). Without this, the
 * single most alarming row this monitor can produce (`source-mismatch`) filed
 * an issue naming neither the version that failed nor the reason — the two
 * facts an on-call reader actually needs.
 *
 * When both inputs are empty (the probe never ran — the workflow's `if:`
 * guard skips the probe step when version resolution failed) this returns the
 * original static placeholder, so a skipped probe still classifies exactly as
 * it did before this composition existed.
 */
export function composeProvenanceDetail(version: string, actionDetail: string): string {
  if (version === "" && actionDetail === "") return "latest published version";
  const versionPart = version === "" ? "unknown version" : `v${version}`;
  return actionDetail === "" ? versionPart : `${versionPart}: ${actionDetail}`;
}
