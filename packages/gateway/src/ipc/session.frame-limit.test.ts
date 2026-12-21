/**
 * The wire spec (nimbus-sdk `docs/spec/wire/v1/framing.md` §6) caps a frame at 1 MiB, and §7 makes
 * a reader that sees a bigger one close the stream for good. A reply over the cap used to be
 * written anyway, so one oversized answer cost the client its whole connection. It is now answered
 * with an error for that call alone; a notification over the cap is not sent.
 */

import { describe, expect, test } from "bun:test";
import { IPC_MAX_LINE_BYTES, type JsonRpcOutbound, MAX_ID_BYTES } from "./jsonrpc.ts";
import { ClientSession } from "./session.ts";

function makeSession() {
  const written: string[] = [];
  const dropped: string[] = [];
  const session = new ClientSession(
    "client-1",
    (line) => written.push(line),
    () => undefined,
    () => undefined,
    (method) => dropped.push(method),
  );
  return { session, written, dropped };
}

/** A string that makes the frame `extra` bytes longer than the cap. */
function padFor(msg: (pad: string) => JsonRpcOutbound, extra: number): string {
  const base = Buffer.byteLength(JSON.stringify(msg("")), "utf8");
  return "x".repeat(IPC_MAX_LINE_BYTES - base + extra);
}

const reply = (pad: string): JsonRpcOutbound => ({ jsonrpc: "2.0", id: 7, result: { text: pad } });

describe("ClientSession keeps every frame within the wire limit", () => {
  test("a reply of exactly the limit is sent as is", () => {
    const { session, written } = makeSession();
    session.writeOutbound(reply(padFor(reply, 0)));
    expect(written).toHaveLength(1);
    expect(Buffer.byteLength(written[0] ?? "", "utf8")).toBe(IPC_MAX_LINE_BYTES + 1); // + the LF
  });

  test("a reply one byte over is replaced by an error for the same id", () => {
    const { session, written } = makeSession();
    session.writeOutbound(reply(padFor(reply, 1)));
    expect(written).toHaveLength(1);
    const sent = JSON.parse(written[0] ?? "null") as {
      id: unknown;
      result?: unknown;
      error: { code: number; message: string; data: Record<string, unknown> };
    };
    expect(sent.id).toBe(7);
    expect(sent.result).toBeUndefined();
    expect(sent.error.code).toBe(-32603);
    expect(sent.error.data).toEqual({
      code: "ERR_REPLY_TOO_LARGE",
      bytes: IPC_MAX_LINE_BYTES + 1,
      limit: IPC_MAX_LINE_BYTES,
    });
    expect(sent.error.message).toStartWith("ERR_REPLY_TOO_LARGE: ");
  });

  test("multi-byte text is measured in UTF-8 octets, not characters", () => {
    const { session, written } = makeSession();
    // Half the limit in characters, but each is three octets.
    session.writeOutbound(reply("€".repeat(IPC_MAX_LINE_BYTES / 2)));
    expect(JSON.parse(written[0] ?? "null")).toHaveProperty("error");
  });

  test("an oversized error reply is replaced too", () => {
    const { session, written } = makeSession();
    const big = (pad: string): JsonRpcOutbound => ({
      jsonrpc: "2.0",
      id: "a",
      error: { code: -32602, message: pad },
    });
    session.writeOutbound(big(padFor(big, 10)));
    const sent = JSON.parse(written[0] ?? "null") as { id: unknown; error: { data: unknown } };
    expect(sent.id).toBe("a");
    expect(sent.error.data).toMatchObject({ code: "ERR_REPLY_TOO_LARGE" });
  });

  test("an oversized notification is not sent, and its method is reported", () => {
    const { session, written, dropped } = makeSession();
    const note = (pad: string): JsonRpcOutbound => ({
      jsonrpc: "2.0",
      method: "agent.chunk",
      params: { text: pad },
    });
    session.writeNotification(note(padFor(note, 1)) as never);
    expect(written).toEqual([]);
    expect(dropped).toEqual(["agent.chunk"]);
  });
});

describe("a request refused for its over-long id is answered by that id", () => {
  const refusalFor = async (id: string) => {
    const { session, written } = makeSession();
    session.push(
      new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", method: "m", id })}\n`),
    );
    await new Promise((r) => setTimeout(r, 0));
    return {
      reply: JSON.parse(written[0] ?? "{}") as Record<string, unknown>,
      raw: written[0] ?? "",
    };
  };

  test("an id over MAX_ID_BYTES gets -32600 (Invalid Request) carrying that same id", async () => {
    const id = "a".repeat(MAX_ID_BYTES * 4);
    const { reply } = await refusalFor(id);
    expect(reply["id"]).toBe(id);
    expect(reply["error"]).toMatchObject({ code: -32600 });
  });

  test("an id too long to echo within the frame limit is answered with a null id, never an oversized frame", async () => {
    const id = "a".repeat(IPC_MAX_LINE_BYTES - 100);
    const { reply, raw } = await refusalFor(id);
    expect(Buffer.byteLength(raw.trimEnd(), "utf8")).toBeLessThanOrEqual(IPC_MAX_LINE_BYTES);
    expect(reply["id"]).toBeNull();
    expect(reply["error"]).toMatchObject({ code: -32600 });
  });
});
