#!/usr/bin/env bun

/**
 * audit:bypass-actors — asserts each active org repo's `General` ruleset carries
 * exactly the bypass actors declared in `.github/rulesets/general-branch.json`.
 *
 * Why this is a SEPARATE gate from audit:ruleset-drift: that gate's credential is
 * a repo-scoped App installation token with `Administration: read`, and GitHub
 * returns an EMPTY `bypass_actors` to it for org-level actors. Proven live that
 * `organization-administration: read` does not restore the field, and reading it
 * otherwise needs `Administration: write` — which a read-only audit gate must not
 * hold. So this one runs from the OWNER's machine (an `admin:org` token does
 * return the field) and leaves a committed attestation the sweep can check
 * without any credential at all. See docs/infrastructure-roadmap.md, P6.
 */

import { ATTESTATION_PATH, decideAttestWrite, writeAttestation } from "./_bypass-attestation.ts";
import { isStrict, runGh, strictSkip } from "./_gh-audit.ts";
import { type AuditResult, diffBypassActors } from "./check-bypass-actors/actor-diff.ts";
import {
  loadDeclaredBypass,
  validateDeclaredBypass,
} from "./check-bypass-actors/declared-bypass.ts";
import { observeRulesets } from "./check-bypass-actors/observe-rulesets.ts";
import {
  assessBypassReadCapability,
  capabilityErrors,
  probeCredentialScopes,
} from "./check-bypass-actors/read-capability.ts";

export { type AuditResult, actorKey, diffBypassActors } from "./check-bypass-actors/actor-diff.ts";
export {
  type BypassActor,
  type DeclaredBypassFile,
  KNOWN_ACTOR_TYPES,
  loadDeclaredBypass,
  NULL_ID_ACTOR_TYPES,
  VALID_BYPASS_MODES,
  validateDeclaredBypass,
} from "./check-bypass-actors/declared-bypass.ts";
export {
  assessBypassReadCapability,
  type CapabilityVerdict,
  capabilityErrors,
  parseOAuthScopes,
  probeCredentialScopes,
  scopesCanReadBypassActors,
} from "./check-bypass-actors/read-capability.ts";

/**
 * Exit decision for the per-repo loop.
 *
 * INVARIANT, mirroring check-ruleset-drift: real drift on a reachable repo is
 * never discarded because a DIFFERENT repo's read failed. `queried === 0` is
 * the skip-green case — but ONLY when there are also no errors. A confirmed
 * 404 (repo absent) is folded into `errors` even when it drove `queried` to 0
 * (e.g. every declared repo turned out to be renamed/deleted); that is real
 * signal that `gh` worked, not "nothing was readable", so it must never be
 * swallowed by the soft skip.
 */
export function decideExit(input: {
  queried: number;
  errors: string[];
  unreachable: string[];
  strict?: boolean;
}): { code: 0 | 1; message: string } {
  const { queried, errors, unreachable, strict = false } = input;

  if (queried === 0 && errors.length === 0) return strictSkip("audit:bypass-actors", strict);

  if (errors.length > 0) {
    const lines = errors.map((err) => `audit:bypass-actors: ${err}`);
    if (unreachable.length > 0) {
      lines.push(`audit:bypass-actors: WARNING — could not query: ${unreachable.join(", ")}`);
    }
    return { code: 1, message: lines.join("\n") };
  }

  if (unreachable.length > 0) {
    return {
      code: 0,
      message: `audit:bypass-actors: OK (${queried} repos) — WARNING: could not query ${unreachable.join(", ")}`,
    };
  }

  return { code: 0, message: `audit:bypass-actors: OK (${queried} repos)` };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const strict = isStrict(argv, process.env);
  const attest = argv.includes("--attest");
  const label = "audit:bypass-actors";
  const file = loadDeclaredBypass(process.cwd());

  const configErrors = validateDeclaredBypass(file);
  if (configErrors.length > 0) {
    for (const err of configErrors) console.error(`${label}: ${err}`);
    process.exit(1);
  }

  const { observed, unreachable, absentErrors, queried } = observeRulesets(file.repos);

  const diffResult = diffBypassActors(Object.keys(observed), file.bypass.by_repo, observed);

  // #961: a clean diff is only meaningful if the credential could see the field
  // at all. Probed only when something was actually read — with `queried === 0`
  // the strict-skip path below already owns the outcome, and probing there would
  // turn an unauthenticated contributor's soft skip into a hard red.
  let capabilityFindings: string[] = [];
  if (queried > 0) {
    const verdict = assessBypassReadCapability({ declared: file.bypass.by_repo, observed });
    // Only pay for the network probe when the data cannot vouch for itself.
    const scopes = verdict.kind === "no-positive-control" ? probeCredentialScopes() : undefined;
    capabilityFindings = capabilityErrors(verdict, scopes);
  }

  const result: AuditResult = {
    ok: diffResult.ok && absentErrors.length === 0 && capabilityFindings.length === 0,
    errors: [...capabilityFindings, ...absentErrors, ...diffResult.errors],
  };
  const outcome = decideExit({ queried, errors: result.errors, unreachable, strict });

  if (attest) {
    const decision = decideAttestWrite({
      ok: result.ok,
      queried,
      total: file.repos.length,
      unreachable,
    });
    if (!decision.write) {
      if (outcome.code === 1) console.error(outcome.message);
      console.error(`${label}: ${decision.reason ?? "refusing to attest"}`);
      process.exit(1);
    }
    const who = runGh(["gh", "api", "user", "--jq", ".login"]);
    writeAttestation(process.cwd(), {
      attested_at: new Date().toISOString(),
      attested_by: who.ok ? who.stdout.trim() : "unknown",
      grace_days: file.bypass.attestation_grace_days,
      repos: Object.keys(observed).sort(),
      observed,
    });
    console.log(`${label}: OK (${queried} repos) — wrote ${ATTESTATION_PATH}`);
    process.exit(0);
  }

  if (outcome.code === 1) console.error(outcome.message);
  else if (outcome.message.includes("skipped")) console.warn(outcome.message);
  else console.log(outcome.message);
  process.exit(outcome.code);
}
