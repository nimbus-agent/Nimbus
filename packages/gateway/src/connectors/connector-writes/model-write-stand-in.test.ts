/**
 * Customer-data guard (I67): a stand-in coming back through the shared door refusals. The model
 * door, the agent door, standing rules and the postmortem push all call `modelWriteRefusal`, so a
 * write whose input carries `<customer-…-N>` is refused before any prompt. The check runs after the
 * destination checks, so a rule that refuses where it reads keeps its own refusal.
 */
import { describe, expect, test } from "bun:test";

import { STAND_IN_REFUSAL } from "../../guard/stand-ins.ts";
import type { ChatopsPolicy } from "../../policy/types.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import {
  CHATOPS_CHANNEL_REFUSAL,
  modelWriteRefusal,
  type RefusalContext,
} from "./model-write-refusals.ts";

const NO_CHATOPS: ChatopsPolicy = { channels: new Map(), ownership: new Map() };
const CTX: RefusalContext = { chatops: NO_CHATOPS, kb: undefined };

describe("modelWriteRefusal — stand-ins (I67)", () => {
  test("the fixture tool is a real write row", () => {
    expect(CONNECTOR_WRITE_ROWS.some((r) => r.toolId === "slack_message_post")).toBe(true);
    expect(CONNECTOR_WRITE_ROWS.some((r) => r.toolId === "gmail_message_send")).toBe(true);
    expect(CONNECTOR_WRITE_ROWS.some((r) => r.toolId === "jira_issue_create")).toBe(true);
  });

  test("a stand-in anywhere in the input is refused", () => {
    expect(
      modelWriteRefusal("slack_message_post", { channel: "C1", text: "<customer-name-1>" }, CTX),
    ).toBe(STAND_IN_REFUSAL);
    expect(
      modelWriteRefusal(
        "gmail_message_send",
        { to: ["<customer-email-1>"], subject: "Re: order", body: "hello" },
        CTX,
      ),
    ).toBe(STAND_IN_REFUSAL);
  });

  test("a destination rule that refuses keeps its own refusal; a throwing input is refused", () => {
    // `chatops: undefined` cannot tell a ChatOps channel apart, so the Slack post is refused for that.
    expect(
      modelWriteRefusal(
        "slack_message_post",
        { channel: "C1", text: "<customer-name-1>" },
        { chatops: undefined, kb: undefined },
      ),
    ).toBe(CHATOPS_CHANNEL_REFUSAL);
    // A getter that throws where no destination rule reads: the walk cannot finish, so it refuses.
    const input: Record<string, unknown> = { projectKey: "ENG" };
    Object.defineProperty(input, "summary", {
      enumerable: true,
      get() {
        throw new Error("x");
      },
    });
    expect(modelWriteRefusal("jira_issue_create", input, CTX)).toBe(STAND_IN_REFUSAL);
  });

  test("a row no destination rule refuses: only a real stand-in refuses it", () => {
    // Jira: no destination refusal applies, so only this rule could refuse it.
    expect(
      modelWriteRefusal("jira_issue_create", { projectKey: "ENG", summary: "Jane Doe" }, CTX),
    ).toBeUndefined();
    expect(
      modelWriteRefusal("jira_issue_create", { projectKey: "ENG", summary: "<customer-x-1>" }, CTX),
    ).toBeUndefined();
    expect(
      modelWriteRefusal(
        "jira_issue_create",
        { projectKey: "ENG", summary: "<customer-name-1>" },
        CTX,
      ),
    ).toBe(STAND_IN_REFUSAL);
  });
});
