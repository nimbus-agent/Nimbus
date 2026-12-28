import { describe, expect, test } from "bun:test";
import { bytes, OID_HELLO_NL, signedCommitResponse } from "./signed-commit.test-helpers.ts";
import {
  createGraphQLClient,
  type DesiredFile,
  type GraphQLClient,
  type GraphQLResponse,
  publishSignedCommit,
} from "./signed-commit.ts";

// ---------------------------------------------------------------------------
// Orchestration: read → plan → mutate, with the stale-head retry.
// ---------------------------------------------------------------------------

interface Call {
  readonly query: string;
  readonly variables: Record<string, unknown>;
}

/** A scripted GraphQL client: head reads answer from `heads`, mutations from `mutationResults`. */
function scriptedClient(opts: {
  heads: readonly string[];
  blobOids: readonly (string | null)[];
  mutationResults: readonly GraphQLResponse[];
  calls: Call[];
}): GraphQLClient {
  let headIdx = 0;
  let blobIdx = 0;
  let mutIdx = 0;
  return {
    request(query, variables) {
      opts.calls.push({ query, variables });
      if (query.includes("createCommitOnBranch")) {
        const res = opts.mutationResults[mutIdx++];
        if (res === undefined) throw new Error("test: unexpected extra mutation");
        return Promise.resolve(res);
      }
      if (query.includes("object(expression")) {
        const oid = opts.blobOids[blobIdx++] ?? null;
        return Promise.resolve({ data: { repository: { b0: oid === null ? null : { oid } } } });
      }
      const head = opts.heads[headIdx++];
      if (head === undefined) throw new Error("test: unexpected extra head read");
      return Promise.resolve({
        data: { repository: { defaultBranchRef: { name: "main", target: { oid: head } } } },
      });
    },
  };
}

describe("publishSignedCommit", () => {
  const file: DesiredFile = { path: "Formula/nimbus.rb", contents: bytes("hello\n") };

  test("commits with the head oid it just read as expectedHeadOid", async () => {
    const calls: Call[] = [];
    const client = scriptedClient({
      heads: ["head1"],
      blobOids: [null],
      mutationResults: [signedCommitResponse("new1")],
      calls,
    });
    const result = await publishSignedCommit({
      client,
      repo: "nimbus-agent/homebrew-tap",
      message: { headline: "nimbus 1.5.0" },
      files: [file],
      log: () => {},
    });
    expect(result).toMatchObject({ status: "committed", oid: "new1", attempts: 1 });
    const mutation = calls.find((c) => c.query.includes("createCommitOnBranch"));
    const input = mutation?.variables["input"] as { expectedHeadOid: string; branch: unknown };
    expect(input.expectedHeadOid).toBe("head1");
    expect(input.branch).toEqual({
      repositoryNameWithOwner: "nimbus-agent/homebrew-tap",
      branchName: "main",
    });
  });

  test("skips the mutation entirely when the branch already has the content", async () => {
    const calls: Call[] = [];
    const client = scriptedClient({
      heads: ["head1"],
      blobOids: [OID_HELLO_NL],
      mutationResults: [],
      calls,
    });
    const result = await publishSignedCommit({
      client,
      repo: "nimbus-agent/homebrew-tap",
      message: { headline: "nimbus 1.5.0" },
      files: [file],
      log: () => {},
    });
    expect(result).toEqual({ status: "unchanged", attempts: 1 });
    expect(calls.some((c) => c.query.includes("createCommitOnBranch"))).toBe(false);
  });

  test("re-reads the head and retries when the mutation reports a stale head", async () => {
    const calls: Call[] = [];
    const client = scriptedClient({
      heads: ["head1", "head2"],
      blobOids: [null, null],
      mutationResults: [
        { errors: [{ message: 'Expected branch to point to "head1" but it did not.' }] },
        signedCommitResponse("new2"),
      ],
      calls,
    });
    const result = await publishSignedCommit({
      client,
      repo: "nimbus-agent/homebrew-tap",
      message: { headline: "nimbus 1.5.0" },
      files: [file],
      log: () => {},
    });
    expect(result).toMatchObject({ status: "committed", oid: "new2", attempts: 2 });
    const oids = calls
      .filter((c) => c.query.includes("createCommitOnBranch"))
      .map((c) => (c.variables["input"] as { expectedHeadOid: string }).expectedHeadOid);
    // The retry must use the RE-READ head, never the stale one, and never force.
    expect(oids).toEqual(["head1", "head2"]);
  });

  test("collapses to unchanged if the racing writer already wrote our exact content", async () => {
    const calls: Call[] = [];
    const client = scriptedClient({
      heads: ["head1", "head2"],
      blobOids: [null, OID_HELLO_NL],
      mutationResults: [{ errors: [{ message: "x", type: "STALE_DATA" }] }],
      calls,
    });
    const result = await publishSignedCommit({
      client,
      repo: "nimbus-agent/homebrew-tap",
      message: { headline: "nimbus 1.5.0" },
      files: [file],
      log: () => {},
    });
    expect(result).toEqual({ status: "unchanged", attempts: 2 });
  });

  test("gives up after maxAttempts instead of forcing", async () => {
    const stale: GraphQLResponse = { errors: [{ message: "x", type: "STALE_DATA" }] };
    const client = scriptedClient({
      heads: ["h1", "h2"],
      blobOids: [null, null],
      mutationResults: [stale, stale],
      calls: [],
    });
    await expect(
      publishSignedCommit({
        client,
        repo: "nimbus-agent/homebrew-tap",
        message: { headline: "m" },
        files: [file],
        maxAttempts: 2,
        log: () => {},
      }),
    ).rejects.toThrow(/kept moving after 2 attempts/);
  });

  test("fails loudly on a non-stale error rather than retrying", async () => {
    const client = scriptedClient({
      heads: ["h1"],
      blobOids: [null],
      mutationResults: [{ errors: [{ message: "Resource not accessible by integration" }] }],
      calls: [],
    });
    await expect(
      publishSignedCommit({
        client,
        repo: "nimbus-agent/homebrew-tap",
        message: { headline: "m" },
        files: [file],
        log: () => {},
      }),
    ).rejects.toThrow(/Resource not accessible by integration/);
  });

  test("aborts the publish when the created commit came back UNSIGNED", async () => {
    const logged: string[] = [];
    const client = scriptedClient({
      heads: ["head1"],
      blobOids: [null],
      mutationResults: [
        { data: { createCommitOnBranch: { commit: { oid: "unsigned1", signature: null } } } },
      ],
      calls: [],
    });
    await expect(
      publishSignedCommit({
        client,
        repo: "nimbus-agent/homebrew-tap",
        message: { headline: "nimbus 1.5.0" },
        files: [file],
        log: (line) => logged.push(line),
      }),
    ).rejects.toThrow(/NOT GitHub-verified/);
    // It must not have claimed success on the way out.
    expect(logged.join("\n")).not.toContain("VERIFIED");
  });

  test("aborts when the mutation response omits the signature field entirely", async () => {
    const client = scriptedClient({
      heads: ["head1"],
      blobOids: [null],
      mutationResults: [{ data: { createCommitOnBranch: { commit: { oid: "nosig" } } } }],
      calls: [],
    });
    await expect(
      publishSignedCommit({
        client,
        repo: "nimbus-agent/scoop-bucket",
        message: { headline: "m" },
        files: [file],
        log: () => {},
      }),
    ).rejects.toThrow(/NOT GitHub-verified/);
  });

  test("refuses an oversized payload before it reaches the API", async () => {
    const client = scriptedClient({
      heads: ["h1"],
      blobOids: [null],
      mutationResults: [],
      calls: [],
    });
    await expect(
      publishSignedCommit({
        client,
        repo: "nimbus-agent/linux-repo",
        message: { headline: "m" },
        files: [{ path: "yum/nimbus.rpm", contents: new Uint8Array(4096) }],
        maxPayloadBytes: 512,
        log: () => {},
      }),
    ).rejects.toThrow(/MiB ceiling/);
  });
});

describe("createGraphQLClient", () => {
  test("POSTs the query + variables with bearer auth and the api-version header", async () => {
    let captured: { url: string | undefined; init: RequestInit | undefined } = {
      url: undefined,
      init: undefined,
    };
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init };
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createGraphQLClient({ token: "t0", fetchFn });
    const res = await client.request("query{x}", { a: 1 });
    expect(captured.url).toBe("https://api.github.com/graphql");
    expect(captured.init?.method).toBe("POST");
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer t0");
    expect(headers["x-github-api-version"]).toBe("2022-11-28");
    expect(JSON.parse(String(captured.init?.body))).toEqual({
      query: "query{x}",
      variables: { a: 1 },
    });
    expect(res.data).toEqual({ ok: true });
  });

  test("throws on a non-200 transport failure", async () => {
    const fetchFn = (async () =>
      new Response("bad credentials", { status: 401 })) as unknown as typeof fetch;
    const client = createGraphQLClient({ token: "t", fetchFn });
    await expect(client.request("query{x}", {})).rejects.toThrow(/HTTP 401/);
  });

  test("normalizes GraphQL errors into {message,type}", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ errors: [{ message: "nope", type: "STALE_DATA" }] }), {
        status: 200,
      })) as unknown as typeof fetch;
    const client = createGraphQLClient({ token: "t", fetchFn });
    const res = await client.request("mutation{x}", {});
    expect(res.errors).toEqual([{ message: "nope", type: "STALE_DATA" }]);
  });
});
