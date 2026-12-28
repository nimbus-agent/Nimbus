import type { Database } from "bun:sqlite";
import {
  fanOutQuery,
  type PeerFanoutDeps,
  type PeerQueryResult,
} from "../../federation/peer-fanout.ts";
import type { FederatedItem } from "../../federation/types.ts";
import type { KnownNamespaceStore } from "../../index/known-namespace-store.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { sendFederatedOverWire } from "../../ipc/lan-client.ts";
import type { BoxKeypair } from "../../ipc/lan-crypto.ts";
import type { GapNote } from "./findings.ts";
import type { SynthesisRunner } from "./synthesis-llm.ts";

/** Common federation context shared by the cross-colleague agents (ghost / conflicts / huddle). */
export type FanoutCtx = {
  index: LocalIndex;
  selfIdentity: BoxKeypair;
  store: KnownNamespaceStore;
  sendOverWire?: typeof sendFederatedOverWire;
  /** Injectable clock for deterministic window tests; production omits it (defaults Date.now). */
  now?: () => number;
};

/** What a federated agent is handed: the fan-out dependencies and the brief's own seams. */
export type FederatedAgentContext = FanoutCtx & {
  db: Database;
  runner?: SynthesisRunner;
  notify: (method: string, params: unknown) => void;
  sessionId: string;
};

/**
 * Builds the `fanOutQuery`/`fanOutExpertise` dependency bundle from an agent context,
 * spreading the optional `sendOverWire`/`now` only when present (exactOptional-safe).
 */
export function buildFanoutDeps(ctx: FanoutCtx): PeerFanoutDeps {
  const deps: {
    index: LocalIndex;
    selfIdentity: BoxKeypair;
    store: KnownNamespaceStore;
    sendOverWire?: typeof sendFederatedOverWire;
    now?: () => number;
  } = {
    index: ctx.index,
    selfIdentity: ctx.selfIdentity,
    store: ctx.store,
  };
  if (ctx.sendOverWire !== undefined) deps.sendOverWire = ctx.sendOverWire;
  if (ctx.now !== undefined) deps.now = ctx.now;
  return deps;
}

/** Where a question about teammates may go. */
export type TeamQuestion = {
  /** The spaces named for it. None means every space a teammate has answered in before. */
  readonly namespaces: readonly string[];
  /** Set when the question must not leave this machine: the reason, as the brief states it. */
  readonly localOnly?: string;
};

/** A question about teammates' work on one file. */
export type FileQuestion = TeamQuestion & { readonly file: string };

/**
 * The spaces to ask in: the named ones, else every space a teammate has answered in before, and none for a question
 * that must not leave this machine. When that leaves nobody to ask, `gaps` says why.
 */
export function spacesToAsk(
  question: TeamQuestion,
  ctx: FanoutCtx,
  gaps: GapNote[],
): readonly string[] {
  if (question.localOnly !== undefined) {
    gaps.push({ category: "missing_connector", detail: question.localOnly });
    return [];
  }
  const spaces =
    question.namespaces.length > 0
      ? question.namespaces
      : [...new Set(ctx.store.list().map((known) => known.namespace))];
  if (spaces.length === 0) {
    gaps.push({
      category: "missing_connector",
      detail: "no known namespaces — pass --namespace <name>",
    });
  }
  if (ctx.index.listLanPeers().length === 0) {
    gaps.push({
      category: "missing_connector",
      detail: "no paired peers — run `nimbus team pair`",
    });
  }
  return spaces;
}

/**
 * Asks the paired teammates in each of `spaces` and returns what each of them shared. An item or a refusal that comes
 * back for several spaces counts once.
 */
export async function askTeammates(
  deps: PeerFanoutDeps,
  spaces: readonly string[],
  req: { readonly purpose: string; readonly types: readonly string[] },
  gaps: GapNote[],
): Promise<readonly PeerQueryResult[]> {
  const answers = await Promise.all(
    spaces.map((namespace) => fanOutQuery(deps, { namespace, ...req })),
  );
  const refusals = new Map(answers.flatMap((a) => a.gaps).map((gap) => [gap.detail, gap]));
  gaps.push(...refusals.values());

  const byPeer = new Map<
    string,
    { displayName: string | null; items: Map<string, FederatedItem> }
  >();
  for (const { peerId, displayName, items } of answers.flatMap((a) => a.perPeer)) {
    const shared = byPeer.get(peerId) ?? { displayName, items: new Map<string, FederatedItem>() };
    for (const item of items) shared.items.set(item.id, item);
    byPeer.set(peerId, shared);
  }
  return [...byPeer].map(([peerId, { displayName, items }]) => ({
    peerId,
    displayName,
    items: [...items.values()],
  }));
}
