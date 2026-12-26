import { describe, expect, test } from "bun:test";
import {
  RateLimitError,
  type SyncContext,
  SyncRequestFailedError,
  UnauthenticatedError,
} from "../sync/types.ts";
import { oauthAccessToken } from "./oauth-access-token.ts";

function ctx(stored: string | null, accessToken: () => Promise<string>): SyncContext {
  return { getSecret: async () => stored, accessToken } as unknown as SyncContext;
}

describe("the OAuth access token of a signed-in connector", () => {
  test("is the context's token when a sign-in is stored", async () => {
    expect(
      await oauthAccessToken(
        ctx("{}", async () => "tok"),
        "demo sign-in",
      ),
    ).toBe("tok");
  });

  test("without a stored sign-in no token is asked for", async () => {
    let asked = 0;
    const ask = async () => {
      asked += 1;
      return "tok";
    };
    expect(await oauthAccessToken(ctx(null, ask), "demo sign-in")).toBeNull();
    expect(await oauthAccessToken(ctx("", ask), "demo sign-in")).toBeNull();
    expect(asked).toBe(0);
  });

  test("a token that cannot be had, or is empty, fails the run without the provider's text", async () => {
    const failing = ctx("{}", async () => {
      throw new Error("refresh refused for owner@example.com");
    });
    await expect(oauthAccessToken(failing, "demo sign-in")).rejects.toThrow(
      new SyncRequestFailedError("demo sign-in: could not sign in"),
    );
    await expect(
      oauthAccessToken(
        ctx("{}", async () => ""),
        "demo sign-in",
      ),
    ).rejects.toThrow("demo sign-in: could not sign in");
  });

  test("a dead or rate-limited token keeps its own error", async () => {
    for (const err of [new UnauthenticatedError("gone"), new RateLimitError(new Date())]) {
      const failing = ctx("{}", async () => {
        throw err;
      });
      await expect(oauthAccessToken(failing, "demo sign-in")).rejects.toBe(err);
    }
  });
});
