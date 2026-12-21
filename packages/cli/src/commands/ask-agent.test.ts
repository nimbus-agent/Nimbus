import { describe, expect, test } from "bun:test";

import { unknownAgentNote } from "./ask.ts";

// The gateway answers an unknown `--agent` with its default agent and says so in `agentChoice`;
// the CLI must pass that on rather than let the reply pass for the agent that was asked for.

describe("unknownAgentNote", () => {
  test("names the unknown agent and who answered instead", () => {
    expect(
      unknownAgentNote({
        reply: "x",
        agentChoice: { requested: "oncall", answeredBy: "nimbus", known: false },
      }),
    ).toBe(
      'note: there is no agent named "oncall"; the default agent (nimbus) answered. Known agents: nimbus, devops, research.\n',
    );
  });

  test("says nothing for a known agent, or a gateway that does not report one", () => {
    expect(
      unknownAgentNote({
        reply: "x",
        agentChoice: { requested: "devops", answeredBy: "devops", known: true },
      }),
    ).toBeUndefined();
    expect(unknownAgentNote({ reply: "x" })).toBeUndefined();
  });

  test("keeps a control character in the requested name out of the terminal", () => {
    const note = unknownAgentNote({
      reply: "x",
      agentChoice: { requested: "a\u001b[2Jb", answeredBy: "nimbus", known: false },
    });
    expect(note).not.toContain("\u001b");
  });
});
