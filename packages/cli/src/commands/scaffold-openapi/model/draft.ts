/** Turns each candidate into a drafted tool, or records why it was skipped. */

import { toolName } from "../names.ts";
import { OpenApiModelError, own } from "../refs.ts";
import { bodyShape, buildInputSchema, describeOperation } from "./body.ts";
import type { Candidate, Skipped } from "./candidates.ts";
import { type Context, SkipOperation } from "./context.ts";
import { assertPathParamsDeclared, assignArgs, collectParams, keepParams } from "./params.ts";
import { assertNoDotSegments, assertNoRewrittenChars } from "./paths.ts";
import { pickScheme, type SchemeTable } from "./security.ts";
import { firstUsableServer, hasServers, type UsableServer } from "./servers.ts";
import type { OperationDef } from "./types.ts";

export const NO_SERVER_MESSAGE = "the document names no https server the extension could call";

interface Draft {
  readonly baseName: string;
  readonly host: string;
  readonly scheme: string | null;
  readonly def: Omit<OperationDef, "tool" | "credential">;
}

export function assertOperationCount(count: number, max: number): void {
  if (count > max) {
    throw new OpenApiModelError(
      `the document has ${count} operations, more than the cap of ${max}; raise it with --max-operations <n>`,
    );
  }
}

/** The operation's own servers, else its path item's, else the document's. */
function chooseServer(
  c: Candidate,
  docServer: UsableServer | undefined,
  ctx: Context,
): UsableServer {
  for (const [list, what] of [
    [own(c.op, "servers"), "its"],
    [own(c.pathItem, "servers"), "its path's"],
  ] as const) {
    if (!hasServers(list)) continue;
    const server = firstUsableServer(list, ctx);
    if (server === undefined)
      throw new SkipOperation(`none of ${what} servers is a usable https server`);
    return server;
  }
  if (docServer === undefined) throw new SkipOperation("no usable https server");
  return docServer;
}

function draftOperation(
  c: Candidate,
  docServer: UsableServer | undefined,
  schemes: SchemeTable,
  ctx: Context,
): Draft {
  assertNoRewrittenChars(c.path);
  assertNoDotSegments(c.path);
  const server = chooseServer(c, docServer, ctx);
  const scheme = pickScheme(c, ctx, schemes);
  const collected = collectParams(c.pathItem, c.op, c.label, ctx);
  assertPathParamsDeclared(c.path, collected);
  const chosen = scheme === null ? undefined : schemes.supported.get(scheme);
  const raw = keepParams(collected, c, chosen, ctx);
  const body = bodyShape(c.op, c.label, ctx);
  const params = assignArgs(raw, body.body === "json");
  return {
    baseName: toolName(c.op, c.method, c.path),
    host: server.host,
    scheme,
    def: {
      method: c.method.toUpperCase(),
      path: c.path,
      server: server.url,
      params,
      body: body.body,
      bodyRequired: body.required,
      inputSchema: buildInputSchema(params, raw, body),
      description: describeOperation(c.op, c.label),
    },
  };
}

/**
 * Drops what a skipped operation warned about, so it leaves only its skip reason. (Its warnings
 * were all new: `warn` records a message once, so each dropped one is forgotten too.)
 */
function discardWarningsSince(ctx: Context, mark: { warnings: number; cuts: number }): void {
  for (const message of ctx.warnings.splice(mark.warnings)) ctx.seenWarnings.delete(message);
  ctx.cuts = mark.cuts;
}

export function draftAll(
  candidates: readonly Candidate[],
  docServer: UsableServer | undefined,
  schemes: SchemeTable,
  ctx: Context,
  skipped: Skipped[],
): Draft[] {
  const drafts: Draft[] = [];
  for (const c of candidates) {
    const mark = { warnings: ctx.warnings.length, cuts: ctx.cuts };
    try {
      drafts.push(draftOperation(c, docServer, schemes, ctx));
    } catch (e) {
      if (!(e instanceof SkipOperation)) throw e;
      discardWarningsSince(ctx, mark);
      skipped.push({ operation: c.label, reason: e.message });
    }
  }
  return drafts;
}

export function assertSomethingGenerated(
  drafts: readonly Draft[],
  total: number,
  ctx: Context,
): void {
  if (drafts.length > 0) return;
  if (!ctx.sawUsableServer) throw new OpenApiModelError(NO_SERVER_MESSAGE);
  throw new OpenApiModelError(
    total === 0
      ? "the document has no operations"
      : `none of the document's ${total} operations could be generated`,
  );
}
