import { fanOutExpertise } from "../federation/peer-fanout.ts";
import type { ExpertiseRank } from "../federation/types.ts";
import { mentionsFile, resolveAskedFile } from "./_lib/asked-file.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import {
  askTeammates,
  buildFanoutDeps,
  type FederatedAgentContext,
  type FileQuestion,
  spacesToAsk,
} from "./_lib/fanout-deps.ts";
import type { GapNote, GhostBrief, GhostFinding } from "./_lib/findings.ts";

const GHOST_TYPES = ["pr", "issue", "incident", "git_commit"] as const;

export type GhostInput = FileQuestion;

export type GhostContext = FederatedAgentContext;

const RANK_WEIGHT: Readonly<Record<ExpertiseRank, number>> = Object.freeze({
  high: 3,
  medium: 2,
  low: 1,
  none: 0,
});

export async function runGhost(input: GhostInput, ctx: GhostContext): Promise<GhostBrief> {
  const start = performance.now();
  const gaps: GapNote[] = [];
  const file = resolveAskedFile(ctx.db, input.file);
  const deps = buildFanoutDeps(ctx);
  const spaces = spacesToAsk(input, ctx, gaps);
  const shared = await askTeammates(deps, spaces, { purpose: "ghost", types: GHOST_TYPES }, gaps);

  let commitsLeftOut = 0;
  const knowing = shared.flatMap(({ peerId, displayName, items }) => {
    const named = items.filter((it) => mentionsFile(it, file));
    // A commit is about lines, and these may be gone when this machine's index has no such file. A pull request, an
    // issue or an incident is worth reading all the same.
    const kept = file.entityId === null ? named.filter((it) => it.type !== "git_commit") : named;
    commitsLeftOut += named.length - kept.length;
    return kept.length === 0 ? [] : [{ peerId, displayName, items: kept }];
  });
  if (commitsLeftOut > 0) {
    gaps.push({
      category: "missing_connector",
      detail:
        `teammates' commits left out: ${String(commitsLeftOut)}. This machine's index has no ` +
        `${file.name}, so they may be about code that is gone`,
    });
  }

  // Only these teammates are told the file's name: what they shared already holds it.
  const expertise = await fanOutExpertise(deps, {
    query: file.name,
    purpose: "ghost",
    peerIds: knowing.map((peer) => peer.peerId),
  });
  gaps.push(...expertise.gaps);
  const rankOf = new Map(expertise.perPeer.map((peer) => [peer.peerId, peer.rank]));

  const findings: GhostFinding[] = knowing.map(({ peerId, displayName, items }) => {
    // Their items name the file, so a missing rank (no answer, or a name too short to score) is a low one.
    const answered = rankOf.get(peerId) ?? "none";
    const rank = answered === "none" ? "low" : answered;
    return {
      peerId,
      expert: displayName,
      rank,
      context: items
        .toSorted((a, b) => b.modifiedAt - a.modifiedAt)
        .map(({ title, snippet, service, modifiedAt }) => ({
          title,
          snippet,
          service,
          modifiedAt,
        })),
      suggestedContact: `Ask ${displayName ?? peerId} (${rank} relevance)`,
    };
  });
  findings.sort((a, b) => RANK_WEIGHT[b.rank] - RANK_WEIGHT[a.rank]);

  return {
    kind: "ghost",
    agentVersion: 1,
    generatedAt: Date.now(),
    latencyMs: Math.round(performance.now() - start),
    gaps,
    query: { file: input.file },
    startEntityId: file.entityId,
    findings,
  };
}

export function emitGhostBrief(
  input: GhostInput,
  ctx: GhostContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "ghost.briefReady",
    briefErrorMethod: "ghost.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runGhost(input, ctx),
  });
}
