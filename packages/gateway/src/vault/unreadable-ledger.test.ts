import { expect, test } from "bun:test";

import { createUnreadableLedger } from "./unreadable-ledger.ts";

test("record/has/clear/keys sorted", () => {
  const l = createUnreadableLedger();
  l.record("b");
  l.record("a");
  expect(l.keys()).toEqual(["a", "b"]);
  expect(l.has("a")).toBe(true);
  l.clear("a");
  expect(l.has("a")).toBe(false);
  expect(l.keys()).toEqual(["b"]);
});

test("connectors() lists a marked connector only while one of its keys is recorded", () => {
  const l = createUnreadableLedger();
  l.record("github.pat");
  l.markConnector("github_billing", ["github.pat"]);
  l.markConnector("github", ["github.pat", "github.api_base"]);
  l.markConnector("slack", ["slack.token"]);
  expect(l.connectors()).toEqual(["github", "github_billing"]);
  l.clear("github.pat");
  expect(l.connectors()).toEqual([]);
});

test("markRegenerated returns true once per group", () => {
  const l = createUnreadableLedger();
  expect(l.markRegenerated("policy")).toBe(true);
  expect(l.markRegenerated("policy")).toBe(false);
  expect(l.markRegenerated("share")).toBe(true);
  expect(l.regenerated()).toEqual(["policy", "share"]);
});
