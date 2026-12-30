/**
 * guard-masking.test.ts
 *
 * I67 end to end through the real IPC server: the connection's own `session.declareKind` decides whether a
 * frame leaves with customer identifiers. Two connections open at once, one `cli` and one `mcp`, ask the same
 * method; a third never declares. A broadcast reaches all of them. Driven over the real transport (a unix
 * socket on POSIX, a named pipe on Windows) by `LineClient`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  bootMaskingServer,
  CUSTOMER_EMAIL,
  CUSTOMER_PHONE,
  cleanUpMaskingServers,
  declared,
  EMAIL_STAND_IN,
  rpc,
} from "../testing/guard-masking.test-helpers.ts";
import type { LineClient } from "../testing/server-connections.test-helpers.ts";

afterEach(cleanUpMaskingServers);

const contactOf = (reply: Record<string, unknown>): unknown =>
  (reply["result"] as { contact?: unknown } | undefined)?.contact;

describe("customer-data masking at the IPC write boundary (I67)", () => {
  test("concurrent cli and mcp connections: cli gets the email, mcp gets the stand-in", async () => {
    const { path } = await bootMaskingServer();
    const [cli, mcp] = await Promise.all([declared(path, "cli"), declared(path, "mcp")]);
    const [toCli, toMcp] = await Promise.all([
      rpc(cli, "gateway.ping", {}),
      rpc(mcp, "gateway.ping", {}),
    ]);
    expect(contactOf(toCli)).toBe(CUSTOMER_EMAIL);
    expect(contactOf(toMcp)).toBe(EMAIL_STAND_IN);
  });

  test("ui and editor are owner kinds and are served as is", async () => {
    const { path } = await bootMaskingServer();
    for (const kind of ["ui", "editor"]) {
      const client = await declared(path, kind);
      expect(contactOf(await rpc(client, "gateway.ping", {}))).toBe(CUSTOMER_EMAIL);
    }
  });

  test("an undeclared connection is masked from its first reply", async () => {
    const { path } = await bootMaskingServer();
    const undeclared = await declared(path, undefined);
    expect(contactOf(await rpc(undeclared, "gateway.ping", {}))).toBe(EMAIL_STAND_IN);
  });

  test("a broadcast notification is masked only for the mcp connection", async () => {
    const { path, server } = await bootMaskingServer();
    const cli = await declared(path, "cli");
    const mcp = await declared(path, "mcp");
    server.broadcast("guard.test", { to: CUSTOMER_EMAIL });
    const isNote = (m: Record<string, unknown>): boolean => m["method"] === "guard.test";
    expect((await cli.next(isNote))["params"]).toEqual({ to: CUSTOMER_EMAIL });
    expect((await mcp.next(isNote))["params"]).toEqual({ to: EMAIL_STAND_IN });
  });

  // An mcp connection reaches neither an unknown method nor a model turn (I63), so these use the other masked kind.
  test("an error reply to an undeclared connection is masked too", async () => {
    const { path } = await bootMaskingServer();
    const undeclared = await declared(path, undefined);
    const reply = await rpc(undeclared, `missing ${CUSTOMER_EMAIL}`, {});
    expect(reply["error"]).toEqual({
      code: -32601,
      message: `Method not found: missing ${EMAIL_STAND_IN}`,
    });
  });

  // Ruling F-1: a value split across streamed tokens is held until a line break or the stream's end.
  const TOKENS = [
    "Write to ja",
    "ne@cu",
    "st.com or call +1 41",
    "5 555 ",
    "0100 today.\nNext ",
    "line",
  ];
  const STREAMED = `Write to ${CUSTOMER_EMAIL} or call ${CUSTOMER_PHONE} today.\nNext line`;

  async function streamTexts(client: LineClient, method: string): Promise<string[]> {
    const isToken = (m: Record<string, unknown>): boolean => m["method"] === method;
    return client.seen(isToken).map((m) => String((m["params"] as { text: unknown }).text));
  }

  test("engine.askStream: an email and a phone split across tokens reach an undeclared connection masked, cli as sent", async () => {
    const { path, server } = await bootMaskingServer();
    server.setAgentInvokeHandler(async (ctx) => {
      for (const t of TOKENS) ctx.sendChunk(t);
      return { reply: STREAMED };
    });
    for (const [kind, expected] of [
      [undefined, ["Write to <customer-email-1> or call <customer-phone-1> today.\n", "Next line"]],
      ["cli", TOKENS],
    ] as const) {
      const client = await declared(path, kind);
      await rpc(client, "engine.askStream", { input: "hi" });
      await client.next((m) => m["method"] === "engine.streamDone");
      const texts = await streamTexts(client, "engine.streamToken");
      expect(texts).toEqual([...expected]);
      if (kind === undefined) {
        expect(texts.join("")).not.toContain("415");
        expect(texts.join("")).not.toContain("cust.com");
      }
    }
  });

  test("agent.invoke with stream: agent.chunk frames to an undeclared connection are masked, and all come before the reply", async () => {
    const { path, server } = await bootMaskingServer();
    server.setAgentInvokeHandler(async (ctx) => {
      for (const t of TOKENS) ctx.sendChunk(t);
      return { reply: STREAMED };
    });
    const undeclared = await declared(path, undefined);
    const reply = await rpc(undeclared, "agent.invoke", {
      input: "hi",
      stream: true,
      streamId: "s1",
    });
    expect(await streamTexts(undeclared, "agent.chunk")).toEqual([
      "Write to <customer-email-1> or call <customer-phone-1> today.\n",
      "Next line",
    ]);
    expect((reply["result"] as { reply: string }).reply).toBe(
      "Write to <customer-email-1> or call <customer-phone-1> today.\nNext line",
    );
  });
});
