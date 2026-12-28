import { describe, expect, test } from "bun:test";
import { mapOktaEvent, OKTA_LOG_FILTER } from "../../../src/connectors/okta-events.ts";
import { oktaOrgOrigin } from "../../../src/connectors/okta-org.ts";

describe("what is kept of an Okta event", () => {
  const event = {
    uuid: "u1",
    published: "2026-12-23T01:00:00.000Z",
    eventType: "user.account.lock",
    severity: "WARN",
    displayMessage: "Max sign in attempts exceeded",
    outcome: { result: "FAILURE", reason: "LOCKED_OUT" },
    actor: { id: "00u1", type: "User", alternateId: "dana@acme.example", displayName: "Dana" },
    client: {
      ipAddress: "203.0.113.7",
      userAgent: { rawUserAgent: "Mozilla" },
      geographicalContext: { city: "Oslo", country: "Norway" },
    },
    securityContext: { asOrg: "example isp", isProxy: true },
    debugContext: { debugData: { threatSuspected: "true", requestUri: "/x" } },
    target: [
      { id: "00u2", type: "User", alternateId: "sam@acme.example" },
      { id: "app", type: "AppInstance" },
    ],
  };

  test("the named fields and nothing else", () => {
    expect(mapOktaEvent(event)).toEqual({
      uuid: "u1",
      published: Date.parse("2026-12-23T01:00:00Z"),
      eventType: "user.account.lock",
      result: "FAILURE",
      reason: "LOCKED_OUT",
      severity: "WARN",
      actorId: "00u1",
      actorType: "User",
      actorLogin: "dana@acme.example",
      ip: "203.0.113.7",
      country: "Norway",
      asOrg: "example isp",
      isProxy: true,
      threatSuspected: true,
      targetIds: ["00u2", "app"],
      targetTypes: ["User", "AppInstance"],
    });
  });

  test("a nested part that is missing or null is unknown", () => {
    const bare = { uuid: "u", published: event.published, eventType: "user.risk.detect" };
    expect(mapOktaEvent({ ...bare, client: null, target: null })).toMatchObject({
      result: null,
      ip: null,
      isProxy: null,
      threatSuspected: false,
      targetIds: [],
    });
  });

  test.each([
    ["not an object", 7],
    ["no id", { ...event, uuid: "" }],
    ["no time", { ...event, published: "soon" }],
    ["no type", { ...event, eventType: undefined }],
    ["a type that was not asked for", { ...event, eventType: "user.authentication.sso" }],
    [
      "a sign-in that worked",
      { ...event, eventType: "user.session.start", outcome: { result: "SUCCESS" } },
    ],
  ])("%s is left out", (_what, raw) => {
    expect(mapOktaEvent(raw)).toBeNull();
  });

  test("a failed sign-in is kept", () => {
    expect(mapOktaEvent({ ...event, eventType: "user.session.start" })?.result).toBe("FAILURE");
  });

  test("the filter asks for the listed types, and for sign-ins only when they failed", () => {
    expect(OKTA_LOG_FILTER).toStartWith('eventType eq "security.threat.detected" or ');
    expect(OKTA_LOG_FILTER).toEndWith(
      '(eventType eq "user.session.start" and outcome.result eq "FAILURE") or ' +
        '(eventType eq "user.authentication.auth_via_mfa" and outcome.result eq "FAILURE")',
    );
    expect(OKTA_LOG_FILTER.split(" or ")).toHaveLength(19);
  });
});

test.each([
  ["https://acme.okta.com", "https://acme.okta.com"],
  ["https://login.acme.example/", "https://login.acme.example"],
  ["http://acme.okta.com", null],
  ["https://acme.okta.com:8443", null],
  ["https://u:p@acme.okta.com", null],
  ["https://u@acme.okta.com", null],
  ["https://acme.okta.com/x", null],
  ["https://acme.okta.com/?", null],
  ["https://localhost", null],
  ["https://a.localhost.", null],
  ["https://127.0.0.1", null],
  ["https://0x7f.1", null],
  ["https://[::1]", null],
  ["acme", null],
])("the org address %s", (raw, origin) => {
  expect(oktaOrgOrigin(raw)).toBe(origin);
});
