import { AgentCoordinator, type SubTask, type SubTaskResult } from "../engine/coordinator.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import type { GapNote } from "./_lib/findings.ts";
import { aggregateMissingEntityTypes, detectEmptyIndex } from "./_lib/gap-notes.ts";
import { subAgent } from "./_lib/sub-agent.ts";
import type { WhyBrief, WhyFinding, WhyInput } from "./_lib/why-types.ts";
import type { LaneInput, SubAgentResult, WhyContext } from "./why/lane-types.ts";
import { subAuthorship, subPullRequest, subTicket } from "./why/origin-lanes.ts";
import { armOf, occurredAtOf, resolveArm } from "./why/resolve-arms.ts";
import { subDiscussion, subDownstream, subDriver } from "./why/surroundings-lanes.ts";

export type { WhyContext } from "./why/lane-types.ts";

/** Decode the sub-agent results into findings + gap notes; a failed lane becomes a gap, not a throw. */
function collectLaneOutput(results: readonly SubTaskResult[]): {
  findings: WhyFinding[];
  gaps: GapNote[];
} {
  const findings: WhyFinding[] = [];
  const gaps: GapNote[] = [];
  for (const r of results) {
    if (r.status !== "done" || r.text === undefined) {
      gaps.push({
        category: "missing_connector",
        detail: `why sub-agent #${r.taskIndex} failed${
          r.errorText === undefined ? "" : `: ${r.errorText}`
        }`,
      });
      continue;
    }
    // Unguarded `JSON.parse` on purpose, and it stays safe only while this holds: `r.text` on a
    // `done` result is ALWAYS `JSON.stringify` of a locally-typed `SubAgentResult`, produced by
    // `subAgent` (`_lib/sub-agent.ts`) from one of the six lane functions in this file. No LLM
    // output, no network payload and no user input reaches it, so the text cannot be malformed
    // and `findings` cannot be a non-array. A throw inside a lane never arrives here either —
    // `execute()` rejects, and the coordinator converts that to `status: "error"`, which the
    // branch above turns into a gap.
    //
    // A try/catch here today would be a branch no test could reach, which the branch-coverage
    // floor would then charge us for. If a lane is ever backed by a model or a remote call,
    // that stops being true: parse into `unknown`, validate, and route a bad payload down the
    // failed-lane gap path above.
    const decoded: SubAgentResult = JSON.parse(r.text);
    if (decoded.findings !== undefined) findings.push(...decoded.findings);
    if (decoded.gap !== undefined) gaps.push(decoded.gap);
  }
  return { findings, gaps };
}

export async function runWhy(input: WhyInput, ctx: WhyContext): Promise<WhyBrief> {
  const start = performance.now();
  const preflightGaps: GapNote[] = [];
  const empty = detectEmptyIndex(ctx.db);
  if (empty !== null) preflightGaps.push(empty);

  const arm = armOf(input);
  const { subject, blame, pr, changeSubject, itemSubject, itemEntityId, queryRef, queryLine } =
    await resolveArm(input, ctx);

  const lane: LaneInput = {
    subject,
    blame,
    pr,
    itemEntityId,
    occurredAt: occurredAtOf(arm, { blame, pr, itemSubject }),
    arm,
  };

  const coordinator = new AgentCoordinator({
    sessionId: ctx.sessionId,
    parentId: `why:${ctx.sessionId}`,
    depth: 1,
    toolCallCount: { value: 0 },
  });

  const tasks: SubTask[] = [
    subAgent(() => subAuthorship(ctx.db, lane)),
    subAgent(() => subPullRequest(ctx.db, lane)),
    subAgent(() => subTicket(ctx.db, lane)),
    subAgent(() => subDiscussion(ctx.db, lane)),
    subAgent(() => subDriver(ctx.db, lane)),
    subAgent(() => subDownstream(ctx.db, lane)),
  ];

  const results = await coordinator.run(tasks);
  const { findings: allFindings, gaps: laneGaps } = collectLaneOutput(results);

  const gaps = aggregateMissingEntityTypes([...preflightGaps, ...laneGaps]);

  return {
    kind: "why",
    agentVersion: 1,
    generatedAt: Date.now(),
    latencyMs: Math.round(performance.now() - start),
    gaps,
    query: { ref: queryRef, line: queryLine },
    subject,
    ...(changeSubject === undefined ? {} : { changeSubject }),
    ...(itemSubject === undefined ? {} : { itemSubject }),
    findings: allFindings,
  };
}

export function emitWhyBrief(input: WhyInput, ctx: WhyContext): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "why.briefReady",
    briefErrorMethod: "why.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runWhy(input, ctx),
  });
}
