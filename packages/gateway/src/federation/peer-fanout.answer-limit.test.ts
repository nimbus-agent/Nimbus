import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { KnownNamespaceStore } from "../index/known-namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { SendFederatedOverWireOptions } from "../ipc/lan-client.ts";
import { generateBoxKeypair } from "../ipc/lan-crypto.ts";
import {
  fanOutExpertise,
  fanOutPreflight,
  fanOutProbe,
  fanOutQuery,
  type PeerFanoutDeps,
} from "./peer-fanout.ts";

/** How long each fan-out waits for a colleague's gateway, and how many it asks at the same time. */
const PEERS = 12;
const MINUTE = 60_000;

function deps(send: NonNullable<PeerFanoutDeps["sendOverWire"]>): PeerFanoutDeps {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 38);
  const index = new LocalIndex(db);
  for (let i = 1; i <= PEERS; i++) {
    index.addLanPeer({
      peerId: `peer:${String(i).padStart(2, "0")}`,
      peerPubkey: new Uint8Array(32).fill(i),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7400 + i,
    });
  }
  const store = new KnownNamespaceStore(db);
  return { index, selfIdentity: generateBoxKeypair(), store, sendOverWire: send };
}

/** Runs `fanOut` against peers that all stay silent for one turn; counts how many were asked at once. */
async function mostAtOnce(fanOut: (d: PeerFanoutDeps) => Promise<unknown>): Promise<number> {
  let open = 0;
  let most = 0;
  await fanOut(
    deps(async () => {
      open++;
      most = Math.max(most, open);
      await Bun.sleep(5);
      open--;
      return { kind: "error", error: "no_grant" };
    }),
  );
  return most;
}

describe("a preflight asks a person, and then runs a command", () => {
  const req = { namespace: "n", ref: "HEAD", changedSurface: ["a.ts"], purpose: "x" };

  it("waits 40 minutes for each colleague and tells their gateway so", async () => {
    const sent: SendFederatedOverWireOptions[] = [];
    await fanOutPreflight(
      deps((opts) => {
        sent.push(opts);
        return Promise.resolve({ kind: "ok", passed: true, summary: "" });
      }),
      req,
    );
    expect(sent).toHaveLength(PEERS);
    for (const s of sent) {
      expect(s.answerTimeoutMs).toBe(40 * MINUTE);
      expect(s.params).toEqual({ ...req, waitMs: 40 * MINUTE });
    }
  });

  it("asks everybody at the same time, so one slow colleague does not use up the time of the next", async () => {
    expect(await mostAtOnce((d) => fanOutPreflight(d, req))).toBe(PEERS);
  });

  it("names a colleague where nobody answered among the gaps, never as one who declined", async () => {
    const out = await fanOutPreflight(
      deps(() => Promise.resolve({ kind: "error", error: "no_answer" })),
      req,
    );
    expect(out.perPeer).toEqual([]);
    expect(out.gaps).toHaveLength(PEERS);
    expect(out.gaps).toContainEqual({
      category: "missing_connector",
      detail: "peer peer:01: nobody answered in time",
    });
  });
});

describe("the other fan-outs ask a program", () => {
  const all: ReadonlyArray<readonly [string, (d: PeerFanoutDeps) => Promise<unknown>]> = [
    ["query", (d) => fanOutQuery(d, { namespace: "n", purpose: "x" })],
    [
      "expertise",
      (d) =>
        fanOutExpertise(d, {
          query: "q",
          purpose: "x",
          peerIds: d.index.listLanPeers().map((r) => r.peer_id),
        }),
    ],
    ["probe", (d) => fanOutProbe(d, { resourceRef: "r", purpose: "x" })],
  ];
  it.each(all)("%s: 5 seconds for each, five at a time", async (_name, fanOut) => {
    const limits = new Set<number>();
    await fanOut(
      deps((opts) => {
        limits.add(opts.answerTimeoutMs);
        return Promise.resolve({ kind: "error", error: "no_grant" });
      }),
    );
    expect([...limits]).toEqual([5000]);
    expect(await mostAtOnce(fanOut)).toBe(5);
  });
});
