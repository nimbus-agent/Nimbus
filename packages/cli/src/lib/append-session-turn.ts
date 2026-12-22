import type { IPCClient } from "../ipc-client/index.ts";

/**
 * Record the turn in the session: the question always, the reply only when it has text. The reply
 * is read only AFTER the question is recorded.
 */
export async function appendSessionTurn(
  client: IPCClient,
  sessionId: string,
  query: string,
  result: { reply: string },
): Promise<void> {
  await client.call("session.append", {
    sessionId,
    chunkText: query,
    role: "user",
  });
  if (typeof result.reply === "string" && result.reply.trim() !== "") {
    await client.call("session.append", {
      sessionId,
      chunkText: result.reply.slice(0, 8000),
      role: "assistant",
    });
  }
}
