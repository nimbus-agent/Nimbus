// `nimbus deps update [<pkg>] [--service <id>] [--offline]`: what each open dependency-bot PR changes for you, and its
// risk score (Phase 12 slice 7). Index reads first, then at most five upstream issue searches through the deps-read
// executor (I66) with what is left of the 15 s budget (U12); a brief is always emitted, with what was not reached in
// `## Gaps`. Synthesis may rewrite only `## Verdict`, and only with a local model (U0, `LOCAL_ONLY_SYNTHESIS_METHODS`).
// An unknown `--service` throws before any work, so `depsUpdate.briefError` reports it.

import type { Database } from "bun:sqlite";

import { assembleDepsUpdate } from "./_lib/deps-assemble.ts";
import { buildDepsUpdateBrief } from "./_lib/deps-brief.ts";
import type { DepsUpdateBrief, DepsUpstreamMode } from "./_lib/deps-types.ts";
import { type DepsUpstreamDeps, readUpstreamIssues } from "./_lib/deps-upstream.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

/** The invocation's budget (acceptance criterion 5). */
export const DEPS_UPDATE_BUDGET_MS = 15_000;

export type DepsUpdateInput = { readonly pkg?: string; readonly service?: string };

/**
 * How section 6 is read. `live` carries the deps-read slot's executor, the GitHub-base check and the owner's
 * repositories (U3a); the clock and the deadline are this invocation's, added here.
 */
export type DepsUpstreamSource =
  | { readonly mode: Exclude<DepsUpstreamMode, "live"> }
  | {
      readonly mode: "live";
      readonly deps: Omit<DepsUpstreamDeps, "nowMs" | "deadlineMs">;
    };

export type DepsUpdateContext = {
  readonly db: Database;
  /** `[security.project_repos]` (`loadDepsProjectRepos(configDir)`); `{}` with no config dir. */
  readonly projectRepos: Readonly<Record<string, string>>;
  readonly upstream: DepsUpstreamSource;
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
  readonly runner?: SynthesisRunner;
  /** The clock for the budget and `generatedAt`; `Date.now` by default. */
  readonly now?: () => number;
  /** Tests only; {@link DEPS_UPDATE_BUDGET_MS} by default. */
  readonly budgetMs?: number;
};

export async function runDepsUpdate(
  input: DepsUpdateInput,
  ctx: DepsUpdateContext,
): Promise<DepsUpdateBrief> {
  const start = performance.now();
  const nowMs = ctx.now ?? Date.now;
  const generatedAt = nowMs();
  const deadlineMs = generatedAt + (ctx.budgetMs ?? DEPS_UPDATE_BUDGET_MS);
  const source = ctx.upstream;
  const result = await assembleDepsUpdate(ctx.db, {
    ...(input.pkg === undefined ? {} : { pkg: input.pkg }),
    ...(input.service === undefined ? {} : { service: input.service }),
    projectRepos: ctx.projectRepos,
    nowMs,
    deadlineMs,
    readAtMs: generatedAt,
    upstream: (requests) =>
      readUpstreamIssues(
        requests,
        source.mode === "live"
          ? { mode: "live", deps: { ...source.deps, nowMs, deadlineMs } }
          : { mode: source.mode },
      ),
  });
  if (!result.ok) throw new Error(result.message);
  return buildDepsUpdateBrief(result, {
    generatedAt,
    latencyMs: Math.round(performance.now() - start),
    upstreamMode: source.mode,
  });
}

export function emitDepsUpdateBrief(
  input: DepsUpdateInput,
  ctx: DepsUpdateContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "depsUpdate.briefReady",
    briefErrorMethod: "depsUpdate.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runDepsUpdate(input, ctx),
  });
}
