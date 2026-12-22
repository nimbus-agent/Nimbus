import { describe, expect, test } from "bun:test";
import type { SyncContext } from "../sync/types.ts";
import { oauthAccessToken } from "./oauth-access-token.ts";

function ctx(stored: string | null, accessToken: () => Promise<string>): SyncContext {
  return { getSecret: async () => stored, accessToken } as unknown as SyncContext;
}

describe("the OAuth access token of a signed-in connector", () => {
  test("is the context's token when a sign-in is stored", async () => {
    expect(await oauthAccessToken(ctx("{}", async () => "tok"))).toBe("tok");
  });

  test("without a stored sign-in no token is asked for", async () => {
    let asked = 0;
    const ask = async () => {
      asked += 1;
      return "tok";
    };
    expect(await oauthAccessToken(ctx(null, ask))).toBeNull();
    expect(await oauthAccessToken(ctx("", ask))).toBeNull();
    expect(asked).toBe(0);
  });

  test("a token that cannot be had, or is empty, is no token", async () => {
    const failing = ctx("{}", async () => {
      throw new Error("refresh refused");
    });
    expect(await oauthAccessToken(failing)).toBeNull();
    expect(await oauthAccessToken(ctx("{}", async () => ""))).toBeNull();
  });
});
