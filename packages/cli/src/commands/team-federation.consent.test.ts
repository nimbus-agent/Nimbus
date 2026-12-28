import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import {
  type ConfirmPrompt,
  handleConsentNotification,
  registerConsentListener,
  runConsentListener,
  runTeamFederationRpc,
  type TeamRpcClient,
} from "./team.ts";
import {
  fakeClient,
  fakeTeamClient,
  throwingClient,
} from "./testing/team-federation.test-helpers.ts";

// respondToConsent (consent case) + the consent-error arm set process.exitCode; reset per the
// bun-test-exit-code-leak lesson (explicitly = 0, never restore undefined).
afterEach(() => {
  process.exitCode = 0;
});

describe("handleConsentNotification", () => {
  const approve: ConfirmPrompt = async () => true;
  const deny: ConfirmPrompt = async () => false;
  const notCancelled = (_v: unknown): boolean => false;
  // clack's real isCancel only matches its module-private CANCEL_SYMBOL (verified: it returns false
  // for Symbol.for/Symbol), so the cancel branch is reachable ONLY by injecting the predicate.
  const CANCEL = Symbol("test-cancel");
  const cancelPrompt: ConfirmPrompt = async () => CANCEL;
  const isCancelled = (v: unknown): boolean => v === CANCEL;

  it("approve → consentRespond(approved:true)", async () => {
    const { client, calls } = fakeClient();
    await handleConsentNotification(
      client,
      { requestId: "r1", peerId: "p", namespace: "ns", purpose: "why" },
      approve,
      notCancelled,
    );
    expect(calls[0]).toEqual({
      method: "federation.consentRespond",
      params: { requestId: "r1", approved: true },
    });
  });

  it("deny → consentRespond(approved:false)", async () => {
    const { client, calls } = fakeClient();
    await handleConsentNotification(client, { requestId: "r1" }, deny, notCancelled);
    expect(calls[0]).toEqual({
      method: "federation.consentRespond",
      params: { requestId: "r1", approved: false },
    });
  });

  it("cancel → no consentRespond call (left to time out)", async () => {
    const { client, calls } = fakeClient();
    await handleConsentNotification(client, { requestId: "r1" }, cancelPrompt, isCancelled);
    expect(calls).toHaveLength(0);
  });

  it("non-string requestId → no call", async () => {
    const { client, calls } = fakeClient();
    await handleConsentNotification(client, { requestId: 123 }, approve, notCancelled);
    expect(calls).toHaveLength(0);
  });

  it("null params → no call (does not throw on property access)", async () => {
    const { client, calls } = fakeClient();
    await expect(
      handleConsentNotification(client, null, approve, notCancelled),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("non-object params (a number) → no call", async () => {
    const { client, calls } = fakeClient();
    await expect(
      handleConsentNotification(client, 42, approve, notCancelled),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("swallows an rpc error and writes it to stderr (no throw)", async () => {
    const origWrite = process.stderr.write.bind(process.stderr);
    let captured = "";
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    try {
      await expect(
        handleConsentNotification(throwingClient(), { requestId: "r1" }, approve, notCancelled),
      ).resolves.toBeUndefined();
    } finally {
      process.stderr.write = origWrite;
    }
    expect(captured).toContain("Error sending consent decision");
  });
});

describe("registerConsentListener", () => {
  it("writes the banner and registers a consent-request handler", () => {
    const fake = fakeTeamClient();
    const origWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      registerConsentListener(fake.client);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(captured).toContain("Listening for federation consent requests");
    expect(fake.notifications[0]?.method).toBe("federation.consentRequest");
  });

  it("the registered handler dispatches to handleConsentNotification (no-op on a payload without requestId)", () => {
    const fake = fakeTeamClient();
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      registerConsentListener(fake.client);
    } finally {
      process.stdout.write = origWrite;
    }
    // Invoke with a payload lacking requestId so the real clack `confirm` is never reached.
    expect(() => fake.notifications[0]?.handler({})).not.toThrow();
  });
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

  it("the listener reports a non-Error rejection verbatim too, and never throws", async () => {
    const client: TeamRpcClient = {
      call: async () => {
        throw "socket hung up";
      },
    };
    await expect(
      handleConsentNotification(
        client,
        { requestId: "r9" },
        async () => true,
        () => false,
      ),
    ).resolves.toBeUndefined();
    expect(streams.stderrChunks.join("")).toBe("Error sending consent decision: socket hung up\n");
  });

  it("the listener's prompt names the peer, namespace and purpose, falling back to ? for each", async () => {
    const asked: string[] = [];
    const prompt: ConfirmPrompt = async ({ message }) => {
      asked.push(message);
      return false;
    };
    const { client } = fakeClient();
    await handleConsentNotification(
      client,
      { requestId: "r1", peerId: "peer:ada", namespace: "eng", purpose: "triage" },
      prompt,
      () => false,
    );
    await handleConsentNotification(client, { requestId: "r2", peerId: 7 }, prompt, () => false);
    expect(asked).toEqual([
      'Peer peer:ada requests namespace "eng" (purpose: triage). Approve?',
      'Peer ? requests namespace "?" (purpose: ?). Approve?',
    ]);
  });
});

describe("runConsentListener", () => {
  it("registers the listener then waits (never resolving)", async () => {
    const fake = fakeTeamClient();
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      // Fire-and-forget: the listener runs until interrupted, so we never await it.
      void runConsentListener(fake.client);
      // The synchronous registration prefix has run by the next microtask.
      await Promise.resolve();
    } finally {
      process.stdout.write = origWrite;
    }
    expect(fake.notifications[0]?.method).toBe("federation.consentRequest");
  });
});
