import { beforeEach, describe, expect, test } from "bun:test";
import { HubError, type HubQuestion, hubClient } from "./hub-client.ts";
import { FakeSecurityHub, NOT_SUBSCRIBED, refusal } from "./testing/fake-securityhub.ts";
import { check, vulnerability } from "./testing/hub-findings.ts";

const EU = "eu-west-1";
const CHECKS: HubQuestion = { severity: "high", kind: "misconfig" };
let hub: FakeSecurityHub;
const client = () => hubClient(hub.run);
beforeEach(() => {
  hub = new FakeSecurityHub();
});

async function errorOf(answer: Promise<unknown>): Promise<HubError> {
  const error = await answer.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof HubError)) throw new Error(`no HubError: ${String(error)}`);
  return error;
}

describe("what is asked", () => {
  test("only open findings of one severity, the newest change first, a hundred at a time", async () => {
    await client().findings(EU, CHECKS, null);
    const [args = []] = hub.commands;
    expect([...args.slice(0, 3), ...args.slice(4)]).toEqual([
      "securityhub",
      "get-findings",
      "--cli-input-json",
      "--page-size",
      "100",
      "--max-items",
      "100",
      "--region",
      EU,
    ]);
    expect(JSON.parse(args[3] ?? "")).toEqual({
      Filters: {
        SeverityLabel: [{ Value: "HIGH", Comparison: "EQUALS" }],
        RecordState: [{ Value: "ACTIVE", Comparison: "EQUALS" }],
        WorkflowStatus: [
          { Value: "NEW", Comparison: "EQUALS" },
          { Value: "NOTIFIED", Comparison: "EQUALS" },
        ],
        ComplianceStatus: [{ Value: "FAILED", Comparison: "EQUALS" }],
      },
      SortCriteria: [{ Field: "UpdatedAt", SortOrder: "desc" }],
    });
  });

  test("vulnerabilities by their type; the profile's own Region without its name", async () => {
    await client().findings(null, { severity: "critical", kind: "vuln" }, null);
    const [args = []] = hub.commands;
    expect(args).not.toContain("--region");
    const { Filters } = JSON.parse(args[3] ?? "") as { Filters: Record<string, unknown> };
    expect(Filters["ComplianceStatus"]).toBeUndefined();
    expect(Filters["Type"]).toEqual([
      { Value: "Software and Configuration Checks/Vulnerabilities", Comparison: "PREFIX" },
    ]);
  });

  test("a name that is no Region never reaches a command", async () => {
    const error = await errorOf(client().findings("--debug", CHECKS, null));
    expect(error.state).toBe("failed");
    expect(error.message).not.toContain("--debug");
    expect(hub.commands).toEqual([]);
  });

  test("the Region of the AWS settings, or none", async () => {
    expect(await client().profileRegion()).toBe("eu-central-1");
    hub.profile = "--debug";
    expect(await client().profileRegion()).toBeNull();
  });
});

describe("the answer", () => {
  test("goes on with AWS's token until there is none", async () => {
    hub.put(EU, ...Array.from({ length: 101 }, (_, i) => check(i)), vulnerability());
    const first = await client().findings(EU, CHECKS, null);
    expect(first.findings).toHaveLength(100);
    if (first.next.kind !== "token") throw new Error("no token");
    const second = await client().findings(EU, CHECKS, first.next.token);
    expect(second).toMatchObject({ next: { kind: "none" } });
    expect(second.findings).toHaveLength(1);
    expect(hub.commands[1]).toContain(`--starting-token=${first.next.token}`);
  });

  test("a long token of AWS's is still one: the program wraps it and makes it a third longer", async () => {
    const NextToken = "a".repeat(12_000);
    hub.instead = () => ({ ok: true, text: JSON.stringify({ Findings: [], NextToken }) });
    expect((await client().findings(EU, CHECKS, null)).next).toMatchObject({ kind: "token" });
  });

  test.each([
    ["an option", "--debug"],
    ["a space", "a b"],
    ["too long", "a".repeat(16_385)],
  ])("a token that is %s is damaged", async (_name, NextToken) => {
    hub.instead = () => ({ ok: true, text: JSON.stringify({ Findings: [], NextToken }) });
    const { next } = await client().findings(EU, CHECKS, null);
    if (next.kind !== "damaged") throw new Error(next.kind);
    expect(next.error.state).toBe("failed");
    expect(next.error.message).toContain(`Security Hub findings in ${EU}`);
    expect(next.error.message).not.toContain(NextToken);
  });

  test.each([
    ["not_enabled", NOT_SUBSCRIBED],
    ["not_allowed", refusal("InvalidAccessException", "not allowed for this account")],
    ["not_allowed", refusal("AccessDeniedException")],
    ["not_allowed", refusal("UnrecognizedClientException")],
    ["failed", refusal("LimitExceededException")],
    ["failed", "Could not connect to the endpoint URL"],
  ])("%s: %s", async (state, stderr) => {
    hub.region(EU).refuse = stderr;
    const error = await errorOf(client().findings(EU, CHECKS, null));
    expect(error.state).toBe(state as HubError["state"]);
    expect(error.message).toContain(`Security Hub findings in ${EU}`);
    expect(error.message).not.toContain("123456789012");
  });

  test.each(["", "{", "[]", '{"Findings":7}'])("%p is no answer", async (text) => {
    hub.instead = () => ({ ok: true, text });
    expect((await errorOf(client().findings(EU, CHECKS, null))).state).toBe("failed");
  });
});
