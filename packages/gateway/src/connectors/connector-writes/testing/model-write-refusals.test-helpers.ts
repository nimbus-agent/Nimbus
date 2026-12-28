// Shared by the `model-write-refusals` test files: ChatOps policies, one knowledge base and the three posts.
import type { ChatopsChannelBinding, ChatopsPolicy } from "../../../policy/types.ts";
import { modelWriteRefusal, type TribalKbConfig } from "../model-write-refusals.ts";

export function chatops(channels: Record<string, readonly string[]>): ChatopsPolicy {
  const map = new Map<string, ChatopsChannelBinding>();
  for (const [id, notify] of Object.entries(channels)) {
    map.set(id, { namespace: "ns", unmapped: "refuse", notify });
  }
  return { channels: map, ownership: new Map() };
}

export const NONE = chatops({});
export const SLACK_ONLY = chatops({ C0123ABCD: [] });
export const TEAMS_CHANNEL = "19:abcDEF123@thread.tacv2";
export const TEAMS_ONLY = chatops({ [`${TEAMS_CHANNEL};messageid=1700000000000`]: [] });

export const slack = (channel: unknown, policy: ChatopsPolicy | undefined = SLACK_ONLY) =>
  modelWriteRefusal(
    "slack_message_post",
    { channel, text: "hi" },
    { chatops: policy, kb: undefined },
  );
export const teamsChannel = (channelId: unknown, policy: ChatopsPolicy | undefined = TEAMS_ONLY) =>
  modelWriteRefusal(
    "teams_message_post",
    { teamId: "t", channelId, body: "hi" },
    { chatops: policy, kb: undefined },
  );
export const teamsChat = (chatId: unknown, policy: ChatopsPolicy | undefined = TEAMS_ONLY) =>
  modelWriteRefusal(
    "teams_message_post_chat",
    { chatId, body: "hi" },
    { chatops: policy, kb: undefined },
  );

export const KB: TribalKbConfig = {
  notion: { databaseId: "1A2B3C4D-5E6F-7a8b-9c0d-112233445566" },
  confluence: { spaceKey: "KB", parentPageId: "98765" },
};
export const NOTION_ID_CANONICAL = "1a2b3c4d5e6f7a8b9c0d112233445566";
