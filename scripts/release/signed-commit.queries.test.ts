import { describe, expect, test } from "bun:test";
import { createGraphQLClient, type GraphQLResponse } from "./signed-commit/graphql-client.ts";
import { parseNameWithOwner, readBlobOids, readBranchHead } from "./signed-commit/repo-queries.ts";

function clientFor(res: Response): ReturnType<typeof createGraphQLClient> {
  const fetchFn = (async () => res) as unknown as typeof fetch;
  return createGraphQLClient({ token: "t", fetchFn });
}

const answering = (answer: GraphQLResponse) => ({ request: async () => answer });
const TARGET = { owner: "o", name: "r" };

describe("createGraphQLClient", () => {
  test("keeps data, and gives every error a message", async () => {
    const body = { data: 1, errors: [{ message: "m", type: "T" }, { code: 3 }, "boom"] };
    const res = await clientFor(Response.json(body)).request("q", {});
    expect(res).toEqual({
      data: 1,
      errors: [{ message: "m", type: "T" }, { message: '{"code":3}' }, { message: '"boom"' }],
    });
  });

  test("throws on an error status and on a body that is not an object", async () => {
    await expect(clientFor(new Response("no", { status: 401 })).request("q", {})).rejects.toThrow(
      "HTTP 401",
    );
    await expect(clientFor(Response.json([1])).request("q", {})).rejects.toThrow(
      "not a JSON object",
    );
  });
});

describe("the queries", () => {
  test("refuses a repo that is not owner/name", () => {
    for (const bad of ["o", "o/", "/r", "a/b/c"]) {
      expect(() => parseNameWithOwner(bad)).toThrow('"owner/name"');
    }
  });

  test("reports a branch that does not resolve", async () => {
    const empty = answering({ data: { repository: {} } });
    await expect(readBranchHead(empty, TARGET)).rejects.toThrow("no resolvable default branch");
    await expect(readBranchHead(empty, { ...TARGET, branch: "b" })).rejects.toThrow(
      'no branch "b"',
    );
    const half = answering({ data: { repository: { ref: { name: "b", target: null } } } });
    await expect(readBranchHead(half, { ...TARGET, branch: "b" })).rejects.toThrow('no branch "b"');
  });

  test("asks nothing for no paths, and answers null for a path that is not there", async () => {
    const failing = answering({ errors: [{ message: "x" }] });
    expect(await readBlobOids(failing, TARGET, "h", [])).toEqual(new Map());
    await expect(readBlobOids(failing, TARGET, "h", ["a"])).rejects.toThrow("in o/r: x");
    const none = answering({ data: null });
    expect(await readBlobOids(none, TARGET, "h", ["a"])).toEqual(new Map([["a", null]]));
  });
});
