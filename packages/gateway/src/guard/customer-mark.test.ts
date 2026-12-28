import { describe, expect, test } from "bun:test";
import { isCustomerItem } from "./customer-mark.ts";
import { resolveOwnDomains } from "./own-domains.ts";

const own = resolveOwnDomains({ gitEmail: "a@acme.io", recorded: [], configured: [] });
const none = (): string | null => null;
const people = (id: string): string | null =>
  ({ p1: "jane@cust.com", p2: "bob@acme.io" })[id] ?? null;

describe("isCustomerItem", () => {
  test("every customer service is customer data", () => {
    for (const service of ["zendesk", "intercom", "salesforce", "hubspot", "pipedrive", "stripe"]) {
      expect(isCustomerItem({ service, type: "ticket" }, own, none)).toBe(true);
    }
  });
  test("gmail from header", () => {
    expect(
      isCustomerItem(
        { service: "gmail", type: "email", metadata: { from: "Jane <jane@cust.com>" } },
        own,
        none,
      ),
    ).toBe(true);
    expect(
      isCustomerItem(
        { service: "gmail", type: "email", metadata: { from: "Bob <bob@acme.io>" } },
        own,
        none,
      ),
    ).toBe(false);
  });
  test("outlook falls back to author", () => {
    expect(isCustomerItem({ service: "outlook", type: "email", authorId: "p1" }, own, people)).toBe(
      true,
    );
    expect(isCustomerItem({ service: "outlook", type: "email", authorId: "p2" }, own, people)).toBe(
      false,
    );
  });
  test("chat", () => {
    expect(isCustomerItem({ service: "slack", type: "message", authorId: "p9" }, own, people)).toBe(
      false,
    );
    expect(isCustomerItem({ service: "slack", type: "message", authorId: "p1" }, own, people)).toBe(
      true,
    );
    expect(isCustomerItem({ service: "teams", type: "message" }, own, people)).toBe(false);
  });
  test("mail with no usable author is customer (fail closed); chat is not", () => {
    expect(
      isCustomerItem({ service: "gmail", type: "email", metadata: { from: "garbage" } }, own, none),
    ).toBe(true);
    expect(isCustomerItem({ service: "gmail", type: "email" }, own, none)).toBe(true);
    expect(isCustomerItem({ service: "outlook", type: "email", authorId: "zz" }, own, people)).toBe(
      true,
    );
    expect(
      isCustomerItem({ service: "discord", type: "message", authorId: "zz" }, own, people),
    ).toBe(false);
  });
  test("a throwing lookup: customer for mail, not for chat", () => {
    const boom = (): string | null => {
      throw new Error("db");
    };
    expect(isCustomerItem({ service: "outlook", type: "email", authorId: "p1" }, own, boom)).toBe(
      true,
    );
    expect(isCustomerItem({ service: "slack", type: "message", authorId: "p1" }, own, boom)).toBe(
      false,
    );
  });
  test("a lookup answering a non-string is an unknown author", () => {
    const undef = (() => undefined) as unknown as (id: string) => string | null;
    expect(isCustomerItem({ service: "outlook", type: "email", authorId: "p1" }, own, undef)).toBe(
      true,
    );
    expect(isCustomerItem({ service: "slack", type: "message", authorId: "p1" }, own, undef)).toBe(
      false,
    );
  });
  test("others are not", () => {
    expect(isCustomerItem({ service: "github", type: "pr" }, own, none)).toBe(false);
    expect(isCustomerItem({ service: "gmail", type: "draft", authorId: "p1" }, own, people)).toBe(
      false,
    );
    expect(isCustomerItem({ service: "unknown", type: "x" }, own, none)).toBe(false);
  });
});
