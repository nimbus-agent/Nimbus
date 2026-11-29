import { describe, expect, it } from "bun:test";

import {
  isNamespaceNotFound,
  notConfiguredMessage,
  type OptionalFeature,
  rethrowAsNotConfigured,
} from "./feature-not-configured.ts";

const IDENTITY: OptionalFeature = {
  namespace: "identity",
  feature: "identity",
  section: "identity",
};

function rpcError(message: string, code?: unknown): Error {
  const e = new Error(message);
  if (code !== undefined) Object.assign(e, { code });
  return e;
}

describe("isNamespaceNotFound", () => {
  it("matches a method-not-found for the namespace, with or without a code", () => {
    expect(
      isNamespaceNotFound(rpcError("Method not found: identity.status", -32601), "identity"),
    ).toBe(true);
    expect(isNamespaceNotFound(rpcError("Method not found: identity.status"), "identity")).toBe(
      true,
    );
  });

  it("rejects a different code even when the message matches", () => {
    expect(
      isNamespaceNotFound(rpcError("Method not found: identity.status", -32603), "identity"),
    ).toBe(false);
  });

  it("ignores a non-numeric code and falls back to the message", () => {
    expect(
      isNamespaceNotFound(rpcError("Method not found: identity.status", "x"), "identity"),
    ).toBe(true);
  });

  it("rejects another namespace, a namespace prefix, and non-Error values", () => {
    expect(isNamespaceNotFound(rpcError("Method not found: scim.status", -32601), "identity")).toBe(
      false,
    );
    expect(
      isNamespaceNotFound(rpcError("Method not found: identityx.status", -32601), "identity"),
    ).toBe(false);
    expect(isNamespaceNotFound(rpcError("boom"), "identity")).toBe(false);
    expect(isNamespaceNotFound("Method not found: identity.status", "identity")).toBe(false);
    expect(isNamespaceNotFound(undefined, "identity")).toBe(false);
  });
});

describe("notConfiguredMessage", () => {
  it("names the feature and the nimbus.toml section", () => {
    expect(
      notConfiguredMessage({ namespace: "chatops", feature: "ChatOps", section: "chatops" }),
    ).toBe("ChatOps is not configured (add [chatops] to nimbus.toml)");
  });
});

describe("rethrowAsNotConfigured", () => {
  it("turns this feature's method-not-found into the not-configured message", () => {
    expect(() =>
      rethrowAsNotConfigured(rpcError("Method not found: identity.whoami", -32601), IDENTITY),
    ).toThrow("identity is not configured (add [identity] to nimbus.toml)");
  });

  it("re-throws any other error unchanged", () => {
    const other = rpcError("Gateway is not running");
    let caught: unknown;
    try {
      rethrowAsNotConfigured(other, IDENTITY);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(other);
  });
});
