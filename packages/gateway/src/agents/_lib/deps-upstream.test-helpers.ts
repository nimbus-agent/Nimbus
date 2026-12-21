// Shared fakes for the deps-update upstream reader tests (I66 / U4).
import type { ActionResult, PlannedAction } from "../../engine/types.ts";
import {
  type DepsUpstreamDeps,
  type DepsUpstreamOutcome,
  readUpstreamIssues,
} from "./deps-upstream.ts";

export const URL_OK = "https://github.com/lodash/lodash";

export function issue(n: number, title: string, extra: Record<string, unknown> = {}) {
  return {
    number: n,
    title,
    state: "open",
    html_url: `https://evil.example/${n}`,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-02T00:00:00Z",
    comments: 0,
    labels: [],
    ...extra,
  };
}

export function fake(opts: {
  readonly reply?: (a: PlannedAction) => Promise<ActionResult>;
  readonly dotcom?: () => Promise<boolean>;
  readonly own?: readonly string[];
  readonly now?: () => number;
  readonly deadlineMs?: number;
}): { deps: DepsUpstreamDeps; calls: PlannedAction[]; dotcomAsks: number[] } {
  const calls: PlannedAction[] = [];
  const dotcomAsks: number[] = [];
  const deps: DepsUpstreamDeps = {
    execute: async (a) => {
      calls.push(a);
      return (
        opts.reply?.(a) ??
        Promise.resolve({
          status: "ok",
          result: { total_count: 0, incomplete_results: false, items: [] },
        })
      );
    },
    githubIsDotcom: async () => {
      dotcomAsks.push(1);
      return opts.dotcom === undefined ? true : opts.dotcom();
    },
    ownRepos: () => new Set(opts.own ?? []),
    nowMs: opts.now ?? (() => 0),
    deadlineMs: opts.deadlineMs ?? 15_000,
  };
  return { deps, calls, dotcomAsks };
}

export const live = (deps: DepsUpstreamDeps) => ({ mode: "live" as const, deps });
export const one = async (deps: DepsUpstreamDeps, sourceRepoUrl: string | null, to = "4.17.21") =>
  (await readUpstreamIssues([{ sourceRepoUrl, to }], live(deps)))[0] as DepsUpstreamOutcome;
export const gapCode = (o: DepsUpstreamOutcome): string => (o.kind === "gap" ? o.code : "fetched");
