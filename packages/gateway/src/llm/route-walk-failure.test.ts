import { describe, expect, test } from "bun:test";
import { AllRoutesFailedError, LlmProviderError, NoLlmProviderError } from "./provider-error.ts";
import { isTransportFailure, throwWalkFailure } from "./route-walk-failure.ts";

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected throwWalkFailure to throw");
}

describe("isTransportFailure", () => {
  test("only a transport-kind provider error continues the walk", () => {
    expect(isTransportFailure(new LlmProviderError("down", "transport", 503))).toBe(true);
    expect(isTransportFailure(new LlmProviderError("bad key", "auth", 401))).toBe(false);
    expect(isTransportFailure(new Error("down"))).toBe(false);
    expect(isTransportFailure("down")).toBe(false);
  });
});

describe("throwWalkFailure", () => {
  test("nothing attempted is NoLlmProviderError, carrying the skipped routes and air-gap blocks", () => {
    const err = caught(() => throwWalkFailure("ask", 0, [], undefined, ["openai"]));
    expect(err).toBeInstanceOf(NoLlmProviderError);
    expect((err as NoLlmProviderError).task).toBe("ask");
    expect((err as NoLlmProviderError).detail).toEqual({ skipped: [], airGapBlocked: ["openai"] });
  });

  test("a transport failure on the last attempt is AllRoutesFailedError, keeping its status", () => {
    const last = new LlmProviderError("gateway timeout", "transport", 504);
    const err = caught(() => throwWalkFailure("ask", 2, [], last, []));
    expect(err).toBeInstanceOf(AllRoutesFailedError);
    expect((err as AllRoutesFailedError).message).toBe("gateway timeout");
    expect((err as AllRoutesFailedError).status).toBe(504);
    expect((err as AllRoutesFailedError).skipped).toEqual([]);
  });

  test("any other last error is rethrown as is", () => {
    const last = new LlmProviderError("bad key", "auth", 401);
    expect(caught(() => throwWalkFailure("ask", 1, [], last, []))).toBe(last);
  });
});
