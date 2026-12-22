/** What `nimbus init` offers once it has reported: the role question, the local logins and the tour. */

import { hasFlag } from "../../lib/flag-parsing.ts";
import { stripControlChars } from "../../lib/strip-control-chars.ts";
import { type RoleAnswer, runRoleStep } from "../init-role.ts";
import { errorMessage } from "./error-message.ts";
import type { InitDeps, InitOutcome } from "./types.ts";

/**
 * Printed only when the tour was actually attempted and something in it threw — `confirmTour`
 * itself rejecting, or an accepted `runTour` failing partway through. `runTour`'s own contract is
 * that anything after the config write degrades to this generic hint rather than failing `init`,
 * so a thrown `CliExit` and a plain thrown `Error` both land here rather than surfacing as an
 * `init` failure. A "no" answer or a non-interactive shell never reaches this: nothing throws, so
 * the `catch` below never runs — `nextStepLines` already names `nimbus wow` for those cases.
 */
export const TOUR_HINT = "Run `nimbus wow` any time for a guided tour of what was just indexed.";

/**
 * Offer to reuse local CLI logins once the repository is indexed. The index already succeeded,
 * so a failure to LOOK is reported and never turns into a failed init.
 */
export async function offerLocalAuthAfterIndex(deps: InitDeps): Promise<void> {
  try {
    await deps.offerLocalAuth(deps.interactive);
  } catch (e) {
    // The index succeeded; failing to LOOK for logins must not turn that into a failed init.
    deps.error(`Could not check for existing logins: ${errorMessage(e)}`);
  }
}

/**
 * Offer `nimbus wow` on an interactive terminal. One catch covers the prompt AND the tour, so
 * anything either throws — a `CliExit` included — degrades to `TOUR_HINT` rather than failing
 * `init`.
 */
export async function offerTourAfterIndex(deps: InitDeps): Promise<void> {
  try {
    if (deps.interactive && (await deps.confirmTour())) {
      await deps.runTour();
    }
  } catch {
    deps.log(TOUR_HINT);
  }
}

/**
 * The "What do you do?" step, run only once a gateway is up and only when it applies: a `--role`
 * was given, there is no repository here (the role step is then the whole job), or this is an
 * interactive terminal outside CI. Inside a repository on a non-interactive shell with no `--role`
 * it never runs, so that path stays exactly what it was (`undefined` = today's flow). The prompt
 * is suppressed under `CI=true` even on a TTY, as every other `init` prompt is.
 */
export async function roleStepAfterOutcome(
  outcome: InitOutcome,
  flagRole: string | undefined,
  deps: InitDeps,
): Promise<RoleAnswer | "unknown-role" | undefined> {
  const gatewayUp = outcome.kind === "indexed" || (outcome.kind === "no-repo" && outcome.gatewayUp);
  if (!gatewayUp) return undefined;
  const interactive = deps.interactive && process.env["CI"] !== "true";
  if (flagRole === undefined && outcome.kind === "indexed" && !interactive) return undefined;
  try {
    const r = await runRoleStep(flagRole, { ...deps.role, interactive });
    if (r.kind !== "unknown-role") return r;
    deps.error(r.message);
    if (outcome.kind === "indexed") deps.error("The repository was indexed.");
    return "unknown-role";
  } catch (e) {
    // The repository step already succeeded; a failure here is reported, never a failed init.
    deps.error(
      `Could not finish setting Nimbus up for your role: ${stripControlChars(errorMessage(e))}`,
    );
    return { kind: "other" };
  }
}

/**
 * After the role step: Engineering keeps today's login-adoption offer (outside a repository with a
 * pointer to where code gets indexed); other answers skip it, since those logins are developer
 * tools. The tour offer keeps today's rule for every answer.
 */
export async function finishWithRole(
  outcome: InitOutcome,
  role: RoleAnswer,
  args: string[],
  deps: InitDeps,
): Promise<void> {
  if (role.kind === "engineering") {
    if (outcome.kind === "no-repo") {
      deps.log("No git repository here; run nimbus init inside one to index code.");
    }
    if (!hasFlag(args, "--no-detect") && process.env["CI"] !== "true") {
      await offerLocalAuthAfterIndex(deps);
    }
  }
  if (outcome.kind === "indexed" && outcome.demo !== null && process.env["CI"] !== "true") {
    await offerTourAfterIndex(deps);
  } else if (outcome.kind === "no-repo") {
    deps.log("");
    deps.log("Any time: nimbus wow");
  }
}
