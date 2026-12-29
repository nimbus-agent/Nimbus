import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { runTeamFederationRpc, type TeamRpcClient } from "./team.ts";
import { fakeClient } from "./testing/team-federation.test-helpers.ts";

// respondToConsent (consent case) + the consent-error arm set process.exitCode; reset per the
// bun-test-exit-code-leak lesson (explicitly = 0, never restore undefined).
afterEach(() => {
  process.exitCode = 0;
});

describe("consent replies -- what the operator is told", () => {
  const streams = createStreamCapture();
  beforeEach(() => {
    streams.stdoutChunks.length = 0;
    streams.stderrChunks.length = 0;
    streams.install();
  });
  afterEach(() => {
    streams.restore();
  });

  it("a matched DENIAL says denied, not approved, and leaves the exit code clean", async () => {
    const { client } = fakeClient({ matched: true });
    await runTeamFederationRpc(client, { kind: "consent", requestId: "r9", approved: false });
    expect(streams.stdoutChunks.join("")).toBe("consent denied for r9\n");
    expect(streams.stderrChunks).toEqual([]);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("an id nobody waits for says so, and exits 1", async () => {
    const { client } = fakeClient({ matched: false });
    await runTeamFederationRpc(client, { kind: "consent", requestId: "r9", approved: true });
    expect(streams.stdoutChunks).toEqual([]);
    expect(streams.stderrChunks.join("")).toBe(
      "No request r9 is waiting (already answered, timed out, or whoever asked is gone).\n",
    );
    expect(process.exitCode).toBe(1);
  });

  it("a non-Error rejection from the transport is still reported verbatim, and exits 1", async () => {
    const client: TeamRpcClient = {
      call: async () => {
        throw "socket hung up";
      },
    };
    await runTeamFederationRpc(client, { kind: "consent", requestId: "r9", approved: true });
    expect(streams.stderrChunks.join("")).toBe(
      "Error responding to consent request: socket hung up\n",
    );
    expect(process.exitCode).toBe(1);
  });
});
