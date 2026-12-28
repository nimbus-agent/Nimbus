import { resolve } from "node:path";
import { confirm } from "@clack/prompts";
import { isExplicitApproval, stringArrayOrEmpty } from "../lib/approval-broadcast.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";

/**
 * `nimbus share create` and `nimbus share forward` answer their own approval (I27, 2026-12-22).
 *
 * The Gateway sends a share's `share.approvalRequest` to the connection that raised it (a forward,
 * which no connection raises, to every `cli` connection), so the command that raised it shows the
 * prompt in its own terminal and answers it. Everything in the request crossed a process boundary
 * and is shown to the owner, so every field is checked and every control or format character is
 * removed before it reaches the terminal.
 */

export type ShareSinkArg =
  | { readonly type: "file"; readonly path?: string }
  | { readonly type: "http" }
  | { readonly type: "peer"; readonly peerId: string };

export interface ShareCreateArgs {
  readonly sessionId: string;
  readonly sink: ShareSinkArg;
  readonly expiresMs: number | null;
  readonly redact: readonly string[];
  readonly asRecipe: boolean;
}

const PREVIEW_LIMIT = 2000;

/** Removes control characters (except newline and tab) and format characters such as bidi overrides. */
function clean(s: string): string {
  return s.replaceAll(/[^\P{Cc}\n\t]|\p{Cf}/gu, "");
}

/** A one-line field: also no newline or tab, so it cannot add or fake a line of the prompt. */
function cleanLine(s: string): string {
  return clean(s).replaceAll(/[\n\t]/g, " ");
}

function previewText(preview: unknown): string {
  let text: string;
  if (typeof preview === "string") text = preview;
  else {
    try {
      text = JSON.stringify(preview, null, 2) ?? "";
    } catch {
      text = "";
    }
  }
  text = clean(text);
  return text.length > PREVIEW_LIMIT
    ? `${text.slice(0, PREVIEW_LIMIT)}\n… (preview cut at 2,000 characters)`
    : text;
}

export type RenderedShareApproval =
  | {
      readonly ok: true;
      readonly text: string;
      readonly requestId: string;
      readonly sessionId: string;
      readonly kind: string;
      readonly contentHash: string | null;
      readonly destination: string | null;
    }
  | { readonly ok: false };

/** Where the prompt says the share goes: the named destination, or what this sink does instead. */
function destinationLine(destination: unknown, sinkName: string): string {
  if (typeof destination === "string") return cleanLine(destination);
  if (sinkName === "file") return "no file is written (the share is stored on this machine)";
  return "unknown";
}

/** Checks a `share.approvalRequest` and renders the prompt the owner is shown. */
export function renderShareApproval(params: unknown): RenderedShareApproval {
  if (typeof params !== "object" || params === null) return { ok: false };
  const p = params as Record<string, unknown>;
  const { requestId, sessionId, kind, sink, destination, contentHash } = p;
  if (typeof requestId !== "string" || requestId === "") return { ok: false };
  if (typeof kind !== "string" || typeof sessionId !== "string") return { ok: false };
  if (destination !== undefined && destination !== null && typeof destination !== "string") {
    return { ok: false };
  }
  const forward = kind === "forward";
  if (forward ? typeof contentHash !== "string" || contentHash === "" : sessionId === "") {
    return { ok: false };
  }
  const sinkName = typeof sink === "string" ? cleanLine(sink) : "unknown";
  const categories = stringArrayOrEmpty(p["redactionSet"]).map(cleanLine);
  const head = forward
    ? `Forward share ${cleanLine(String(contentHash))} to another Nimbus?`
    : `Share this ${cleanLine(kind)} from session ${cleanLine(sessionId)}?`;
  const text = [
    head,
    `  Destination (${sinkName}): ${destinationLine(destination, sinkName)}`,
    `  Redacted: ${categories.length === 0 ? "nothing" : categories.join(", ")}`,
    "  Preview:",
    previewText(p["preview"]),
  ].join("\n");
  return {
    ok: true,
    text,
    requestId: cleanLine(requestId),
    sessionId,
    kind,
    contentHash: forward ? String(contentHash) : null,
    destination: typeof destination === "string" ? destination : null,
  };
}

/** The slice of the IPC client these commands use. Narrow so a test can supply one. */
export interface ShareInteractiveClient {
  call(method: string, params: unknown): Promise<unknown>;
  onNotification(method: string, handler: (params: unknown) => unknown): void;
}

export interface ShareInteractiveDeps {
  readonly runWithClient: <T>(fn: (c: ShareInteractiveClient) => Promise<T>) => Promise<T>;
  /** Shows the prompt; `signal` closes it when the call it belongs to has already settled. */
  readonly ask: (message: string, signal: AbortSignal) => Promise<unknown>;
  readonly sink: { readonly out: (s: string) => void; readonly err: (s: string) => void };
  readonly setExitCode: (code: number) => void;
  readonly isTty: () => boolean;
}

export const shareInteractiveDeps: ShareInteractiveDeps = {
  // The call stays pending while the owner reads the prompt, so it needs the interactive budget.
  runWithClient: (fn) =>
    withGatewayIpc(fn, undefined, { requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS }),
  ask: (message, signal) => confirm({ message, signal }),
  sink: { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) },
  setExitCode: (c) => {
    process.exitCode = c;
  },
  isTty: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
};

/**
 * Declares the connection as the CLI, then makes `raise`'s call while answering the requests
 * `matches` accepts: one prompt at a time, and none once the call has settled.
 */
async function raiseAndAnswer<T>(
  deps: ShareInteractiveDeps,
  matches: (r: Extract<RenderedShareApproval, { ok: true }>) => boolean,
  raise: (c: ShareInteractiveClient) => Promise<T>,
): Promise<T> {
  return await deps.runWithClient(async (c) => {
    await declareCliClientKind({
      call: async <R>(m: string, p?: unknown) => (await c.call(m, p)) as R,
    });
    const done = new AbortController();
    let queue: Promise<void> = Promise.resolve();
    c.onNotification("share.approvalRequest", (params) => {
      const r = renderShareApproval(params);
      if (!r.ok || !matches(r)) return;
      if (!deps.isTty()) {
        deps.sink.err(
          `A share is waiting for your approval and this is not a terminal; approve it with: nimbus share approve ${r.requestId}\n`,
        );
        return;
      }
      queue = queue
        .then(async () => {
          if (done.signal.aborted) return;
          const answer = await deps.ask(r.text, done.signal);
          if (done.signal.aborted) return;
          await c.call("share.approvalRespond", {
            requestId: r.requestId,
            approved: isExplicitApproval(answer),
          });
        })
        .catch(() => {
          // A failed answer leaves the request to time out, which the Gateway treats as a denial.
        });
      return queue;
    });
    try {
      return await raise(c);
    } finally {
      done.abort();
    }
  });
}

/** `nimbus share create`, answering its own approval. `--out` is resolved against this directory. */
export async function runShareCreateInteractive(
  deps: ShareInteractiveDeps,
  a: ShareCreateArgs,
): Promise<void> {
  const kind = a.asRecipe ? "recipe" : "transcript";
  const sink =
    a.sink.type === "file" && a.sink.path !== undefined
      ? { type: "file" as const, path: resolve(a.sink.path) }
      : a.sink;
  const r = (await raiseAndAnswer(
    deps,
    (req) => req.kind === kind && req.sessionId === a.sessionId,
    (c) =>
      c.call("share.create", {
        sessionId: a.sessionId,
        kind,
        sink,
        expiresMs: a.expiresMs,
        redact: a.redact,
      }),
  )) as { status: string; contentHash?: string; delivered?: boolean };
  if (r.status !== "ok") {
    deps.sink.out(`Share ${r.status}\n`);
    deps.setExitCode(1);
    return;
  }
  const hash = r.contentHash ?? "(no content hash)";
  if (sink.type === "peer" && r.delivered !== true) {
    // The share is signed and stored by then, so the owner can send it again without a new one.
    deps.sink.out(`Not delivered: ${hash}\n`);
    deps.sink.err(
      `${sink.peerId} is not paired or could not be reached. The share is stored on this machine; once the peer is paired and running, send it with: nimbus share forward ${hash} --to-peer ${sink.peerId}\n`,
    );
    deps.setExitCode(1);
    return;
  }
  deps.sink.out(`Shared: ${hash}\n`);
}

/** `nimbus share forward`, answering the approval for its own share. */
export async function runShareForwardInteractive(
  deps: ShareInteractiveDeps,
  contentHash: string,
  peerId: string,
): Promise<void> {
  const r = (await raiseAndAnswer(
    deps,
    // The share AND the recipient: a forward of the same share elsewhere is not this command's request.
    (req) =>
      req.kind === "forward" && req.contentHash === contentHash && req.destination === peerId,
    (c) => c.call("federation.shareForward", { contentHash, recipient: peerId }),
  )) as { status: string; delivered?: boolean };
  if (r.status === "rejected") {
    deps.sink.out(`rejected ${contentHash} (owner did not approve the forward)\n`);
    deps.setExitCode(1);
    return;
  }
  deps.sink.out(
    r.delivered === true
      ? `delivered ${contentHash}\n`
      : `queued ${contentHash} (no address for the recipient yet: it is sent when you run nimbus team pair with them)\n`,
  );
}
