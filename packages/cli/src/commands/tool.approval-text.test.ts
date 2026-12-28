import { describe, expect, test } from "bun:test";
import { handleToolApprovalBroadcast, handleToolSaveApprovalBroadcast } from "./tool.ts";

const BROADCAST = {
  requestId: "r1",
  toolName: "generated_tg_a",
  description: "look things up",
  body: "return 1;\n// second line",
  approvedHosts: ["a.example.com", "b.example.com"],
  credentialHosts: [],
  inputSchema: {
    type: "object",
    properties: { q: { type: "string" }, ids: { type: "array", items: { type: "number" } } },
    required: ["q"],
  },
  grounding: { kind: "endpoints", count: 2, services: ["github", "jira"] },
};

const DISCLOSURE = [
  "  description: look things up",
  "",
  "return 1;\n// second line",
  "",
  "  parameters:       q: string (required), ids: number[]?",
  "  grounding:        2 indexed endpoint(s) from github, jira",
  "",
  "  hosts:            a.example.com, b.example.com",
  "  credential hosts: none",
  "",
  "  note: an approved host may receive anything this tool can compute. The host list bounds",
  "        WHERE it may send, never WHAT.",
];

async function shownFor(handler: typeof handleToolApprovalBroadcast): Promise<string> {
  let shown = "";
  await handler(
    BROADCAST,
    async (message) => {
      shown = message;
      return false;
    },
    async () => {},
  );
  return shown;
}

describe("what the owner reads before approving a generated tool", () => {
  test("the create prompt, line for line", async () => {
    expect(await shownFor(handleToolApprovalBroadcast)).toBe(
      ['Register the generated tool "generated_tg_a"?', "", ...DISCLOSURE].join("\n"),
    );
  });

  test("the save prompt, line for line: the same disclosure, then the standing-approval note", async () => {
    expect(await shownFor(handleToolSaveApprovalBroadcast)).toBe(
      [
        'Persist the generated tool "generated_tg_a" so it runs in EVERY future session --',
        "without being asked again?",
        "",
        ...DISCLOSURE,
        "",
        "  note: THIS IS A STANDING APPROVAL, different from running the tool once. Approving means",
        "        it will run, unattended, in every future gateway session until you",
        "        `nimbus tool revoke` it. Its Vault credentials do NOT survive a restart -- re-bind",
        "        them with `nimbus tool credential set` when this tool needs one again.",
      ].join("\n"),
    );
  });
});
