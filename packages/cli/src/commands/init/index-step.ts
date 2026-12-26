/** Everything up to the report: the config edit, the Gateway and the first sync. */

import { hasFlag } from "../../lib/flag-parsing.ts";
import { errorMessage } from "./error-message.ts";
import { applyInitPlan, initPlan } from "./plan.ts";
import { offerRestart } from "./restart-step.ts";
import type { DemoSymbolLike, InitDeps, InitOptions, InitOutcome } from "./types.ts";

const NOT_ANSWERING: InitOutcome = {
  kind: "restart-required",
  because: { kind: "not-answering" },
};

/**
 * Bring up a gateway that has this folder loaded, or return why there is none.
 *
 * A gateway that was ALREADY running cannot see a root we just appended: it reads
 * `[[filesystem.roots]]` once, at startup. Syncing anyway would index nothing and the closing
 * suggestion would be a fiction, so the user is asked for a restart first (`offerRestart`).
 */
async function ensureSyncableGateway(
  deps: InitDeps,
  repoRoot: string,
  addedRoot: boolean,
): Promise<InitOutcome | "ready"> {
  const check = (await deps.gatewayRunning()) ? await deps.restartCheck(repoRoot) : "unreachable";
  // Starting now would drop the state file of a live gateway and run a second one beside it.
  if (check === "silent") return NOT_ANSWERING;
  if (check !== "unreachable") {
    // A gateway that cannot say is trusted with a folder that was configured before this run.
    if (check === null ? !addedRoot : check.rootLoaded) return "ready";
    const answer = await offerRestart(deps, check);
    if (answer !== "restarting") return answer;
  }
  deps.log("");
  deps.log("Starting the gateway...");
  if (!(await deps.startGateway())) return { kind: "gateway-unavailable" };
  return await loadedAfterStart(deps, repoRoot);
}

/** One lost answer is asked for again; without an answer the folder is not called loaded. */
async function loadedAfterStart(deps: InitDeps, repoRoot: string): Promise<InitOutcome | "ready"> {
  let check = await deps.restartCheck(repoRoot);
  if (check === "silent" || check === "unreachable") check = await deps.restartCheck(repoRoot);
  if (check === "silent" || check === "unreachable") return NOT_ANSWERING;
  // An older gateway cannot say, but it has just read the file. A profile with folders of its own
  // replaces the ones in nimbus.toml, where init writes.
  return check === null || check.rootLoaded
    ? "ready"
    : { kind: "restart-required", because: { kind: "still-not-loaded" } };
}

/**
 * The demo symbol is a hint, not the job.
 *
 * A lookup that throws leaves an indexed repository indexed, so it degrades to
 * `null` — the generic next step — rather than failing a run that did its work.
 */
async function pickDemo(deps: InitDeps, repoRoot: string): Promise<DemoSymbolLike | null> {
  try {
    return await deps.demoSymbol(repoRoot);
  } catch (e) {
    deps.log(`  (could not read a demo symbol: ${errorMessage(e)})`);
    return null;
  }
}

/**
 * Sync, then ask the index for a demo symbol.
 *
 * A sync that throws is a real failure and is returned as one. It used to be
 * swallowed into the generic next step, which is how a `nimbus init` that
 * indexed nothing still exited 0.
 */
async function indexRepository(deps: InitDeps, repoRoot: string): Promise<InitOutcome> {
  deps.log("Indexing this repository...");
  try {
    await deps.syncFilesystem();
  } catch (e) {
    return { kind: "index-failed", message: errorMessage(e) };
  }
  return { kind: "indexed", demo: await pickDemo(deps, repoRoot) };
}

/** Outside a repository nothing is written; the gateway is still started for the role step. */
async function noRepoOutcome(args: string[], deps: InitDeps): Promise<InitOutcome> {
  if (hasFlag(args, "--no-sync")) return { kind: "no-repo", gatewayUp: false };
  if (await deps.gatewayRunning()) return { kind: "no-repo", gatewayUp: true };
  deps.log("Starting the gateway...");
  return (await deps.startGateway())
    ? { kind: "no-repo", gatewayUp: true }
    : { kind: "gateway-unavailable", outsideRepo: true };
}

/** Everything up to the report: config edit, gateway, sync. */
export async function initOutcome(args: string[], deps: InitDeps): Promise<InitOutcome> {
  const opts: InitOptions = { cwd: deps.cwd, configDir: deps.configDir };
  const plan = initPlan(opts);

  if (plan.kind === "no-repo") {
    return await noRepoOutcome(args, deps);
  }

  if (plan.kind === "already-configured") {
    deps.log(`Already configured: ${plan.repoRoot}`);
  } else {
    applyInitPlan(plan, opts);
    deps.log(`Added ${plan.repoRoot} to nimbus.toml (code indexing on).`);
  }

  if (hasFlag(args, "--no-sync")) {
    return { kind: "config-only" };
  }

  const gateway = await ensureSyncableGateway(deps, plan.repoRoot, plan.kind === "add-root");
  if (gateway !== "ready") return gateway;
  return await indexRepository(deps, plan.repoRoot);
}
