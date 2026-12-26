import { describe, expect, test } from "bun:test";
import { userMcpEnablePromptLines } from "../../connectors/connector-writes/enable-prompt-user-mcp.ts";
import { cutAndSay } from "./listed-tool-text.ts";

describe("cutAndSay", () => {
  test("counts whole characters, so an emoji is one", () => {
    expect(cutAndSay("😀😀😀😀", 3)).toBe("😀😀😀 [cut here; 1 more characters]");
  });

  test("leaves a text that fits as it is", () => {
    expect(cutAndSay("😀😀😀", 3)).toBe("😀😀😀");
    expect(cutAndSay("abc", 5)).toBe("abc");
  });
});

test("the model prompt refuses a count of other tools that is not a whole number above zero", () => {
  const payload = {
    service: "mcp_notes",
    door: "model",
    registeredAt: 1,
    command: "npx",
    args: [],
    readPaths: [],
    netHosts: [],
    modelAccess: true,
    tools: [
      {
        toolId: "append",
        sha12: "a".repeat(12),
        description: "adds",
        inputSchema: "{}",
        state: "will_be_approved",
      },
    ],
  };
  expect(userMcpEnablePromptLines({ ...payload, alsoPins: 2 })).toBeDefined();
  for (const alsoPins of [0, -1, 1.5, "2"]) {
    expect(userMcpEnablePromptLines({ ...payload, alsoPins })).toBeUndefined();
  }
});
