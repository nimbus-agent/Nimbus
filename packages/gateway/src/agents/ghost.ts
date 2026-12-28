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

function rankWeight(rank: ExpertiseRank): number {
  // defensive: "none" is filtered earlier in the findings loop
  if (rank === "none") return 0;
  if (rank === "high") return 3;
  if (rank === "medium") return 2;
  return 1; // "low"
}

export async function runGhost(input: GhostInput, ctx: GhostContext): Promise<GhostBrief> {
  const start = performance.now();
  const gaps: GapNote[] = [];
  const file = resolveAskedFile(ctx.db, input.file);
  const spaces = spacesToAsk(input, ctx, gaps);
  const deps = buildFanoutDeps(ctx);

  const findings: GhostFinding[] = [];
  let commitsLeftOut = 0;
  // The rank goes to every paired teammate whatever the space, so with no space to ask in it is not asked for either.
  if (spaces.length > 0) {
    const expertise = await fanOutExpertise(deps, { query: file.name, purpose: "ghost" });
    gaps.push(...expertise.gaps);
    const shared = await askTeammates(deps, spaces, { purpose: "ghost", types: GHOST_TYPES }, gaps);
    const itemsOf = new Map(shared.map((peer) => [peer.peerId, peer.items]));

    for (const { peerId, displayName, rank } of expertise.perPeer) {
      if (rank === "none") continue;
      const named = (itemsOf.get(peerId) ?? []).filter((it) => mentionsFile(it, file));
      // A commit is about lines, and these may be gone when no code here has the file. A pull request, an issue or an
      // incident is worth reading all the same.
      const context =
        file.entityId === null ? named.filter((it) => it.type !== "git_commit") : named;
      commitsLeftOut += named.length - context.length;
      if (context.length === 0) continue;
      findings.push({
        peerId,
        expert: displayName,
        rank,
        context: context
          .toSorted((a, b) => b.modifiedAt - a.modifiedAt)
          .map(({ title, snippet, service, modifiedAt }) => ({
            title,
            snippet,
            service,
            modifiedAt,
          })),
        suggestedContact: `Ask ${displayName ?? peerId} (${rank} relevance)`,
      });
    }
  }
  if (commitsLeftOut > 0) {
    gaps.push({
      category: "missing_connector",
      detail:
        `teammates' commits left out: ${String(commitsLeftOut)}. No code indexed on this machine has ` +
        `${file.name}, so they may be about code that is gone (\`code_index = true\` on its folder brings them in)`,
    });
  }
  findings.sort((a, b) => rankWeight(b.rank) - rankWeight(a.rank));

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
