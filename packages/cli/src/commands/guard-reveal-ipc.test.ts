import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  clearFixture,
  FAKE_SOCKET_PATH,
  fakePath,
  type RecordedClientConstruction,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";

const { runGuard } = await import("./guard.ts");

/**
 * `nimbus guard reveal` through the REAL `withGatewayIpc` (only the transport and the gateway-state read are
 * faked by `cli-mocks.ts`): the connection carries the interactive budget and exactly ONE `consent.request`
 * handler, the person-only one, which ignores `NIMBUS_SCRIPT_CONSENT_SOURCE`.
 */
describe("guard reveal's connection", () => {
  let savedExit: typeof process.exitCode;
  let savedScript: string | undefined;
  let savedTty: { stdin: boolean | undefined; stdout: boolean | undefined };
  const writeErr = process.stderr.write.bind(process.stderr);
  /** The consent handler reads the real streams' `isTTY` when it registers, not `runGuard`'s `tty` option. */
  const setTty = (stdin: boolean | undefined, stdout: boolean | undefined): void => {
    (process.stdin as { isTTY?: boolean | undefined }).isTTY = stdin;
    (process.stdout as { isTTY?: boolean | undefined }).isTTY = stdout;
  };

  beforeEach(() => {
    savedExit = process.exitCode;
    process.exitCode = 0;
    savedTty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
    // No terminal, whatever runs the suite: the person-only handler then declines as `auto`.
    setTty(false, false);
    savedScript = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    // A scripted source that does not exist: the default (`prompt`) choice would throw on it at connect,
    // and a script handler would answer the prompt. The person-only choice ignores it.
    process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = join(
      fakePath("guard"),
      "no-such-decisions.jsonl",
    );
    process.stderr.write = (() => true) as typeof process.stderr.write;
  });
  afterEach(() => {
    process.stderr.write = writeErr;
    setTty(savedTty.stdin, savedTty.stdout);
    if (savedScript === undefined) delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    else process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = savedScript;
    // Bun ignores `process.exitCode = undefined`, so an unset code is restored as 0.
    process.exitCode = savedExit ?? 0;
    clearFixture();
  });

  function wire() {
    const handlers: Array<(p: unknown) => unknown> = [];
    const responses: unknown[] = [];
    const constructions: RecordedClientConstruction[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 1 },
      clientConstructions: constructions,
      ipcClient: {
        connect: async () => {},
        disconnect: async () => {},
        onNotification: (event: string, handler: (p: unknown) => unknown) => {
          if (event === "consent.request") handlers.push(handler);
        },
        call: async (method: string, params: unknown) => {
          if (method === "consent.respond") {
            responses.push(params);
            return {};
          }
          if (method === "guard.reveal") {
            // The gateway's typed prompt arrives while the reveal call is open.
            await Promise.all(
              handlers.map((h) =>
                h({ requestId: "r1", prompt: "guard.reveal", confirmText: "reveal to agents" }),
              ),
            );
            return { revealed: false, itemId: "zendesk:1", reason: "declined" };
          }
          return {};
        },
      },
    });
    return { handlers, responses, constructions };
  }

  test("one person-only consent handler and the interactive request budget", async () => {
    const w = wire();
    const out: string[] = [];
    await runGuard(["reveal", "zendesk:1"], {
      io: { out: (s) => out.push(s), err: (s) => out.push(s) },
      tty: { stdin: true, stdout: true },
    });
    expect(w.constructions.map((c) => c.opts?.requestTimeoutMs)).toEqual([
      INTERACTIVE_RPC_TIMEOUT_MS,
    ]);
    expect(w.handlers).toHaveLength(1);
    // The streams report no terminal (`beforeEach`), so the person-only handler declines (`auto`) and the script
    // source is never read: exactly one answer.
    expect(w.responses).toEqual([{ requestId: "r1", approved: false, answerSource: "auto" }]);
    expect(out.join("")).toContain("reveal declined; nothing was revealed");
    expect(process.exitCode).toBe(1);
  });

  test("status keeps the default connection (no interactive budget)", async () => {
    const w = wire();
    delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    await runGuard(["status"], { io: { out: () => {}, err: () => {} } });
    expect(w.constructions.map((c) => c.opts?.requestTimeoutMs)).toEqual([undefined]);
  });
});
