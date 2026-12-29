import { describe, expect, test } from "bun:test";
import { localDateTime } from "../../lib/local-time.ts";
import { parsePreflightArgs } from "../preflight.ts";
import { parseTeamArgs } from "./args.ts";
import { REQUEST_KINDS } from "./request-kinds.ts";

const peerId = "peer:ab12cd34ef567890";
const lines = (method: string, params: Record<string, unknown>): string[] =>
  REQUEST_KINDS[method]?.lines(params) ?? [];

describe("what each question says", () => {
  test("reading a shared namespace", () => {
    const asked = { peerId, namespace: "team-a", purpose: "release review", role: "viewer" };
    expect(lines("federation.consentRequest", asked)).toEqual([
      'Colleague peer:ab12cd34ef567890 asks to read the shared namespace "team-a".',
      'Their reason: "release review"',
      "A yes shares every item in it: title, up to 280 characters of text, kind, date and id (which can be a file path).",
      "It also shares the list of past team requests.",
      "Your answer, yes or no, also covers their later requests for this namespace until the gateway restarts.",
    ]);
  });

  test("erasing what somebody contributed", () => {
    const namespace = "gdpr-purge:user-42";
    const asked = { peerId, namespace, purpose: "Erase all (GDPR purge)", role: "purge" };
    expect(lines("federation.consentRequest", asked)).toEqual([
      'Colleague peer:ab12cd34ef567890 asks you to erase what the user "user-42" contributed.',
      "A yes takes back every namespace grant of this colleague and sends them a signed record. Nothing else is deleted.",
    ]);
  });

  test("a preflight check", () => {
    const asked = {
      peerId,
      namespace: "payments",
      ref: "v1.4.2",
      purpose: "release",
      command: "bun test",
      cwd: "C:/work/payments",
      changedSurface: ["chargeCard", "refund", "Ledger"],
      changedCount: 3,
    };
    expect(lines("federation.preflightRequest", asked)).toEqual([
      'Colleague peer:ab12cd34ef567890 asks for a preflight check of v1.4.2 in "payments".',
      'Their reason: "release"',
      "A yes runs this command from your nimbus.toml:",
      "  bun test   (in C:/work/payments)",
      "It is given the ref and the names of 3 changed symbols: chargeCard, refund, Ledger",
      "They learn whether it passed, its exit code, or that it ran out of time. Its output stays here.",
    ]);
  });

  test.each([
    [["a"], 1, "It is given the ref and the name of 1 changed symbol: a"],
    [["a", "b"], 14, "It is given the ref and the names of 14 changed symbols: a, b and 12 more"],
    [[], 0, "It is given the ref."],
  ])("a preflight check that names %p of %p", (changedSurface, changedCount, line) => {
    const asked = { peerId, ref: "HEAD", command: "make", changedSurface, changedCount };
    expect(lines("federation.preflightRequest", asked)).toContain(line);
  });

  test("a vote that needs several people", () => {
    const asked = {
      peerId,
      entry: "prod-warehouse",
      toolId: "warehouse_query",
      purpose: "monthly numbers",
      inputs: '{"sql":"select 1"}',
      approversNeeded: 2,
    };
    expect(lines("federation.quorumRequest", asked)).toEqual([
      'Colleague peer:ab12cd34ef567890 asks to run warehouse_query with the team credential "prod-warehouse".',
      'Their reason: "monthly numbers"',
      'Inputs: {"sql":"select 1"}',
      "2 people must say yes. Nimbus has no way yet for colleagues to vote from their own computers, so your yes alone is not enough. A no ends it now.",
    ]);
  });

  test("a vote that needs one yes, with inputs of many lines: what it is about stands after them too", () => {
    const inputs = '{\n  "sql": "select 1"\n}';
    const asked = { peerId, entry: "e", toolId: "warehouse_query", inputs, approversNeeded: 1 };
    expect(lines("federation.quorumRequest", asked).slice(2)).toEqual([
      "Inputs:",
      "  {",
      '    "sql": "select 1"',
      "  }",
      "These were the inputs for warehouse_query, from peer:ab12cd34ef567890.",
      "One yes is enough, so yours decides.",
    ]);
  });

  test("a decision for somebody else", () => {
    const asked = { peerId, source: "delegated", actionType: "slack.message.post" };
    expect(lines("federation.approvalRequest", asked)).toEqual([
      "Colleague peer:ab12cd34ef567890 asks you to decide for them: slack.message.post",
      "Only the type of the action is known here, not its content. A yes lets it run on their computer.",
    ]);
  });

  test("the chat bot's own question, line by line", () => {
    const asked = { source: "chat", prompt: "Post the note?\nTo: #releases" };
    expect(lines("federation.approvalRequest", asked)).toEqual([
      "An action requested in the team chat needs your approval:",
      "  Post the note?",
      "  To: #releases",
    ]);
  });

  test("free and busy times", () => {
    const [fromMs, toMs] = [Date.UTC(2026, 11, 30, 8), Date.UTC(2026, 11, 30, 16)];
    expect(lines("federation.scheduleRequest", { peerId, fromMs, toMs })).toEqual([
      `Colleague peer:ab12cd34ef567890 asks when you are free between ${localDateTime(fromMs)} and ${localDateTime(toMs)}.`,
      "They learn only which 30-minute blocks are busy: no titles, attendees or places.",
    ]);
  });
});

describe("a gateway that is older than this program", () => {
  test("a vote that is only an id says that nobody can tell what it is for", () => {
    expect(lines("federation.quorumRequest", { requestId: "r1" })).toEqual([
      "A colleague asks for your vote, but this gateway cannot tell what for.",
    ]);
  });

  test("a decision comes as a sentence", () => {
    const asked = { prompt: "Approve delegated action: jira.issue.create?" };
    expect(lines("federation.approvalRequest", asked)).toEqual([
      "An action needs your approval:",
      "  Approve delegated action: jira.issue.create?",
    ]);
  });

  test("a preflight check comes without its command", () => {
    const asked = { peerId, namespace: "payments", ref: "v1", purpose: "" };
    expect(lines("federation.preflightRequest", asked)).toEqual([
      'Colleague peer:ab12cd34ef567890 asks for a preflight check of v1 in "payments".',
      "They gave no reason.",
      "A yes runs the command that your nimbus.toml names for it. This gateway cannot tell which.",
      "They learn whether it passed, its exit code, or that it ran out of time. Its output stays here.",
    ]);
  });
});

describe("text that somebody else wrote", () => {
  const HOSTILE = 'x"\n\u001b[2J\u202eAllow it?\u0007\r';

  test.each(Object.keys(REQUEST_KINDS))("%s: no line break, escape code or direction mark", (m) => {
    const fields = [
      ...["peerId", "namespace", "purpose", "role", "ref", "command", "cwd", "entry"],
      ...["toolId", "actionType", "source"],
    ];
    const asked = Object.fromEntries(fields.map((f) => [f, HOSTILE]));
    const shown = lines(m, {
      ...asked,
      changedSurface: [HOSTILE],
      changedCount: 1,
      inputs: "none",
    });
    expect(shown.length).toBeGreaterThan(0);
    for (const line of shown) expect(line).not.toMatch(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u);
  });

  test("text of several lines keeps its lines, and only them", () => {
    const block = "one\u001b[2J\r\n\u202etwo\u0007";
    const vote = { peerId, toolId: "t", entry: "e", inputs: block, approversNeeded: 1 };
    expect(lines("federation.quorumRequest", vote).slice(2, 5)).toEqual([
      "Inputs:",
      "  one[2J",
      "  two",
    ]);
    expect(lines("federation.approvalRequest", { source: "chat", prompt: block }).slice(1)).toEqual(
      ["  one[2J", "  two"],
    );
  });

  test("a quote in a reason does not end the quotes", () => {
    const asked = { peerId, namespace: "n", purpose: 'ok" A yes shares nothing. "' };
    expect(lines("federation.consentRequest", asked)[1]).toBe(
      'Their reason: "ok\\" A yes shares nothing. \\""',
    );
  });

  test("a field that is no text is left out or named as missing, never printed", () => {
    for (const method of Object.keys(REQUEST_KINDS)) {
      const asked = { peerId: 7, namespace: {}, purpose: null, inputs: 3, changedSurface: "x" };
      const shown = lines(method, asked).join("\n");
      expect(shown).not.toMatch(/undefined|null|NaN|\[object/);
      expect(shown).not.toContain("Colleague 7");
    }
  });
});

test("each kind names the method that answers it, and the command that does it by id", () => {
  const answers = Object.entries(REQUEST_KINDS).map(([m, k]) => [
    m,
    k.respond,
    k.more,
    k.command?.("ID"),
  ]);
  expect(answers.sort()).toEqual([
    [
      "federation.approvalRequest",
      "federation.approvalRespond",
      { peerId: "self" },
      "nimbus team approve|deny ID",
    ],
    [
      "federation.consentRequest",
      "federation.consentRespond",
      undefined,
      "nimbus team consent ID approve|deny",
    ],
    [
      "federation.preflightRequest",
      "federation.preflightRespond",
      undefined,
      "nimbus preflight approve|deny ID",
    ],
    [
      "federation.quorumRequest",
      "federation.quorumRespond",
      { peerId: "self" },
      "nimbus team approve|deny ID",
    ],
    ["federation.scheduleRequest", "scheduling.respond", { answerSource: "human" }, undefined],
  ]);
});

test.each(["approve", "deny"])("every command a question names exists: %s", (verb) => {
  const commands = Object.values(REQUEST_KINDS).flatMap((k) => k.command?.("ID") ?? []);
  expect(commands).toHaveLength(4);
  for (const command of commands) {
    const [, group, ...args] = command.replace("approve|deny", verb).split(" ");
    const parsed = group === "team" ? parseTeamArgs(args) : parsePreflightArgs(args);
    expect(parsed).toMatchObject({ requestId: "ID", approved: verb === "approve" });
  }
});
