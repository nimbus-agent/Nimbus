import { mentionsFile, resolveAskedFile } from "./_lib/asked-file.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import {
  askTeammates,
  buildFanoutDeps,
  type FederatedAgentContext,
  type FileQuestion,
  spacesToAsk,
} from "./_lib/fanout-deps.ts";
import type { ConflictBrief, ConflictFinding, ConflictType, GapNote } from "./_lib/findings.ts";

const CONFLICT_TYPES = ["pr", "issue", "git_commit"] as const;

export type ConflictInput = FileQuestion;

export type ConflictContext = FederatedAgentContext;

function classify(itemType: string): ConflictType {
  if (itemType === "issue") return "assigned_ticket";
  if (itemType === "git_commit") return "recent_commit";
  // pr (and any default) -> open_pr. "open_branch" is intentionally NOT in CONFLICT_TYPES
  // (branch items aren't indexed yet); add a case here if it's ever added to the query.
  return "open_pr";
}

export async function runConflicts(
  input: ConflictInput,
  ctx: ConflictContext,
): Promise<ConflictBrief> {
  const start = performance.now();
  const gaps: GapNote[] = [];
  const file = resolveAskedFile(ctx.db, input.file);
  const spaces = spacesToAsk(input, ctx, gaps);
  const shared = await askTeammates(
    buildFanoutDeps(ctx),
    spaces,
    { purpose: "conflicts", types: CONFLICT_TYPES },
    gaps,
  );

  const collisions: ConflictFinding[] = shared.flatMap((peer) =>
    peer.items
      .filter((it) => mentionsFile(it, file))
      .map((it) => ({
        peerId: peer.peerId,
        who: peer.displayName,
        service: it.service,
        collisionType: classify(it.type),
        title: it.title,
        snippet: it.snippet,
        modifiedAt: it.modifiedAt,
      })),
  );
  collisions.sort((a, b) => b.modifiedAt - a.modifiedAt);

  return {
    kind: "conflict",
    agentVersion: 1,
    generatedAt: Date.now(),
    latencyMs: Math.round(performance.now() - start),
    gaps,
    query: { file: input.file },
    startEntityId: file.entityId,
    collisions,
  };
}

export function emitConflictsBrief(
  input: ConflictInput,
  ctx: ConflictContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "conflicts.briefReady",
    briefErrorMethod: "conflicts.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runConflicts(input, ctx),
  });
}
