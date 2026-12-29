/**
 * What a command says when `gateway.json` is there and nothing listens on its socket: the gateway crashed,
 * was killed, or the computer lost power. Real sockets, no mock.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GatewayNotRunningError, noListenerError } from "../gateway-not-running.ts";
import { ProvingIpcClient } from "./proving-ipc-client-impl.ts";

const dir = mkdtempSync(join(tmpdir(), "nl-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const deadSocket =
  process.platform === "win32"
    ? `\\\\.\\pipe\\nimbus-no-listener-${String(process.pid)}`
    : join(dir, "gone.sock");

function codeError(code: string): Error {
  return Object.assign(new Error(`connect ${code} /x.sock`), { code });
}

describe("a socket nobody listens on", () => {
  test("connect() says that the gateway is not running and how to start it", async () => {
    const client = new ProvingIpcClient(deadSocket);
    const error: unknown = await client.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    await client.disconnect().catch(() => {});
    expect(error).toBeInstanceOf(GatewayNotRunningError);
    const { message, cause } = error as Error;
    expect(message.split("\n")[0]).toBe("Gateway is not running. Start with: nimbus start");
    expect(message).toContain(deadSocket);
    expect(message).not.toContain("ENOENT");
    expect(cause).toBeInstanceOf(Error);
  });
});

describe("noListenerError", () => {
  test.each(["ENOENT", "ECONNREFUSED"])("%s means that nothing listens", (code) => {
    const e = noListenerError(codeError(code), "/x.sock", false);
    expect(e).toBeInstanceOf(GatewayNotRunningError);
    expect(e?.message).toContain("Nothing is listening on /x.sock");
  });

  test("names the demo command for a demo root", () => {
    expect(noListenerError(codeError("ENOENT"), "/x.sock", true)?.message).toContain(
      "nimbus --demo start",
    );
  });

  test.each([codeError("EACCES"), new Error("connect ENOENT"), "ENOENT", undefined])(
    "any other failure is left as it is (%p)",
    (e) => {
      expect(noListenerError(e, "/x.sock", false)).toBeUndefined();
    },
  );
});
