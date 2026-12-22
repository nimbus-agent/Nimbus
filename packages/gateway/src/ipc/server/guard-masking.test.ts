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
  cleanUpMaskingServers,
  declared,
  EMAIL_STAND_IN,
  rpc,
} from "../testing/guard-masking.test-helpers.ts";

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

  test("an error reply to an mcp connection is masked too", async () => {
    const { path } = await bootMaskingServer();
    const mcp = await declared(path, "mcp");
    const reply = await rpc(mcp, `missing ${CUSTOMER_EMAIL}`, {});
    expect(reply["error"]).toEqual({
      code: -32601,
      message: `Method not found: missing ${EMAIL_STAND_IN}`,
    });
  });
});
