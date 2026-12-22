import type { Database } from "bun:sqlite";
import { AgentCoordinator, type SubTask } from "../engine/coordinator.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import type { Evidence, ExpertBrief, ExpertFinding, GapNote } from "./_lib/findings.ts";
import { detectEmptyIndex } from "./_lib/gap-notes.ts";
import { subAgent } from "./_lib/sub-agent.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";
import {
  subBlame,
  subItemOpened,
  subItemResolvedBy,
  subPrAuthored,
} from "./expert/authorship-lanes.ts";
import { subChatMentions, subIncidentResolved, subPrReviewed } from "./expert/involvement-lanes.ts";
import type { ExpertEvidenceStream, SubAgentResult } from "./expert/lane-stream.ts";

export { subIncidentResolved, subPrReviewed } from "./expert/involvement-lanes.ts";
export type { ExpertEvidenceStream } from "./expert/lane-stream.ts";

/**
 * Two arms, exactly one supplied — `requireExpertParams` enforces that on the wire.
 *
 * `topicOrFile` is free text, matched with `LIKE` against indexed titles and previews. It
 * answers "who has touched things that look like this".
 *
 * `itemUrl` names one indexed item and answers from the graph edges around it — a
 * different and narrower question. It exists because a browser knows the URL of the issue
 * you are reading, and handing that item's TITLE to the free-text arm would answer about
 * every item whose title merely resembles it.
 */
export type ExpertInput = {
  topicOrFile?: string;
  itemUrl?: string;
  limit?: number;
};

export type ExpertContext = {
  db: Database;
  runner?: SynthesisRunner;
  notify: (method: string, params: unknown) => void;
  sessionId: string;
};

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 25;

function bucketConfidence(score: number, evidenceCount: number): "high" | "medium" | "low" {
  if (score >= 0.7 && evidenceCount >= 3) return "high";
  if (score >= 0.3 && evidenceCount >= 1) return "medium";
  return "low";
}

export function rankExpertFindings(
  streams: ExpertEvidenceStream[],
  limit: number,
): ExpertFinding[] {
  const merged = new Map<string, { displayName: string; evidence: Evidence[] }>();
  for (const s of streams) {
    const existing = merged.get(s.personId);
    if (existing === undefined) {
      merged.set(s.personId, { displayName: s.displayName, evidence: [...s.evidence] });
    } else {
      existing.evidence.push(...s.evidence);
    }
  }
  const rawScores: Array<{ personId: string; finding: ExpertFinding; total: number }> = [];
  for (const [personId, m] of merged.entries()) {
    const total = m.evidence.reduce((acc, e) => acc + e.weight, 0);
    rawScores.push({
      personId,
      total,
      finding: {
        personId,
        displayName: m.displayName,
        evidence: m.evidence.toSorted((a, b) => b.modifiedAt - a.modifiedAt),
        score: 0, // filled below after normalisation
        confidence: "low",
      },
    });
  }
  rawScores.sort((a, b) => b.total - a.total);
  const max = rawScores[0]?.total ?? 0;
  for (const r of rawScores) {
    const normalised = max === 0 ? 0 : r.total / max;
    r.finding.score = normalised;
    r.finding.confidence = bucketConfidence(normalised, r.finding.evidence.length);
  }
  return rawScores.slice(0, Math.min(limit, MAX_LIMIT)).map((r) => r.finding);
}

export async function runExpert(input: ExpertInput, ctx: ExpertContext): Promise<ExpertBrief> {
  const start = performance.now();
  const limit = Math.min(input.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  // Refused, NOT defaulted to "". Both fields are optional on the type, so an in-process
  // caller — the CLI, a test — can reach here with neither, and an empty topic makes the
  // five lexical lanes run `LIKE '%' || '' || '%'`, which matches every indexed title and
  // body preview. The caller would get a confident ranked list of the most active people
  // in the whole index in answer to a question they never asked, which is the exact
  // failure mode this arm exists to remove. `requireExpertParams` already refuses it on
  // the wire; the in-process path gets the same contract rather than a silent worst case.
  if (input.topicOrFile === undefined && input.itemUrl === undefined) {
    throw new Error("runExpert requires exactly one of { topicOrFile } or { itemUrl }");
  }
  const topic = input.topicOrFile ?? "";

  const preflightGaps: GapNote[] = [];
  const empty = detectEmptyIndex(ctx.db);
  if (empty !== null) preflightGaps.push(empty);

  const coordinator = new AgentCoordinator({
    sessionId: ctx.sessionId,
    parentId: `expert:${ctx.sessionId}`,
    depth: 1,
    toolCallCount: { value: 0 },
  });

  // The two arms do NOT both run. Mixing an edge-backed answer with a lexical one in a
  // single ranked list would let a title coincidence outrank someone the graph actually
  // links to the item, and a reader could not tell which was which.
  const itemUrl = input.itemUrl;
  const tasks: SubTask[] =
    itemUrl === undefined
      ? [
          subAgent(() => subBlame(ctx.db, topic)),
          subAgent(() => subPrAuthored(ctx.db, topic)),
          subAgent(() => subPrReviewed(ctx.db, topic)),
          subAgent(() => subIncidentResolved(ctx.db, topic)),
          subAgent(() => subChatMentions(ctx.db, topic)),
        ]
      : [
          subAgent(() => subItemOpened(ctx.db, itemUrl)),
          subAgent(() => subItemResolvedBy(ctx.db, itemUrl)),
        ];

  const results = await coordinator.run(tasks);

  const streams: ExpertEvidenceStream[] = [];
  const subAgentGaps: GapNote[] = [];
  for (const r of results) {
    if (r.status !== "done" || r.text === undefined) {
      const errorPart = r.errorText === undefined ? "" : `: ${r.errorText}`;
      subAgentGaps.push({
        category: "missing_connector",
        detail: `expert sub-agent #${r.taskIndex} failed${errorPart}`,
      });
      continue;
    }
    const decoded: SubAgentResult = JSON.parse(r.text);
    if (decoded.stream !== undefined) streams.push(decoded.stream);
    if (decoded.gap !== undefined) subAgentGaps.push(decoded.gap);
  }

  const ranked = rankExpertFindings(streams, limit);
  const brief: ExpertBrief = {
    kind: "expert",
    agentVersion: 1,
    generatedAt: Date.now(),
    latencyMs: Math.round(performance.now() - start),
    gaps: [...preflightGaps, ...subAgentGaps],
    // `topicOrFile` stays REQUIRED on the wire, so on the item arm it carries the item
    // URL: a consumer reading only that field still learns what was asked about, rather
    // than an invented topic. `itemUrl` names the same subject under its own key, for a
    // consumer that wants to know the question was item-shaped without parsing a URL.
    query: itemUrl === undefined ? { topicOrFile: topic } : { topicOrFile: itemUrl, itemUrl },
    ranked,
  };
  return brief;
}

export function emitExpertBrief(
  input: ExpertInput,
  ctx: ExpertContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "expert.briefReady",
    briefErrorMethod: "expert.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runExpert(input, ctx),
  });
}
