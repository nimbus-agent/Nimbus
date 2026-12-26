import { describe, expect, test } from "bun:test";
import {
  awsCliFailed,
  azFailed,
  failWhenEveryPartFailed,
  gcloudFailed,
  httpFailed,
  mailFailed,
  notJson,
  redirectRefused,
  requestFailed,
  requireAccessToken,
  requireSignIn,
  signInFailed,
  startFailed,
  unexpectedAnswer,
  unreachable,
  unreadableAnswer,
} from "./request-failed.ts";
import { RateLimitError, SyncRequestFailedError, UnauthenticatedError } from "./types.ts";

describe("the messages of a failed request", () => {
  test.each([
    [httpFailed("x list", 503), "x list: HTTP 503"],
    [httpFailed("x list", 401), "x list: HTTP 401, sign in again"],
    [notJson("x list"), "x list: the answer was not JSON"],
    [unexpectedAnswer("x list"), "x list: the answer had an unexpected shape"],
    [unreadableAnswer("x list", "<html>"), "x list: the answer was not JSON"],
    [unreadableAnswer("x list", "{}"), "x list: the answer had an unexpected shape"],
    [unreachable("x list"), "x list: the service could not be reached"],
    [
      redirectRefused("x list"),
      "x list: the service answered with a redirect, which is not followed",
    ],
    [requestFailed("x list", { kind: "http_error", status: 500 }), "x list: HTTP 500"],
    [requestFailed("x list", { kind: "parse_error" }), "x list: the answer was not JSON"],
    [azFailed("x list"), "x list: the az command failed"],
    [gcloudFailed("x list"), "x list: the gcloud command failed"],
    [signInFailed("x"), "x: could not sign in"],
    [mailFailed("x mail"), "x mail: the mail server could not be read"],
    [startFailed("x server"), "x server: the MCP server did not start"],
  ])("%s", (error, message) => {
    expect(error).toBeInstanceOf(SyncRequestFailedError);
    expect(error.message).toBe(message);
  });

  test("an AWS failure carries the error code and nothing else from stderr", () => {
    const stderr =
      "An error occurred (AccessDeniedException) when calling ListFunctions: " +
      "arn:aws:iam::123456789012:user/me is not authorized";
    expect(awsCliFailed("aws x", stderr).message).toBe("aws x: AWS error AccessDeniedException");
    for (const other of [undefined, "", "Could not connect to https://example.invalid/"]) {
      expect(awsCliFailed("aws x", other).message).toBe("aws x: the aws command failed");
    }
  });

  test("a sign-in gives what it loaded, or fails without the provider's text", async () => {
    expect(await requireSignIn("x", async () => 7)).toBe(7);
    expect(await requireAccessToken("x", async () => "tok")).toBe("tok");
    await expect(requireAccessToken("x", async () => "")).rejects.toThrow("x: could not sign in");
    const refused = () => Promise.reject(new Error("refresh refused for owner@example.com"));
    await expect(requireSignIn("x", refused)).rejects.toThrow(signInFailed("x"));
    for (const own of [new UnauthenticatedError(), new RateLimitError(new Date())]) {
      await expect(requireSignIn("x", () => Promise.reject(own))).rejects.toBe(own);
    }
  });

  test("a sync of parts fails only when every attempted part failed", () => {
    const failure = httpFailed("x part", 500);
    expect(() => failWhenEveryPartFailed(0, [])).not.toThrow();
    expect(() => failWhenEveryPartFailed(2, [failure])).not.toThrow();
    expect(() => failWhenEveryPartFailed(2, [failure, httpFailed("x part", 502)])).toThrow(failure);
  });
});
