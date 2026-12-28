import type { PeerQueryResult } from "../federation/peer-fanout.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import {
  askTeammates,
  buildFanoutDeps,
  type FederatedAgentContext,
  spacesToAsk,
  type TeamQuestion,
} from "./_lib/fanout-deps.ts";
import type {
  FederatedItemLite,
  GapNote,
  HuddleBrief,
  HuddleContribution,
} from "./_lib/findings.ts";

const HUDDLE_TYPES = ["pr", "issue", "incident"] as const;
const DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000;

export type HuddleInput = TeamQuestion & { readonly sinceMs?: number };

export type HuddleContext = FederatedAgentContext;

function lite(it: {
  title: string;
  snippet: string;
  service: string;
  modifiedAt: number;
}): FederatedItemLite {
  return { title: it.title, snippet: it.snippet, service: it.service, modifiedAt: it.modifiedAt };
}

/** One teammate's items since the cutoff, by kind. */
function contributionOf(peer: PeerQueryResult, cutoff: number): HuddleContribution {
  const inWindow = peer.items.filter((it) => it.modifiedAt >= cutoff);
  const ofType = (type: string): FederatedItemLite[] =>
    inWindow.filter((it) => it.type === type).map(lite);
  return {
    peerId: peer.peerId,
    who: peer.displayName,
    prs: ofType("pr"),
    tickets: ofType("issue"),
    incidents: ofType("incident"),
  };
}

export async function runHuddle(input: HuddleInput, ctx: HuddleContext): Promise<HuddleBrief> {
  const start = performance.now();
  const gaps: GapNote[] = [];
  const sinceMs = input.sinceMs ?? DEFAULT_SINCE_MS;
  const cutoff = (ctx.now ?? Date.now)() - sinceMs;

  const spaces = spacesToAsk(input, ctx, gaps);
  const shared = await askTeammates(
    buildFanoutDeps(ctx),
    spaces,
    { purpose: "huddle", types: HUDDLE_TYPES },
    gaps,
  );
  const contributions = shared.map((peer) => contributionOf(peer, cutoff));

  return {
    kind: "huddle",
    agentVersion: 1,
    generatedAt: Date.now(),
    latencyMs: Math.round(performance.now() - start),
    gaps,
    query: { sinceMs },
    contributions: contributions.filter(
      (c) => c.prs.length + c.tickets.length + c.incidents.length > 0,
    ),
  };
}

export function emitHuddleBrief(
  input: HuddleInput,
  ctx: HuddleContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "huddle.briefReady",
    briefErrorMethod: "huddle.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runHuddle(input, ctx),
  });
}
