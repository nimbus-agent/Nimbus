// Phase 8 S6: `nimbus excellence` — how the services in scope are doing, in one read-only brief: the
// services and their owners, the top 3 by recent change, a 4-metric DORA snapshot for each, flag
// health, open incidents and (Phase 12 slice 9) open security findings. Staged: the scope first, then
// the independent lanes in parallel through the coordinator, then DORA for the ranked services. Every
// lane says why it could not be computed rather than showing 0. No write, no egress, no model in the
// lanes. The security lane is filled only when the IPC layer hands over `security` (the owner's local
// CLI, owner ruling X1); without it no security read runs.

import type { Database } from "bun:sqlite";

import { AgentCoordinator, type SubTask } from "../engine/coordinator.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { azureServiceGaps } from "./_lib/azure-gaps.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import { EXCELLENCE_SECURITY_REFUSAL } from "./_lib/excellence-disclosures.ts";
import {
  changeLane,
  DAY_MS,
  doraLane,
  flagsLane,
  guard,
  incidentsLane,
  resolveScope,
} from "./_lib/excellence-queries.ts";
import { type ExcellenceSecurityAccess, securityLane } from "./_lib/excellence-security.ts";
import type {
  ChangeRow,
  ExcellenceBrief,
  ExcellenceInput,
  FlagsSummary,
  IncidentRow,
  Lane,
  SecurityLaneRow,
} from "./_lib/excellence-types.ts";
import { decode, subAgent } from "./_lib/sub-agent.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

export const EXCELLENCE_DEFAULT_WINDOW_DAYS = 30;

export type ExcellenceContext = {
  readonly db: Database;
  readonly serviceConfigs: readonly ServiceConfig[];
  /** `[flags] stale_after_days`, resolved by the IPC handler. */
  readonly staleAfterDays: number;
  readonly notify: (method: string, params: unknown) => void;
  readonly sessionId: string;
  readonly runner?: SynthesisRunner;
  readonly now?: () => number;
  /**
   * Set by the IPC handler only for the owner's local CLI (X1). Absent, the security
   * lane is the refusal and no security sub-task runs: the lane fails closed.
   */
  readonly security?: ExcellenceSecurityAccess;
};

const LANE_LOST = "the lane did not finish";

/** The security sub-task, or none when the caller may not see the lane. */
function securityTasks(ctx: ExcellenceContext, declared: readonly ServiceConfig[]): SubTask[] {
  const access = ctx.security;
  if (access === undefined) return [];
  return [
    subAgent(() =>
      guard(() => securityLane(ctx.db, declared, ctx.serviceConfigs, access.loadProjectRepos())),
    ),
  ];
}

export async function runExcellence(
  input: ExcellenceInput,
  ctx: ExcellenceContext,
): Promise<ExcellenceBrief> {
  const start = performance.now();
  const now = (ctx.now ?? Date.now)();
  const windowDays = input.windowDays ?? EXCELLENCE_DEFAULT_WINDOW_DAYS;
  const windowMs = windowDays * DAY_MS;
  const query = { service: input.service ?? null, team: input.team ?? null, windowDays };
  const scope = resolveScope(ctx.db, ctx.serviceConfigs, query);
  const declaredOnly = "declared services only: no declared service is in scope";
  const coordinator = new AgentCoordinator({
    sessionId: ctx.sessionId,
    parentId: `excellence:${ctx.sessionId}`,
    depth: 1,
    toolCallCount: { value: 0 },
  });
  const noDeclared = scope.declared.length === 0;
  const tasks: SubTask[] = [
    subAgent(() => guard(() => changeLane(ctx.db, scope.declared, now, windowMs))),
    subAgent(() => guard(() => flagsLane(ctx.db, scope.declared, now, ctx.staleAfterDays))),
    subAgent(() => guard(() => incidentsLane(ctx.db, scope.declared))),
    ...securityTasks(ctx, scope.declared),
  ];
  const results = noDeclared ? [] : await coordinator.run(tasks);
  const lost: Lane<never> = { ok: false, reason: noDeclared ? declaredOnly : LANE_LOST };
  const change = decode<Lane<{ rows: ChangeRow[]; top: string[] }>>(results[0]?.text, lost);
  const flags = decode<Lane<FlagsSummary>>(results[1]?.text, lost);
  const incidents = decode<Lane<IncidentRow[]>>(results[2]?.text, lost);
  // The refusal is decided FIRST, before the no-declared fallback: no access, no security read.
  const security: ExcellenceBrief["security"] =
    ctx.security === undefined
      ? { ok: false, reason: EXCELLENCE_SECURITY_REFUSAL }
      : decode<Lane<SecurityLaneRow[]>>(results[3]?.text, lost);

  // DORA for the one `--service`, else the ranked services; never a guessed set.
  let dora: ExcellenceBrief["dora"];
  if (noDeclared) dora = lost;
  else if (query.service !== null) {
    dora = guard(() => doraLane(ctx.db, scope.declared, now, windowMs));
  } else if (!change.ok) dora = { ok: false, reason: "no recent-change ranking" };
  else {
    const top = new Set(change.value.top);
    dora = guard(() =>
      doraLane(
        ctx.db,
        scope.declared.filter((c) => top.has(c.serviceId)),
        now,
        windowMs,
      ),
    );
  }

  return {
    kind: "excellence",
    agentVersion: 1,
    generatedAt: now,
    latencyMs: Math.round(performance.now() - start),
    gaps: azureServiceGaps(
      ctx.db,
      scope.declared.flatMap((c) => c.repos),
    ),
    query,
    services: scope.services,
    change,
    dora,
    flags,
    incidents,
    security,
  };
}

export function emitExcellenceBrief(
  input: ExcellenceInput,
  ctx: ExcellenceContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "excellence.briefReady",
    briefErrorMethod: "excellence.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runExcellence(input, ctx),
  });
}
