import { afterEach, describe, expect, test } from "bun:test";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
} from "../../../testing/bun-test-support.ts";
import { fetchProfile } from "./api.ts";

describe("fetchProfile records the owner's own address", () => {
  registerGlobalFetchRestore(afterEach);

  test("hands the profile address to the context, and a failure never fails the sync", async () => {
    const { ctx: base } = await createOAuthConnectorTestSetup("google", "gmail");
    const seen: string[][] = [];
    let fail = false;
    const ctx = {
      ...base,
      recordOwnAddress: (address: string, source: string) => {
        if (fail) throw new Error("db locked");
        seen.push([address, source]);
        return true;
      },
    };
    globalThis.fetch = (async (_input: string | URL | Request) =>
      new Response(JSON.stringify({ emailAddress: "me@example.com", historyId: "1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    await fetchProfile(ctx, "tok");
    expect(seen).toEqual([["me@example.com", "gmail"]]);
    fail = true;
    expect((await fetchProfile(ctx, "tok")).historyId).toBe("1");
  });
});
