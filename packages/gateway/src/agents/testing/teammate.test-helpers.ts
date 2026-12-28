// A paired teammate whose gateway answers for real: the query gate and the expertise score run over the teammate's
// own index. Only the network between the two gateways is left out.
import type { Database } from "bun:sqlite";
import { SessionConsentCache } from "../../federation/consent-cache.ts";
import { scoreExpertise } from "../../federation/expertise.ts";
import { NamespaceStore } from "../../federation/namespace-store.ts";
import { answerFederatedQuery } from "../../federation/query-gate.ts";
import { upsertIndexedItemForSync } from "../../index/item-store.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import type { SendFederatedOverWireOptions } from "../../ipc/lan-client.ts";

const ASKER = "peer:asker";

/** The space the teammate shares with the asker, whatever its items' services and types are. */
export const TEAM_SPACE = "project:zurich";

const SHARED = [
  { kind: "service", value: "github" },
  { kind: "service", value: "filesystem" },
] as const;

type SyncedRow = Parameters<typeof upsertIndexedItemForSync>[1];

/** Writes one item the way a sync does: the row, its preview and its place in the graph. */
export function syncItem(
  db: Database,
  row: Pick<SyncedRow, "service" | "type" | "externalId" | "title" | "modifiedAt"> & {
    readonly bodyPreview?: string;
    readonly metadata?: Record<string, unknown>;
  },
): void {
  upsertIndexedItemForSync({ db, depth: "full" }, { ...row, syncedAt: row.modifiedAt });
}

/** An exported symbol of a source file, as the filesystem connector indexes it. */
export function syncSymbol(db: Database, file: string, name: string, repoRoot = "/work/web"): void {
  syncItem(db, {
    service: "filesystem",
    type: "code_symbol",
    externalId: `sym:${repoRoot}:${file}:${name}:function`,
    title: `${name} (function)`,
    bodyPreview: `${file}\nexport function ${name}() {}`,
    modifiedAt: 1,
    metadata: { name, kind: "function", file, repoRoot },
  });
}

/** Pairs `index` with one teammate and returns the teammate's index and the stand-in for the network. */
export function pairTeammate(index: LocalIndex): {
  readonly db: Database;
  /** Shares everything of the teammate's in one more space. */
  readonly share: (space: string) => void;
  /** Every question that reached the teammate, in order. */
  readonly asked: readonly { readonly method: string; readonly params: unknown }[];
  readonly sendOverWire: (o: SendFederatedOverWireOptions) => Promise<unknown>;
} {
  index.addLanPeer({
    peerId: "peer:bob",
    peerPubkey: new Uint8Array(32).fill(2),
    direction: "outbound",
    hostIp: "127.0.0.1",
    hostPort: 7402,
    displayName: "Bob",
  });
  const db = openMigratedMemoryDb();
  const store = new NamespaceStore(db);
  const share = (space: string): void => {
    store.publish(space, SHARED);
    store.grant(space, ASKER, "viewer", true);
  };
  share(TEAM_SPACE);
  const asked: { method: string; params: unknown }[] = [];
  const gate = {
    db,
    store,
    consentCache: new SessionConsentCache(),
    prompt: async () => "denied" as const,
    consentTimeoutMs: 1_000,
  };
  return {
    db,
    share,
    asked,
    sendOverWire: async ({ method, params }) => {
      asked.push({ method, params });
      const p = params as { namespace: string; purpose: string; query: string; types?: string[] };
      if (method === "federation.expertise") return scoreExpertise(db, p);
      return await answerFederatedQuery(gate, { peerId: ASKER, request: p });
    },
  };
}
