/**
 * I63, session transcripts (Phase 8.5): `engine.getSessionTranscript` returns a session's chat text verbatim from
 * the audit log, so it is served to the owner read kinds (`cli`, `ui`, `editor`) and refused to every other kind,
 * an undeclared connection included, before the params are read and before any query. The method is also on the
 * LAN refusal list. End-to-end coverage over the real transport is `ipc/server/transcript-kind.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { requireTranscriptReader } from "../ipc/engine-get-session-transcript.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { RpcMethodError } from "../ipc/server/rpc-error.ts";

const SERVED: readonly ClientKind[] = ["cli", "ui", "editor"];
const REFUSED: readonly ClientKind[] = ["unknown", "mcp", "http", "chatops", "fleet", "push"];

function refusal(kind: ClientKind): RpcMethodError | undefined {
  try {
    requireTranscriptReader(kind);
    return undefined;
  } catch (e) {
    if (e instanceof RpcMethodError) return e;
    throw e;
  }
}

describe("I63 engine.getSessionTranscript", () => {
  test("the owner read kinds pass the gate", () => {
    for (const kind of SERVED) expect(refusal(kind)).toBeUndefined();
  });

  test("every other kind, unknown included, is refused with -32000 ERR_TRANSCRIPT_FORBIDDEN_CLIENT", () => {
    for (const kind of REFUSED) {
      const err = refusal(kind);
      expect(err?.rpcCode).toBe(-32000);
      expect(err?.message.startsWith("ERR_TRANSCRIPT_FORBIDDEN_CLIENT: ")).toBe(true);
    }
  });

  test("the served and refused lists cover every ClientKind", () => {
    const all: Record<ClientKind, true> = {
      cli: true,
      mcp: true,
      ui: true,
      editor: true,
      http: true,
      chatops: true,
      fleet: true,
      push: true,
      unknown: true,
    };
    expect<string[]>([...SERVED, ...REFUSED].toSorted()).toEqual(Object.keys(all).toSorted());
  });

  test("the kind check is the handler's first statement, before the local-index check", () => {
    const src = readFileSync(join(import.meta.dir, "..", "ipc", "server", "server.ts"), "utf8");
    const start = src.indexOf("async function rpcGetSessionTranscript(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(src.indexOf("{", src.indexOf("): Promise<unknown>", start)) + 1);
    const firstStatement = body
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("//"));
    expect(firstStatement).toBe("requireTranscriptReader(ctx.getClientKind(clientId));");
  });

  test("a LAN peer is refused the method", () => {
    expect(() =>
      checkLanMethodAllowed("engine.getSessionTranscript", { peerId: "p1", writeAllowed: true }),
    ).toThrow();
  });
});
