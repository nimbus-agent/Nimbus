/** A prompt over a real IPC server: which connections see it, and which of them can answer it (I63). */
import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { LineClient } from "./server-connections.test-helpers.ts";

/** An address for a test's own server. The folder of a socket file is added to `dirs`, to be removed. */
export function ownListenPath(dirs: string[]): string {
  if (platform() === "win32") return String.raw`\\.\pipe\nimbus-owner-prompts-` + randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "nimbus-owner-prompts-"));
  dirs.push(dir);
  return join(dir, "s.sock");
}

export async function rpc(client: LineClient, method: string, params: unknown) {
  const id = randomUUID();
  client.send({ jsonrpc: "2.0", id, method, params });
  return await client.next((m) => m["id"] === id);
}

/** A connection that declared `kind`; `undefined` leaves it undeclared. */
export async function connectAs(path: string, kind: string | undefined): Promise<LineClient> {
  const c = await LineClient.connect(path);
  if (kind !== undefined) await rpc(c, "session.declareKind", { kind });
  return c;
}

export interface OwnerPrompt {
  /** The method the prompt is sent under, and the one that answers it. */
  readonly request: string;
  readonly respond: string;
  /** The code every connection but the owner's gets for an answer. */
  readonly refusal: string;
  /** What an answer carries besides the id and the decision. */
  readonly more?: Record<string, unknown>;
  /** Raises the prompt; a yes resolves it to `approved`. */
  readonly raise: () => Promise<unknown>;
}

/** The terminal and the desktop app see the prompt and can answer it. Nobody else can do either. */
export async function expectOnlyTheOwnerAnswers(path: string, prompt: OwnerPrompt): Promise<void> {
  const { request, respond, refusal, more, raise } = prompt;
  const isPrompt = (m: Record<string, unknown>) => m["method"] === request;
  const cli = await connectAs(path, "cli");
  const ui = await connectAs(path, "ui");
  const others = {
    editor: await connectAs(path, "editor"),
    mcp: await connectAs(path, "mcp"),
    undeclared: await connectAs(path, undefined),
  };

  const verdict = raise();
  const shown = await cli.next(isPrompt);
  expect(await ui.next(isPrompt)).toEqual(shown);
  const { requestId } = shown["params"] as { requestId: string };
  const yes = (client: LineClient) => rpc(client, respond, { ...more, requestId, approved: true });

  for (const [kind, client] of Object.entries(others)) {
    // Even with the id in hand, the answer is refused and the prompt stays open.
    const error = (await yes(client))["error"] as { code: number; message: string } | undefined;
    expect(error?.code, kind).toBe(-32000);
    expect(error?.message, kind).toStartWith(
      `${kind === "mcp" ? "ERR_MCP_FORBIDDEN_METHOD" : refusal}: `,
    );
    // The refused reply came after the prompt was sent, so a prompt sent here would have arrived.
    expect(client.seen(isPrompt), kind).toEqual([]);
  }

  expect((await yes(ui))["result"]).toMatchObject({ matched: true });
  expect(await verdict).toBe("approved");
  // Settled: a second answer finds nothing.
  expect((await yes(cli))["result"]).toMatchObject({ matched: false });
}
