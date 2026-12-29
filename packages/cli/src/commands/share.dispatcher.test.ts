import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { captureOutput } from "../../test/helpers/cli-output.ts";
import { parseShareArgs, runShare, runShareCommand } from "./share.ts";
import { fakeClient } from "./testing/share.dispatcher.test-helpers.ts";

const out = captureOutput();

beforeEach(() => {
  out.reset();
  process.exitCode = 0;
});
afterEach(() => {
  // A leaked non-zero exitCode would fail the whole `bun test` run (see bun-test-exit-code-leak).
  process.exitCode = 0;
});
afterAll(() => {
  out.restore();
  process.exitCode = 0;
});

describe("parseShareArgs", () => {
  test("create requires a session id", () => {
    expect(() => parseShareArgs(["create"])).toThrow(
      "Usage: nimbus share create <session-id> [--out <file> | --http | --to-peer <id>]",
    );
  });

  test("create carries the parsed create args through", () => {
    const cmd = parseShareArgs(["create", "s-9", "--http", "--as-recipe"]);
    expect(cmd).toEqual({
      kind: "create",
      create: {
        sessionId: "s-9",
        sink: { type: "http" },
        expiresMs: null,
        redact: [],
        asRecipe: true,
      },
    });
  });

  test("create propagates a malformed-option error instead of crashing later", () => {
    expect(() => parseShareArgs(["create", "s-1", "--out"])).toThrow("--out requires a value");
  });

  test("create rejects a flag-shaped session id instead of dialing the gateway with it", () => {
    // The session id is positional: with the id omitted, `--out`/`--http`/`--to-peer` would each
    // be bound as the session id and pass a bare `length === 0` check, so `runShare` would open an
    // IPC connection and call share.create with a bogus session. Each must hit CREATE_USAGE.
    for (const argv of [
      ["create", "--out", "f.json"],
      ["create", "--http"],
      ["create", "--to-peer", "peer-1"],
      ["create", "--as-recipe"],
    ]) {
      expect(() => parseShareArgs(argv)).toThrow(
        "Usage: nimbus share create <session-id> [--out <file> | --http | --to-peer <id>]",
      );
    }
  });

  test("list / inbox pick up --all", () => {
    expect(parseShareArgs(["list"])).toEqual({ kind: "list", all: false });
    expect(parseShareArgs(["list", "--all"])).toEqual({ kind: "list", all: true });
    expect(parseShareArgs(["inbox"])).toEqual({ kind: "inbox", all: false });
    expect(parseShareArgs(["inbox", "--all"])).toEqual({ kind: "inbox", all: true });
  });

  test("prune and pubkey take no arguments", () => {
    expect(parseShareArgs(["prune"])).toEqual({ kind: "prune" });
    expect(parseShareArgs(["pubkey"])).toEqual({ kind: "pubkey" });
  });

  test("approve / reject map onto the approval command", () => {
    expect(parseShareArgs(["approve", "req-1"])).toEqual({
      kind: "approval",
      approve: true,
      requestId: "req-1",
    });
    expect(parseShareArgs(["reject", "req-2"])).toEqual({
      kind: "approval",
      approve: false,
      requestId: "req-2",
    });
  });

  test("approve / reject reject a missing or flag-shaped request id", () => {
    expect(() => parseShareArgs(["approve"])).toThrow("Usage: nimbus share approve <request-id>");
    expect(() => parseShareArgs(["reject", "--all"])).toThrow(
      "Usage: nimbus share reject <request-id>",
    );
  });

  test("forward needs a content hash and a --to-peer value", () => {
    expect(parseShareArgs(["forward", "abc", "--to-peer", "peer-1"])).toEqual({
      kind: "forward",
      contentHash: "abc",
      peerId: "peer-1",
    });
    expect(() => parseShareArgs(["forward"])).toThrow(
      "Usage: nimbus share forward <contentHash> --to-peer <peerId>",
    );
    expect(() => parseShareArgs(["forward", "--to-peer", "p"])).toThrow(
      "Usage: nimbus share forward <contentHash> --to-peer <peerId>",
    );
    expect(() => parseShareArgs(["forward", "abc"])).toThrow(
      "Usage: nimbus share forward <contentHash> --to-peer <peerId>",
    );
    expect(() => parseShareArgs(["forward", "abc", "--to-peer", "--http"])).toThrow(
      "Usage: nimbus share forward <contentHash> --to-peer <peerId>",
    );
  });

  test("an unknown or absent subcommand throws the top-level usage", () => {
    expect(() => parseShareArgs(["bogus"])).toThrow(
      "Usage: nimbus share <create|list|prune|pubkey|approve|reject|forward|inbox> ...",
    );
    expect(() => parseShareArgs([])).toThrow(
      "Usage: nimbus share <create|list|prune|pubkey|approve|reject|forward|inbox> ...",
    );
  });
});

describe("runShareCommand — list / prune / pubkey", () => {
  test("list forwards --all as includeExpired and prints one row per share", async () => {
    const { client, calls } = fakeClient({
      shares: [
        { contentHash: "h1", kind: "transcript", createdAt: 0 },
        { contentHash: "h2", kind: "recipe", createdAt: 86_400_000 },
      ],
    });
    await runShareCommand(client, { kind: "list", all: true });
    expect(calls[0]).toEqual({ method: "share.list", params: { includeExpired: true } });
    expect(out.stdout).toContain("h1  transcript  1970-01-01T00:00:00.000Z");
    expect(out.stdout).toContain("h2  recipe  1970-01-02T00:00:00.000Z");
  });

  test("list without --all asks for the unexpired set only", async () => {
    const { client, calls } = fakeClient({ shares: [] });
    await runShareCommand(client, { kind: "list", all: false });
    expect(calls[0]).toEqual({ method: "share.list", params: { includeExpired: false } });
    expect(out.stdout).toBe("No shares.\n");
  });

  test("prune reports the removed count", async () => {
    const { client, calls } = fakeClient({ removed: 4 });
    await runShareCommand(client, { kind: "prune" });
    expect(calls[0]).toEqual({ method: "share.prune", params: {} });
    expect(out.stdout).toContain("Pruned 4");
  });

  test("pubkey prints the raw key", async () => {
    const { client, calls } = fakeClient({ pubkey: "BASE64PUB" });
    await runShareCommand(client, { kind: "pubkey" });
    expect(calls[0]).toEqual({ method: "share.pubkey", params: {} });
    expect(out.stdout).toContain("BASE64PUB");
  });
});

describe("runShareCommand — approve / reject", () => {
  test("approve sends approved=true and confirms", async () => {
    const { client, calls } = fakeClient({ matched: true });
    await runShareCommand(client, { kind: "approval", approve: true, requestId: "req-1" });
    expect(calls[0]).toEqual({
      method: "share.approvalRespond",
      params: { requestId: "req-1", approved: true },
    });
    expect(out.stdout).toContain("approved req-1");
  });

  test("reject sends approved=false and confirms", async () => {
    const { client, calls } = fakeClient({ matched: true });
    await runShareCommand(client, { kind: "approval", approve: false, requestId: "req-2" });
    expect(calls[0]?.params).toEqual({ requestId: "req-2", approved: false });
    expect(out.stdout).toContain("rejected req-2");
  });

  test("an unmatched request id says so instead of claiming success", async () => {
    const { client } = fakeClient({ matched: false });
    await runShareCommand(client, { kind: "approval", approve: true, requestId: "gone" });
    expect(out.stdout).toContain("no pending share request with that id");
    expect(out.stdout).not.toContain("approved gone");
  });
});

describe("runShareCommand — inbox attribution chip", () => {
  /** `share.inbox` sends the whole share; its kind stands in the body and nowhere else. */
  const shareOf = (kind: string): { body: { kind: string } } => ({ body: { kind } });

  test("renders direct / one-hop / multi-hop provenance", async () => {
    const { client, calls } = fakeClient({
      inbox: [
        { contentHash: "h0", share: shareOf("transcript"), originLabel: "alice", hops: 0 },
        { contentHash: "h1", share: shareOf("recipe"), originLabel: "bob", hops: 1 },
        { contentHash: "h2", share: shareOf("transcript"), originLabel: "carol", hops: 3 },
      ],
    });
    await runShareCommand(client, { kind: "inbox", all: true });
    expect(calls[0]).toEqual({ method: "share.inbox", params: { all: true } });
    expect(out.stdout).toContain("from alice (direct)  h0  transcript");
    expect(out.stdout).toContain("forwarded from bob, 1 hop away  h1  recipe");
    expect(out.stdout).toContain("forwarded from carol, 3 hops away  h2  transcript");
  });

  test("an empty inbox says so instead of printing nothing", async () => {
    const { client } = fakeClient({ inbox: [] });
    await runShareCommand(client, { kind: "inbox", all: false });
    expect(out.stdout.trim()).toBe("No received shares.");
  });
});

describe("runShare argument-error path", () => {
  test("a usage error prints to stderr and sets exit code 1 without contacting the gateway", async () => {
    await runShare(["bogus"]);
    expect(out.stderr).toContain(
      "Usage: nimbus share <create|list|prune|pubkey|approve|reject|forward|inbox> ...",
    );
    expect(process.exitCode).toBe(1);
  });

  test("a malformed create option is reported, not thrown as an unhandled rejection", async () => {
    await runShare(["create", "s-1", "--redact"]);
    expect(out.stderr).toContain("--redact requires a value");
    expect(process.exitCode).toBe(1);
  });

  test("an omitted session id is caught in parse, so withIpc is never entered", async () => {
    // Regression guard: `--out` used to bind as the session id, so this argv sailed past the
    // `length === 0` check and reached withIpc() — which either dials a live gateway with a bogus
    // session or rejects with "Gateway is not running" OUTSIDE the parse try/catch. Either way the
    // usage text below never appears. The whole point is that the failure stops before any IPC.
    await runShare(["create", "--out", "f.json"]);
    expect(out.stderr).toContain(
      "Usage: nimbus share create <session-id> [--out <file> | --http | --to-peer <id>]",
    );
    expect(out.stderr).not.toContain("Gateway is not running");
    expect(process.exitCode).toBe(1);
  });
});
