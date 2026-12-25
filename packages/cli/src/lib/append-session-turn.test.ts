import { describe, expect, it } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import { appendSessionTurn } from "./append-session-turn.ts";

function recording(): { client: IPCClient; chunks: Array<[string, string]> } {
  const chunks: Array<[string, string]> = [];
  const client = {
    call: async (_method: string, params: { role: string; chunkText: string }) => {
      chunks.push([params.role, params.chunkText]);
    },
  };
  return { client: client as unknown as IPCClient, chunks };
}

describe("appendSessionTurn", () => {
  it("records the question and then the reply, cut to 8000 characters", async () => {
    const r = recording();
    await appendSessionTurn(r.client, "s1", "why?", { reply: "x".repeat(8001) });
    expect(r.chunks).toEqual([
      ["user", "why?"],
      ["assistant", "x".repeat(8000)],
    ]);
  });

  it("records nothing when the gateway already stored the turn", async () => {
    const r = recording();
    await appendSessionTurn(r.client, "s1", "why?", { reply: "because", turnSaved: true });
    expect(r.chunks).toEqual([]);
  });

  it.each(["", "   \n"])("records the question alone when the reply is %p", async (reply) => {
    const r = recording();
    await appendSessionTurn(r.client, "s1", "why?", { reply });
    expect(r.chunks).toEqual([["user", "why?"]]);
  });
});
