import { afterEach, describe, expect, test } from "bun:test";
import {
  createOAuthConnectorTestSetup,
  registerGlobalFetchRestore,
} from "../testing/bun-test-support.ts";
import { fetchMicrosoftGraphJson } from "./microsoft-graph-sync-shared.ts";

registerGlobalFetchRestore(afterEach);

describe("the error of a Microsoft connector", () => {
  test.each([
    [
      '{"error":{"code":"ErrorInvalidUrlQuery","message":"m"}}',
      "X sync failed: 400 (ErrorInvalidUrlQuery)",
    ],
    ['{"error":{"code":"a code with spaces <b>"}}', "X sync failed: 400"],
    ['{"error":"text"}', "X sync failed: 400"],
    ["null", "X sync failed: 400"],
  ])("a non-OK response names Graph's error code when it is one: %s", async (body, message) => {
    const { ctx } = await createOAuthConnectorTestSetup("microsoft");
    globalThis.fetch = (async (_input: string | URL | Request) =>
      new Response(body, { status: 400 })) as typeof fetch;
    await expect(
      fetchMicrosoftGraphJson(ctx, "t", null, "https://graph.example/x", "X"),
    ).rejects.toThrow(new Error(message));
  });
});
