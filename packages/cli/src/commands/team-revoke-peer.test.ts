import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { PanicClient } from "./panic.ts";
import { routeTeam } from "./team-entry.ts";
import {
  FREEZE_REMINDER,
  parseRevokePeerArgs,
  type RevokePeerIo,
  runRevokePeerWithIo,
  runTeamRevokePeer,
} from "./team-revoke-peer.ts";

const SECRET = "s3cr3t-revoke-peer-sentinel";

type Call = { method: string; params: unknown };

function fakeIo(
  opts: {
    tty?: boolean;
    answers?: string[];
    running?: boolean;
    reply?: () => unknown;
    connectFails?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const asked: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(opts.answers ?? [])];
  let exitCode = 0;
  let disconnected = 0;
  const client: PanicClient = {
    connect: async () => {
      if (opts.connectFails === true) throw new Error("connect ECONNREFUSED");
    },
    disconnect: async () => {
      disconnected++;
    },
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === "session.declareKind") return {} as T;
      const r = opts.reply?.() ?? {
        peerId: "peer:a",
        name: "laptop",
        grantsRevoked: 2,
        teamVaultGrantsRevoked: 1,
        delegationsRevoked: 3,
        pairingRemoved: true,
        policyAnchorPinned: false,
        extra: SECRET,
      };
      if (r instanceof Error) throw r;
      return r as T;
    },
  };
  const io: RevokePeerIo = {
    isTty: opts.tty ?? false,
    ask: async (q) => {
      asked.push(q);
      const a = answers.shift();
      if (a === undefined) throw new Error("unexpected question");
      return a;
    },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    setExitCode: (n) => {
      exitCode = n;
    },
    readState: async () => (opts.running === false ? undefined : { socketPath: "sock" }),
    makeClient: () => client,
    demo: false,
  };
  return {
    io,
    calls,
    asked,
    out: () => out.join(""),
    err: () => err.join(""),
    exitCode: () => exitCode,
    disconnected: () => disconnected,
  };
}

describe("nimbus team revoke-peer", () => {
  it("parses a peer and --yes; refuses no peer, two peers, or a flag as the peer", () => {
    expect(parseRevokePeerArgs(["laptop"])).toEqual({ peer: "laptop", yes: false });
    expect(parseRevokePeerArgs(["--yes", "ab12"])).toEqual({ peer: "ab12", yes: true });
    expect(() => parseRevokePeerArgs([])).toThrow("Usage: nimbus team revoke-peer");
    expect(() => parseRevokePeerArgs(["a", "b"])).toThrow("Usage");
    expect(() => parseRevokePeerArgs(["--bogus"])).toThrow("Usage");
  });

  it("is routed from `nimbus team`", async () => {
    const seen: string[][] = [];
    const noop = async () => undefined;
    await routeTeam(["revoke-peer", "laptop", "--yes"], {
      schedule: noop,
      listen: noop,
      team: noop,
      revokePeer: async (argv) => {
        seen.push(argv);
      },
    });
    expect(seen).toEqual([["laptop", "--yes"]]);
  });

  it("--yes declares kind cli first, then calls team.revokePeer, and prints the result", async () => {
    const f = fakeIo();
    await runRevokePeerWithIo(["laptop", "--yes"], f.io);
    expect(f.calls.map((c) => c.method)).toEqual(["session.declareKind", "team.revokePeer"]);
    expect(f.calls[0]?.params).toEqual({ kind: "cli" });
    expect(f.calls[1]?.params).toEqual({ peer: "laptop" });
    expect(f.out()).toContain(
      "Revoked laptop (peer:a): 2 namespace grants, 1 team-vault grant and 3 delegations revoked; LAN pairing removed.",
    );
    expect(f.out()).not.toContain("nimbus policy freeze");
    expect(f.out()).not.toContain(SECRET);
    expect(f.exitCode()).toBe(0);
    expect(f.disconnected()).toBe(1);
  });

  it("policyAnchorPinned: true prints the freeze reminder", async () => {
    const f = fakeIo({
      reply: () => ({
        peerId: "peer:a",
        name: "laptop",
        grantsRevoked: 0,
        pairingRemoved: true,
        policyAnchorPinned: true,
      }),
    });
    await runRevokePeerWithIo(["laptop", "--yes"], f.io);
    expect(f.out()).toContain(FREEZE_REMINDER);
    expect(f.out()).toContain("nimbus policy freeze");
  });

  it("an ambiguous name is refused by the gateway: printed, exit 1", async () => {
    const f = fakeIo({
      reply: () =>
        new Error('ambiguous_peer: "twin" names 2 peers; use a fingerprint: twin ab; twin cd'),
    });
    await runRevokePeerWithIo(["twin", "--yes"], f.io);
    expect(f.err()).toContain("ambiguous_peer");
    expect(f.err()).toContain("use a fingerprint");
    expect(f.out()).toBe("");
    expect(f.exitCode()).toBe(1);
    expect(f.disconnected()).toBe(1);
  });

  it("non-TTY without --yes: exit 2, no question, nothing sent", async () => {
    const f = fakeIo({ tty: false });
    await runRevokePeerWithIo(["laptop"], f.io);
    expect(f.exitCode()).toBe(2);
    expect(f.asked).toEqual([]);
    expect(f.calls).toEqual([]);
  });

  it("TTY: y/n confirm; a no changes nothing, a yes revokes", async () => {
    const no = fakeIo({ tty: true, answers: ["n"] });
    await runRevokePeerWithIo(["laptop"], no.io);
    expect(no.asked[0]).toContain("[y/N]");
    expect(no.calls).toEqual([]);
    expect(no.exitCode()).toBe(1);

    const yes = fakeIo({ tty: true, answers: ["y"] });
    await runRevokePeerWithIo(["laptop"], yes.io);
    expect(yes.calls.map((c) => c.method)).toContain("team.revokePeer");
  });

  it("a failed connection is reported with the command prefix and exits 1", async () => {
    const f = fakeIo({ connectFails: true });
    await runRevokePeerWithIo(["laptop", "--yes"], f.io);
    expect(f.err()).toContain("nimbus team revoke-peer: connect ECONNREFUSED");
    expect(f.exitCode()).toBe(1);
    expect(f.disconnected()).toBe(1);
  });

  it("--help says how a peer is matched, and sends nothing", async () => {
    const f = fakeIo();
    await runRevokePeerWithIo(["--help"], f.io);
    expect(f.out()).toContain("case-sensitive");
    expect(f.out()).toContain("case-insensitive");
    expect(f.calls).toEqual([]);
    expect(f.exitCode()).toBe(0);
  });

  it("gateway down: prints how to start it and exits 1", async () => {
    const f = fakeIo({ running: false });
    await runRevokePeerWithIo(["laptop", "--yes"], f.io);
    expect(f.err()).toContain("nimbus start");
    expect(f.exitCode()).toBe(1);
    expect(f.calls).toEqual([]);
  });
});

describe("nimbus team revoke-peer: the paths around the call", () => {
  it("bad argv prints the usage, exits 2 and sends nothing", async () => {
    const f = fakeIo();
    await runRevokePeerWithIo(["a", "b"], f.io);
    expect(f.err()).toContain("Usage: nimbus team revoke-peer");
    expect(f.exitCode()).toBe(2);
    expect(f.calls).toEqual([]);
  });

  it("a malformed reply renders with empty names, zero counts and no pairing removed", async () => {
    const f = fakeIo({ reply: () => "not an object" });
    await runRevokePeerWithIo(["laptop", "--yes"], f.io);
    expect(f.out()).toBe(
      "Revoked  (): 0 namespace grants, 0 team-vault grants and 0 delegations revoked; no LAN pairing was left.\n",
    );
    expect(f.exitCode()).toBe(0);
  });

  it("wrong-typed reply fields fall back one by one; one of each is singular", async () => {
    const f = fakeIo({
      reply: () => ({
        peerId: 7,
        name: "laptop",
        grantsRevoked: 1,
        teamVaultGrantsRevoked: Number.POSITIVE_INFINITY,
        delegationsRevoked: 1,
        pairingRemoved: "yes",
        policyAnchorPinned: "yes",
      }),
    });
    await runRevokePeerWithIo(["laptop", "--yes"], f.io);
    expect(f.out()).toBe(
      "Revoked laptop (): 1 namespace grant, 0 team-vault grants and 1 delegation revoked; no LAN pairing was left.\n",
    );
  });

  it("a non-Error failure is stringified with the command prefix", async () => {
    const f = fakeIo({
      reply: () => {
        throw "peer table locked";
      },
    });
    await runRevokePeerWithIo(["laptop", "--yes"], f.io);
    expect(f.err()).toBe("nimbus team revoke-peer: peer table locked\n");
    expect(f.exitCode()).toBe(1);
    expect(f.disconnected()).toBe(1);
  });

  it('a TTY answer of "yes" (any case) confirms', async () => {
    const f = fakeIo({ tty: true, answers: ["YES"] });
    await runRevokePeerWithIo(["laptop"], f.io);
    expect(f.calls.map((c) => c.method)).toContain("team.revokePeer");
  });
});

describe("runTeamRevokePeer (the real io)", () => {
  const savedExitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = savedExitCode ?? 0;
  });

  function capture(stream: NodeJS.WriteStream) {
    const written: string[] = [];
    const spy = spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    return { text: () => written.join(""), restore: () => spy.mockRestore() };
  }

  it("--help prints to stdout and contacts nothing", async () => {
    const out = capture(process.stdout);
    try {
      await runTeamRevokePeer(["--help"]);
    } finally {
      out.restore();
    }
    expect(out.text()).toContain("Usage: nimbus team revoke-peer");
  });

  it("bad argv prints the usage to stderr with exit code 2", async () => {
    const err = capture(process.stderr);
    try {
      await runTeamRevokePeer([]);
    } finally {
      err.restore();
    }
    expect(err.text()).toContain("Usage: nimbus team revoke-peer");
    expect(process.exitCode).toBe(2);
  });
});
