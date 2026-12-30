import { afterEach, describe, expect, it } from "bun:test";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import {
  dispatchTeamCommand,
  renderAuditTable,
  runTeamFederationRpc,
  runTeamWithIo,
  type TeamClient,
  teamNotEnabledLine,
} from "./team.ts";
import {
  fakeClient,
  fakeTeamClient,
  throwingClient,
} from "./testing/team-federation.test-helpers.ts";

/** Sentinel thrown by the injected `exit` seam so a test can assert the exit code without killing
 *  the runner. */
class TestExit extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
  }
}

function fakeExit(code: number): never {
  throw new TestExit(code);
}

// respondToConsent (consent case) + the consent-error arm set process.exitCode; reset per the
// bun-test-exit-code-leak lesson (explicitly = 0, never restore undefined).
afterEach(() => {
  process.exitCode = 0;
});

describe("runTeamFederationRpc", () => {
  it("discover calls federation.discover", async () => {
    const { client, calls } = fakeClient({ peers: [] });
    await runTeamFederationRpc(client, { kind: "discover" });
    expect(calls[0]).toEqual({ method: "federation.discover", params: {} });
  });

  it("namespacePublish calls federation.namespace.publish with name+filters", async () => {
    const { client, calls } = fakeClient();
    await runTeamFederationRpc(client, {
      kind: "namespacePublish",
      name: "project:zurich",
      filters: [{ kind: "type", value: "issue" }],
    });
    expect(calls[0]).toEqual({
      method: "federation.namespace.publish",
      params: { name: "project:zurich", filters: [{ kind: "type", value: "issue" }] },
    });
  });

  it("namespaceGrant maps standing → standingConsent", async () => {
    const { client, calls } = fakeClient();
    await runTeamFederationRpc(client, {
      kind: "namespaceGrant",
      namespace: "ns",
      peerId: "peer:abc",
      role: "viewer",
      standing: true,
    });
    expect(calls[0]).toEqual({
      method: "federation.namespace.grant",
      params: { namespace: "ns", peerId: "peer:abc", role: "viewer", standingConsent: true },
    });
  });

  it("namespaceRevoke calls federation.namespace.revoke", async () => {
    const { client, calls } = fakeClient();
    await runTeamFederationRpc(client, {
      kind: "namespaceRevoke",
      namespace: "ns",
      peerId: "peer:abc",
    });
    expect(calls[0]).toEqual({
      method: "federation.namespace.revoke",
      params: { namespace: "ns", peerId: "peer:abc" },
    });
  });

  it("query calls federation.ask", async () => {
    const { client, calls } = fakeClient();
    await runTeamFederationRpc(client, {
      kind: "query",
      namespace: "ns",
      peerId: "peer:abc",
      purpose: "find auth bugs",
    });
    expect(calls[0]).toEqual({
      method: "federation.ask",
      params: { peerId: "peer:abc", namespace: "ns", purpose: "find auth bugs" },
    });
  });

  it("whoKnows calls federation.askExpertise with who-knows purpose", async () => {
    const { client, calls } = fakeClient();
    await runTeamFederationRpc(client, {
      kind: "whoKnows",
      peerId: "peer:abc",
      query: "kafka tuning",
    });
    expect(calls[0]).toEqual({
      method: "federation.askExpertise",
      params: { peerId: "peer:abc", query: "kafka tuning", purpose: "who-knows" },
    });
  });

  it("pair calls federation.pair", async () => {
    const { client, calls } = fakeClient();
    await runTeamFederationRpc(client, { kind: "pair", host: "h.test", code: "CODE" });
    expect(calls[0]).toEqual({
      method: "federation.pair",
      params: { host: "h.test", code: "CODE" },
    });
  });

  it("pair sends the port when the address has one", async () => {
    const { client, calls } = fakeClient();
    await runTeamFederationRpc(client, { kind: "pair", host: "h.test", port: 7700, code: "CODE" });
    expect(calls[0]).toEqual({
      method: "federation.pair",
      params: { host: "h.test", port: 7700, code: "CODE" },
    });
  });

  it("consent (matched) submits federation.consentRespond and leaves exitCode 0", async () => {
    const { client, calls } = fakeClient({ matched: true });
    await runTeamFederationRpc(client, { kind: "consent", requestId: "r1", approved: true });
    expect(calls[0]).toEqual({
      method: "federation.consentRespond",
      params: { requestId: "r1", approved: true },
    });
    expect(process.exitCode).not.toBe(1);
  });

  it("consent (unmatched) sets exitCode 1", async () => {
    const { client } = fakeClient({ matched: false });
    await runTeamFederationRpc(client, { kind: "consent", requestId: "r1", approved: false });
    expect(process.exitCode).toBe(1);
  });

  it("consent (rpc error) sets exitCode 1", async () => {
    await runTeamFederationRpc(throwingClient(), {
      kind: "consent",
      requestId: "r1",
      approved: true,
    });
    expect(process.exitCode).toBe(1);
  });

  it("audit (rows) calls team.auditMerged", async () => {
    const { client, calls } = fakeClient({ entries: [{ peerId: "p", timestamp: 1735790645000 }] });
    await runTeamFederationRpc(client, {
      kind: "audit",
      namespace: "ns",
      purpose: "why",
      sinceMs: 0,
    });
    expect(calls[0]).toEqual({
      method: "team.auditMerged",
      params: { namespace: "ns", purpose: "why", sinceMs: 0 },
    });
  });

  it("audit (no entries array) takes the empty branch without throwing", async () => {
    const { client } = fakeClient({}); // r.entries undefined → Array.isArray false → []
    await expect(
      runTeamFederationRpc(client, {
        kind: "audit",
        namespace: "ns",
        purpose: "why",
        sinceMs: 5,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("renderAuditTable / cellText", () => {
  it("renders only a header for an empty timeline", () => {
    const out = renderAuditTable([]);
    expect(out).toContain("TIMESTAMP");
    expect(out).toContain("HASH");
    expect(out.split("\n")).toHaveLength(1);
  });

  it("formats numeric timestamps as ISO, coerces primitives, blanks objects, truncates hash", () => {
    const out = renderAuditTable([
      {
        timestamp: 1735790645000,
        peerId: "peer:abc",
        actionType: "github.issue.create",
        hitlStatus: "approved",
        hash: "abcdef1234567890",
      },
      // Untyped JSON: exercise cellText's number/boolean arms and the object→"" else-arm.
      { timestamp: "n/a", peerId: 7, actionType: true, hitlStatus: { x: 1 }, hash: undefined },
    ]);
    expect(out).toContain(new Date(1735790645000).toISOString());
    expect(out).toContain("peer:abc");
    expect(out).toContain("github.issue.create");
    expect(out).toContain("abcdef123456"); // 12-char hash slice
    expect(out).toContain("n/a");
    expect(out).toContain("true"); // boolean coerced
  });
});

describe("runTeamWithIo", () => {
  it("prints the parse error and exits 1 on an invalid subcommand", async () => {
    const { client } = fakeTeamClient();
    let readGatewayStateCalls = 0;
    const origWrite = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    try {
      await expect(
        runTeamWithIo(["not-a-subcommand"], {
          readGatewayState: async () => {
            readGatewayStateCalls += 1;
            return { pid: 1, socketPath: "/sock" };
          },
          makeClient: () => client,
          exit: fakeExit,
        }),
      ).rejects.toBeInstanceOf(TestExit);
    } finally {
      process.stderr.write = origWrite;
    }
    expect(captured.length).toBeGreaterThan(0);
    // Parse failed before any gateway state was read.
    expect(readGatewayStateCalls).toBe(0);
  });

  it("exits 1 when the gateway is not running", async () => {
    const origWrite = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    try {
      await expect(
        runTeamWithIo(["discover"], {
          readGatewayState: async () => undefined,
          makeClient: () => {
            throw new Error("makeClient should not run when gateway is down");
          },
          exit: fakeExit,
        }),
      ).rejects.toBeInstanceOf(TestExit);
    } finally {
      process.stderr.write = origWrite;
    }
    expect(captured).toContain("Gateway is not running");
  });

  it("connects, dispatches a federation subcommand, and disconnects", async () => {
    const fake = fakeTeamClient({ peers: [] });
    await runTeamWithIo(["discover"], {
      readGatewayState: async () => ({ pid: 1, socketPath: "/sock" }),
      makeClient: (socketPath) => {
        expect(socketPath).toBe("/sock");
        return fake.client;
      },
      exit: fakeExit,
    });
    expect(fake.connects).toBe(1);
    expect(fake.calls[0]).toEqual({ method: "federation.discover", params: {} });
    expect(fake.disconnects).toBe(1);
  });

  it("listen asks on that connection until the gateway is gone, then disconnects", async () => {
    const fake = fakeTeamClient({ requests: [] });
    const streams = createStreamCapture();
    streams.install();
    try {
      const listening = runTeamWithIo(["listen"], {
        readGatewayState: async () => ({ pid: 1, socketPath: "/sock" }),
        makeClient: () => fake.client,
        exit: fakeExit,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(fake.disconnects).toBe(0);
      fake.state.lose();
      await listening;
    } finally {
      streams.restore();
    }
    expect(fake.notifications.map((n) => n.method).sort()).toEqual([
      "federation.approvalRequest",
      "federation.consentRequest",
      "federation.preflightRequest",
      "federation.quorumRequest",
      "federation.scheduleRequest",
    ]);
    expect(streams.stdoutChunks.join("")).toContain("Listening for requests from your colleagues");
    expect(streams.stderrChunks.join("")).toContain("The connection to the gateway is lost");
    expect(process.exitCode).toBe(1);
    expect(fake.disconnects).toBe(1);
  });

  /** Runs `argv` against a gateway whose every call fails with `error`. */
  async function whenCallFails(
    argv: string[],
    error: Error,
  ): Promise<{ stderr: string; exitCode: number | undefined; thrown: unknown }> {
    const fake = fakeTeamClient();
    fake.client.call = (async () => {
      throw error;
    }) as typeof fake.client.call;
    const origWrite = process.stderr.write.bind(process.stderr);
    let stderr = "";
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    let thrown: unknown;
    try {
      await runTeamWithIo(argv, {
        readGatewayState: async () => ({ pid: 1, socketPath: "/sock" }),
        makeClient: () => fake.client,
        exit: fakeExit,
      });
    } catch (e) {
      thrown = e;
    } finally {
      process.stderr.write = origWrite;
    }
    expect(fake.disconnects).toBe(1);
    return { stderr, exitCode: thrown instanceof TestExit ? thrown.code : undefined, thrown };
  }

  it("says federation is not enabled when the gateway does not know the method", async () => {
    // `nimbus team` on a fresh install printed the raw "Method not found: federation.discover".
    const notFound = Object.assign(new Error("Method not found: federation.discover"), {
      code: -32601,
    });
    for (const argv of [[], ["discover"]]) {
      const r = await whenCallFails(argv, notFound);
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toBe(`${teamNotEnabledLine(notFound) ?? ""}\n`);
      expect(r.stderr).not.toStartWith("Method not found");
    }
  });

  it("names the method, the setting and the restart", async () => {
    const lines: string[] = [];
    for (const method of [
      "federation.discover",
      "teamvault.list",
      "scheduling.ask",
      "team.auditMerged",
    ]) {
      const e = Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
      const line = teamNotEnabledLine(e);
      expect(line).toContain(method);
      expect(line).toContain("[federation]");
      expect(line).toContain("enabled = true");
      expect(line).toContain("restart");
      lines.push(line ?? "");
    }
    expect(new Set(lines).size).toBe(4);
  });

  it("covers `nimbus team audit`, whose method is outside the three namespaces", async () => {
    // The gateway serves `team.auditMerged` from the federation handlers, so it is absent with
    // federation off, and `nimbus team audit` printed the raw "Method not found: team.auditMerged".
    const notFound = Object.assign(new Error("Method not found: team.auditMerged"), {
      code: -32601,
    });
    const r = await whenCallFails(["audit", "eng"], notFound);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toBe(`${teamNotEnabledLine(notFound) ?? ""}\n`);
    expect(r.stderr).toContain("team.auditMerged");
    expect(r.stderr).toContain("[federation]");
  });

  it("does not blame federation for a `team.*` method the gateway serves without it", async () => {
    // `team.purge` and `team.revokePeer` are not federation handlers: a gateway that lacks one
    // is missing something else, and "enable federation" would send the person the wrong way.
    for (const method of ["team.purge", "team.revokePeer", "team.somethingNew"]) {
      const e = Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
      expect(teamNotEnabledLine(e)).toBeUndefined();
    }
  });

  it("leaves every other error alone", async () => {
    expect(teamNotEnabledLine(new Error("Method not found: index.search"))).toBeUndefined();
    expect(teamNotEnabledLine(new Error("ERR_FEDERATION_NO_PEER: nobody"))).toBeUndefined();
    expect(
      teamNotEnabledLine(
        Object.assign(new Error("Method not found: federation.discover"), { code: -32000 }),
      ),
    ).toBeUndefined();
    expect(teamNotEnabledLine("Method not found: federation.discover")).toBeUndefined();
    const other = await whenCallFails(["discover"], new Error("ERR_FEDERATION_NO_PEER: nobody"));
    expect(other.exitCode).toBeUndefined();
    expect(String(other.thrown)).toContain("ERR_FEDERATION_NO_PEER");
    expect(other.stderr).toBe("");
  });
});

describe("dispatchTeamCommand", () => {
  const neverListen = async (): Promise<void> => {
    throw new Error("listen should not be invoked for this command");
  };

  it("returns after a team-vault subcommand handles it (no federation fall-through)", async () => {
    const fake = fakeTeamClient();
    await dispatchTeamCommand(fake.client, { kind: "vaultList" }, neverListen);
    expect(fake.calls[0]?.method).toBe("teamvault.list");
    expect(fake.disconnects).toBe(1);
  });

  it("invokes the injected listen seam for the listen subcommand", async () => {
    const fake = fakeTeamClient();
    let listened: TeamClient | undefined;
    await dispatchTeamCommand(fake.client, { kind: "listen" }, async (c) => {
      listened = c;
    });
    expect(listened).toBe(fake.client);
    expect(fake.disconnects).toBe(1);
  });

  it("falls through to the federation dispatch, then disconnects", async () => {
    const fake = fakeTeamClient({ peers: [] });
    await dispatchTeamCommand(fake.client, { kind: "discover" }, neverListen);
    expect(fake.calls[0]?.method).toBe("federation.discover");
    expect(fake.disconnects).toBe(1);
  });

  it("disconnects even when the dispatch throws", async () => {
    const fake = fakeTeamClient();
    fake.client.call = async () => {
      throw new Error("rpc down");
    };
    await expect(
      dispatchTeamCommand(fake.client, { kind: "discover" }, neverListen),
    ).rejects.toThrow("rpc down");
    expect(fake.disconnects).toBe(1);
  });
});
