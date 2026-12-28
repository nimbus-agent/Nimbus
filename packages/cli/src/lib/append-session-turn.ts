import type { IPCClient } from "../ipc-client/index.ts";

/**
 * Record the turn in the session, unless the gateway says it already did (`turnSaved`: a
 * conversational turn it stored, or a file search, whose list must never be stored; any other turn,
 * and every turn of an older gateway, is the client's to save): the question always, the reply only when it has text. The reply
 * is read only AFTER the question is recorded.
 */
export async function appendSessionTurn(
  client: IPCClient,
  sessionId: string,
  query: string,
  result: { reply: string; turnSaved?: boolean },
): Promise<void> {
  if (result.turnSaved === true) return;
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
