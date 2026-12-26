import { hasFlag } from "../lib/flag-parsing.ts";
import { INIT_EXIT, initExitCode } from "./init/exit-codes.ts";
import {
  finishWithRole,
  offerLocalAuthAfterIndex,
  offerTourAfterIndex,
  roleStepAfterOutcome,
} from "./init/follow-up.ts";
import { initOutcome } from "./init/index-step.ts";
import { defaultInitDeps } from "./init/real-deps.ts";
import { reportOutcome } from "./init/report.ts";
import type { InitDeps } from "./init/types.ts";
import { parseRoleFlag, RoleFlagError } from "./init-role.ts";

export { INIT_EXIT, initExitCode } from "./init/exit-codes.ts";
export { TOUR_HINT } from "./init/follow-up.ts";
export { gatewayLogLines, readGatewayLogTail } from "./init/gateway-log.ts";
export { applyInitPlan, initPlan } from "./init/plan.ts";
export {
  asDemoSymbol,
  awaitGatewayState,
  defaultInitDeps,
  type GatewayStateWait,
  type InitEffects,
} from "./init/real-deps.ts";
export { nextStepLines } from "./init/report.ts";
export type {
  DemoSymbolLike,
  GatewayLogTail,
  InitDeps,
  InitOptions,
  InitOutcome,
  InitPlan,
} from "./init/types.ts";

const HELP_LINES: readonly string[] = [
  "nimbus init — set Nimbus up: index the git repository here (if any) and ask what you do",
  "",
  "Usage:",
  "  nimbus init [--no-sync] [--no-detect] [--role <role>]",
  "",
  "Flags:",
  "  --no-sync   write nimbus.toml only; do not start the Gateway and do not index",
  "  --no-detect do not offer to reuse existing gh/aws/kubectl/gcloud logins",
  '  --role      skip the "What do you do?" question (a pack role or id, engineering, design, other)',
  "  --help      this message",
  "",
  "Exit codes:",
  "  0  the repository was indexed (a `nimbus why` target may not exist yet),",
  "     or there is no git repository here (nothing to index)",
  "  1  usage error (an invalid --role)",
  "  2  the Gateway never became ready — nothing was indexed",
  "  3  the Gateway is reachable, but this repository was not indexed",
  "     (the sync failed, or a running Gateway was not restarted to see the new root)",
];

/**
 * The demo root is seeded by `nimbus demo`, never by `init`'s onboarding: its wizard would call
 * `connector auth` (refused by a demo-rooted gateway) and write a `nimbus.toml` the seeder then
 * overwrites. Refusing here — before `initOutcome` runs — is what keeps `init` from spawning a
 * gateway or touching the config file in demo mode at all.
 */
export const DEMO_INIT_REFUSAL =
  "The demo root is set up by `nimbus demo`, not `init` — run `nimbus demo` to seed the synthetic org, or run `nimbus init` without --demo for your real install.";

export async function runInit(args: string[], deps: InitDeps = defaultInitDeps()): Promise<void> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    for (const line of HELP_LINES) {
      deps.log(line);
    }
    process.exitCode = INIT_EXIT.ok;
    return;
  }

  if (deps.inDemoRoot) {
    deps.error(DEMO_INIT_REFUSAL);
    process.exitCode = INIT_EXIT.usage;
    return;
  }

  let flagRole: string | undefined;
  try {
    flagRole = parseRoleFlag(args);
  } catch (e) {
    if (!(e instanceof RoleFlagError)) throw e;
    deps.error(e.message);
    process.exitCode = INIT_EXIT.usage;
    return;
  }

  const outcome = await initOutcome(args, deps);
  reportOutcome(outcome, deps);
  const role = await roleStepAfterOutcome(outcome, flagRole, deps);
  if (role === "unknown-role") {
    process.exitCode = INIT_EXIT.usage;
    return;
  }
  if (role !== undefined) {
    await finishWithRole(outcome, role, args, deps);
    process.exitCode = initExitCode(outcome);
    return;
  }
  // `CI=true` skips it for the same reason `start.ts`'s first-run hint does: detection spawns up
  // to three CLIs, each with a 10 s bound, and a pipeline gains nothing from a login it cannot
  // approve. A non-TTY developer shell still gets the one-line count.
  if (outcome.kind === "indexed" && !hasFlag(args, "--no-detect") && process.env["CI"] !== "true") {
    await offerLocalAuthAfterIndex(deps);
  }
  // The tour is offered only on the arm that actually indexed something with a `file:line`
  // target — `--no-sync`, not-a-repo, an unavailable gateway, a restart-required root and a
  // failed sync all skip it, since `nimbus wow` needs a real substrate to tour. An `indexed`
  // outcome whose `demo` came back null skips it too: `nimbus wow`'s own `why` step reads the
  // same substrate `pickDemo` just read (both call `pickDemoSymbol`), so a null symbol here means
  // the tour's own plan would come back empty as well, and offering it would print "Nothing
  // indexed yet — run `nimbus init` in a repo." immediately after `init` just indexed this
  // repository. `CI=true` gets the same guard `offerLocalAuth` gets above, for the same reason: a
  // CI runner that allocates a TTY (`docker run -it`, some self-hosted runners) would otherwise
  // hang on `confirm`. A "no" answer, a non-interactive shell, or a skipped offer prints nothing
  // extra here: `nextStepLines` already names `nimbus wow` for this outcome. The whole thing —
  // including the prompt itself — is wrapped in one catch (`offerTourAfterIndex`): `runTour`'s
  // contract is that anything after the config write degrades to the generic hint rather than
  // failing `init`.
  if (outcome.kind === "indexed" && outcome.demo !== null && process.env["CI"] !== "true") {
    await offerTourAfterIndex(deps);
  }
  // Assigned unconditionally: the exit code is derived from the outcome that
  // was just reported, so no earlier writer (runStart's failure signal, say)
  // can leave the two disagreeing. This is also what resets process.exitCode after a runTour
  // failure above — CliExit or otherwise — back to init's own, already-successful verdict.
  process.exitCode = initExitCode(outcome);
}
