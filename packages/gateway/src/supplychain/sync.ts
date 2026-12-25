/**
 * The `supply_chain` service (Phase 12 Wave 4, I70): once a day, for the repositories the owner
 * lists, what changed since the last release, who built its files, and what npm and PyPI say of the
 * packages. A step that fails leaves what it stored before and says why; the others still run.
 */

import { setTimeout as delay } from "node:timers/promises";
import type { StrictConfig } from "../config/strict-section.ts";
import type { SupplyChainConfig } from "../config/supply-chain-toml.ts";
import type { GithubHost } from "../connectors/github-host.ts";
import { ErasedDuringRunError } from "../db/erasure-watch.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { inOrder } from "../util/in-order.ts";
import { type FetchLike, networkFetch, supplyChainClient } from "./fetch.ts";
import { GAPS, StepGap } from "./gaps.ts";
import {
  type Partly,
  readChanges,
  readFiles,
  readPackages,
  readRelease,
  type StepDeps,
} from "./github-steps.ts";
import { readRegistries } from "./registry-step.ts";
import type { SupplyChainStore } from "./store.ts";
import { SUPPLY_CHAIN_SERVICE_ID, type SupplyStep } from "./types.ts";

export const SUPPLY_CHAIN_INTERVAL_MS = 86_400_000;
export const NO_REPOS_REASON = "[supply_chain] lists no repositories";
const CONFIG_REFUSED = "[supply_chain] in nimbus.toml is refused: ";

/** Why nothing can run, or null. */
export function supplyChainRefusal(config: StrictConfig<SupplyChainConfig>): string | null {
  if (config.kind === "error") return `${CONFIG_REFUSED}${config.message}`;
  return config.config.repos.length === 0 ? NO_REPOS_REASON : null;
}

/** Whether a recorded pause is one of ours, so a restart may lift it. */
export const isSupplyChainRefusal = (reason: string | null | undefined): boolean =>
  reason === NO_REPOS_REASON || reason?.startsWith(CONFIG_REFUSED) === true;

export interface SupplyChainSyncDeps {
  /** Read at every run, so an edit takes effect on the next one. */
  readonly config: () => StrictConfig<SupplyChainConfig>;
  readonly openStore: (signal: AbortSignal) => SupplyChainStore;
  readonly appendEvidenceEgress: (destination: string) => void;
  readonly canVerifySignatures: () => boolean;
  /** Which GitHub the stored token is for. */
  readonly githubHost: () => Promise<GithubHost>;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  readonly wait?: StepDeps["wait"];
}

export type SupplyChainSyncable = Syncable & {
  /** Ends a run in flight. Later runs of this syncable write nothing. */
  readonly stop: () => Promise<void>;
};

type RunStep = <T>(
  repo: string,
  step: SupplyStep,
  work: () => Promise<{ readonly value?: T; readonly gap?: Partly }>,
) => Promise<{ readonly ok: boolean; readonly value?: T | undefined }>;

function stepRunner(store: SupplyChainStore, now: () => number): RunStep {
  return async (repo, step, work) => {
    try {
      const { value, gap } = await work();
      store.step(repo, step, { ok: now(), ...(gap === undefined ? {} : { gap }) });
      return { ok: true, value };
    } catch (e) {
      // A rate limit, a refused token and a removal end the run; the scheduler handles them.
      if (!(e instanceof StepGap)) throw e;
      store.step(repo, step, { gap: e.gap });
      return { ok: false };
    }
  };
}

async function syncRepository(
  deps: StepDeps,
  runStep: RunStep,
  repo: string,
  canVerify: () => boolean,
): Promise<void> {
  const state = deps.store.attempt(repo, deps.now());
  const read = await runStep(repo, "release", async () => {
    const value = await readRelease(deps, repo);
    return value === undefined ? { gap: GAPS.noRelease } : { value };
  });
  const release = read.value;
  if (release !== undefined) {
    await runStep(repo, "changes", async () => ({ gap: await readChanges(deps, repo, release) }));
    await runStep(repo, "artifacts", async () => {
      if (!canVerify()) throw new StepGap(GAPS.cannotVerify);
      return { gap: await readFiles(deps, repo, release) };
    });
  } else if (read.ok) {
    deps.store.forgetStep(repo, "changes");
    deps.store.forgetStep(repo, "artifacts");
  }
  await runStep(repo, "packages", async () => ({ gap: await readPackages(deps, state) }));
}

export function createSupplyChainSyncable(options: SupplyChainSyncDeps): SupplyChainSyncable {
  let stopping = new AbortController();
  const now = options.now ?? Date.now;
  let running: Promise<unknown> = Promise.resolve();

  const run = async (ctx: SyncContext, signal: AbortSignal): Promise<void> => {
    const loaded = options.config();
    const refusal = supplyChainRefusal(loaded);
    if (loaded.kind === "error" || refusal !== null) throw new Error(refusal ?? CONFIG_REFUSED);
    const { config } = loaded;
    // Opened before the first wait: rows erased from here on do not come back.
    const store = options.openStore(signal);
    const token = (await ctx.getSharedSecret("github", "pat"))?.trim() ?? "";
    // Asked after the token is read: a sign-in to an Enterprise Server stores the address first, so a
    // token of one read here comes with its address, and is not sent to github.com.
    if (token === "" || (await options.githubHost()) !== "dotcom") return;
    const client = supplyChainClient({
      ctx,
      token,
      signal,
      appendEvidenceEgress: options.appendEvidenceEgress,
      fetch: options.fetch ?? networkFetch,
    });
    const wait = options.wait ?? ((ms: number) => delay(ms, undefined, { signal }));
    const deps: StepDeps = { client, store, now, wait };
    const runStep = stepRunner(store, now);
    const repos = store.begin(config.repos);
    await inOrder(repos, (repo) =>
      syncRepository(deps, runStep, repo, options.canVerifySignatures),
    );
    if (!config.registries) {
      for (const repo of repos) store.forgetStep(repo, "registries");
      return;
    }
    // One pass over the packages of every repository, and its outcome is each repository's.
    const outcome = await registriesOutcome(options, deps, config);
    for (const repo of repos) store.step(repo, "registries", outcome);
  };

  return {
    serviceId: SUPPLY_CHAIN_SERVICE_ID,
    defaultIntervalMs: SUPPLY_CHAIN_INTERVAL_MS,
    initialSyncDepthDays: 1,
    preflight: () => supplyChainRefusal(options.config()),
    async sync(ctx, cursor): Promise<SyncResult> {
      const t0 = performance.now();
      const { signal } = stopping;
      if (!signal.aborted) {
        const current = run(ctx, signal);
        running = current.catch(() => {});
        await current.catch((e: unknown) => {
          if (!signal.aborted && !(e instanceof ErasedDuringRunError)) throw e;
        });
      }
      return syncNoopResult(cursor, t0);
    },
    abortForRemoval: async () => {
      await stop();
      stopping = new AbortController(); // connected again, it may run
    },
    stop: () => stop(),
  };

  async function stop(): Promise<void> {
    stopping.abort();
    await running;
  }
}

async function registriesOutcome(
  { canVerifySignatures }: SupplyChainSyncDeps,
  deps: StepDeps,
  config: SupplyChainConfig,
): Promise<{ ok?: number; gap?: string }> {
  if (!canVerifySignatures()) return { gap: GAPS.cannotVerify };
  try {
    const left = await readRegistries(deps, config);
    return { ok: deps.now(), ...(left > 0 ? { gap: GAPS.versionsLeft(left) } : {}) };
  } catch (e) {
    if (e instanceof StepGap) return { gap: e.gap };
    throw e;
  }
}
