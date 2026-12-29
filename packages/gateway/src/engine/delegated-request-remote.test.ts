import { describe, expect, it } from "bun:test";
import type { LanPeerRow, LocalIndex } from "../index/local-index.ts";
import type {
  SendFederatedOverWireOptions,
  sendFederatedOverWire as SendFederatedOverWireType,
} from "../ipc/lan-client.ts";
import type { BoxKeypair } from "../ipc/lan-crypto.ts";
import { buildDelegatedRequestRemote } from "./delegated-request-remote.ts";
import type { DelegationStore } from "./delegation-store.ts";

// ---------------------------------------------------------------------------
// Minimal fakes — no real DB or network needed.
// ---------------------------------------------------------------------------

function fakeStore(delegate: string | undefined): Pick<DelegationStore, "activeDelegateePeer"> {
  return {
    activeDelegateePeer: (_at: string, _svc: string, _now: number) => delegate,
  } as Pick<DelegationStore, "activeDelegateePeer">;
}

function fakeIndex(
  peers: Partial<LanPeerRow>[],
): Pick<LocalIndex, "listLanPeers" | "markLanPeerProto"> {
  return {
    listLanPeers: () => peers as LanPeerRow[],
    // The outbound link policy (lanLinkFor) writes the ratchet through the index.
    markLanPeerProto: () => {},
  } as Pick<LocalIndex, "listLanPeers" | "markLanPeerProto">;
}

const selfIdentity: BoxKeypair = {
  publicKey: new Uint8Array(32),
  secretKey: new Uint8Array(32),
};

/** A peer row with a valid LAN address, used by the wire-path tests. */
const reachablePeer: Partial<LanPeerRow> = {
  peer_id: "peer:bob",
  peer_pubkey: new Uint8Array(32),
  direction: "inbound",
  host_ip: "192.168.1.5",
  host_port: 4242,
  display_name: null,
  write_allowed: 0,
  paired_at: "2026-01-01T00:00:00.000Z",
  last_seen_at: null,
};

/** Build a type-safe sendOverWire fake that resolves to the given value. */
function fakeSend(response: unknown): typeof SendFederatedOverWireType {
  return async () => response;
}

/** Build a type-safe sendOverWire fake that throws. */
function fakeSendThrows(message: string): typeof SendFederatedOverWireType {
  return async () => {
    throw new Error(message);
  };
}

// ---------------------------------------------------------------------------
// Line 27, block 1, branch 1 — defensive/unreachable — see true-coverage spec §5
// `actionType.split(".")[0]` always returns a non-undefined string; the `?? ""`
// null-coalescing arm can never fire at runtime.
// ---------------------------------------------------------------------------

describe("buildDelegatedRequestRemote (I20)", () => {
  it("returns timeout when no active delegate exists", async () => {
    const fn = buildDelegatedRequestRemote({
      store: fakeStore(undefined) as DelegationStore,
      index: fakeIndex([]) as unknown as LocalIndex,
      selfIdentity,
      consentTimeoutMs: 30_000,
      now: () => 1000,
    });
    const result = await fn("email.send");
    expect(result).toEqual({ kind: "timeout" });
  });

  // Line 31, block 3, branch 0 — row found but host_ip is null.
  it("returns timeout when the peer row has a null host_ip (no LAN address yet)", async () => {
    const fn = buildDelegatedRequestRemote({
      store: fakeStore("peer:bob") as DelegationStore,
      index: fakeIndex([
        {
          peer_id: "peer:bob",
          peer_pubkey: new Uint8Array(32),
          direction: "inbound",
          host_ip: null,
          host_port: 4242,
          display_name: null,
          write_allowed: 0,
          paired_at: "2026-01-01T00:00:00.000Z",
          last_seen_at: null,
        },
      ]) as unknown as LocalIndex,
      selfIdentity,
      consentTimeoutMs: 30_000,
      now: () => 1000,
    });
    const result = await fn("email.send");
    expect(result).toEqual({ kind: "timeout" });
  });

  // Line 31, block 3, branch 0 — also covers the host_port === null arm.
  it("returns timeout when the peer row has a null host_port", async () => {
    const fn = buildDelegatedRequestRemote({
      store: fakeStore("peer:bob") as DelegationStore,
      index: fakeIndex([
        {
          peer_id: "peer:bob",
          peer_pubkey: new Uint8Array(32),
          direction: "inbound",
          host_ip: "192.168.1.5",
          host_port: null,
          display_name: null,
          write_allowed: 0,
          paired_at: "2026-01-01T00:00:00.000Z",
          last_seen_at: null,
        },
      ]) as unknown as LocalIndex,
      selfIdentity,
      consentTimeoutMs: 30_000,
      now: () => 1000,
    });
    const result = await fn("email.send");
    expect(result).toEqual({ kind: "timeout" });
  });

  // Line 44, block 5, branch 1 — wire returns a non-boolean approved value.
  it("returns timeout when the wire response has a non-boolean approved field", async () => {
    const fn = buildDelegatedRequestRemote({
      store: fakeStore("peer:bob") as DelegationStore,
      index: fakeIndex([reachablePeer]) as unknown as LocalIndex,
      selfIdentity,
      consentTimeoutMs: 30_000,
      now: () => 1000,
      sendOverWire: fakeSend({ approved: "yes" }),
    });
    const result = await fn("email.send");
    expect(result).toEqual({ kind: "timeout" });
  });

  // Line 44, block 5, branch 0 — wire returns a proper boolean approval (happy path).
  it("returns answered with approved=true when the wire confirms approval", async () => {
    const fn = buildDelegatedRequestRemote({
      store: fakeStore("peer:bob") as DelegationStore,
      index: fakeIndex([reachablePeer]) as unknown as LocalIndex,
      selfIdentity,
      consentTimeoutMs: 30_000,
      now: () => 1000,
      sendOverWire: fakeSend({ approved: true }),
    });
    const result = await fn("email.send");
    expect(result).toEqual({ kind: "answered", peerId: "peer:bob", approved: true });
  });

  it("returns a no only when the delegate's gateway says that somebody answered", async () => {
    const answers: ReadonlyArray<readonly [unknown, unknown]> = [
      [
        { approved: false, outcome: "answered" },
        { kind: "answered", peerId: "peer:bob", approved: false },
      ],
      // Nobody was at the delegate's screen: the owner is asked instead.
      [{ approved: false, outcome: "no_answer" }, { kind: "timeout" }],
      // An older gateway answers a bare false both for a no and for silence, so it is read as silence.
      [{ approved: false }, { kind: "timeout" }],
      [{ approved: false, outcome: "denied" }, { kind: "timeout" }],
      [null, { kind: "timeout" }],
    ];
    for (const [reply, expected] of answers) {
      const fn = buildDelegatedRequestRemote({
        store: fakeStore("peer:bob") as DelegationStore,
        index: fakeIndex([reachablePeer]) as unknown as LocalIndex,
        selfIdentity,
        consentTimeoutMs: 30_000,
        now: () => 1000,
        sendOverWire: fakeSend(reply),
      });
      expect(await fn("email.send")).toEqual(expected as never);
    }
  });

  it("waits as long as the owner's own gateway asks, two minutes at most, and tells the delegate's", async () => {
    const sent: SendFederatedOverWireOptions[] = [];
    for (const consentTimeoutMs of [30_000, 120_000, 3_600_000]) {
      const fn = buildDelegatedRequestRemote({
        store: fakeStore("peer:bob") as DelegationStore,
        index: fakeIndex([reachablePeer]) as unknown as LocalIndex,
        selfIdentity,
        consentTimeoutMs,
        sendOverWire: (opts) => {
          sent.push(opts);
          return Promise.resolve({ approved: true, outcome: "answered" });
        },
      });
      await fn("email.send");
    }
    expect(sent.map((s) => s.answerTimeoutMs)).toEqual([35_000, 125_000, 125_000]);
    expect(sent.map((s) => s.params)).toEqual([
      { actionType: "email.send", waitMs: 35_000 },
      { actionType: "email.send", waitMs: 125_000 },
      { actionType: "email.send", waitMs: 125_000 },
    ]);
  });

  // Catch branch — wire throws.
  it("returns timeout when the wire call throws", async () => {
    const fn = buildDelegatedRequestRemote({
      store: fakeStore("peer:bob") as DelegationStore,
      index: fakeIndex([reachablePeer]) as unknown as LocalIndex,
      selfIdentity,
      consentTimeoutMs: 30_000,
      now: () => 1000,
      sendOverWire: fakeSendThrows("connection refused"),
    });
    const result = await fn("email.send");
    expect(result).toEqual({ kind: "timeout" });
  });
});
