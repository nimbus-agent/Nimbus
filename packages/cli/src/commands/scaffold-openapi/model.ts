/**
 * The pure model behind `nimbus scaffold extension --from-openapi`: an UNTRUSTED, parsed OpenAPI 3
 * document → the operation table, network hosts, credentials and the list of what was skipped.
 * No I/O. Every map keyed by document text is a `Map` or a null-prototype object, and every read
 * of a document object goes through `own()` so nothing is taken from a prototype chain.
 */

import { collectCandidates, type Skipped } from "./model/candidates.ts";
import { type Context, MAX_DOCUMENT_NODES, summariseCuts } from "./model/context.ts";
import { assertOperationCount, assertSomethingGenerated, draftAll } from "./model/draft.ts";
import { assignCredentials, buildSchemeTable } from "./model/security.ts";
import { firstUsableServer } from "./model/servers.ts";
import type { OperationModel } from "./model/types.ts";
import { compareCodeUnits, uniqueNames } from "./names.ts";
import { OpenApiModelError, own } from "./refs.ts";

export { MAX_DESCRIPTION_CHARS } from "./model/body.ts";
export { MAX_CUT_WARNINGS, MAX_DOCUMENT_NODES } from "./model/context.ts";
export { NO_SERVER_MESSAGE } from "./model/draft.ts";
export type { CredentialUse, OperationDef, OperationModel, ParamDef } from "./model/types.ts";

export { OpenApiModelError } from "./refs.ts";
/** The shortest tool-name budget the scaffold accepts (room for a name and a `_N` suffix). */
export const MIN_TOOL_NAME_CAP = 8;

// ---------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------

function assertMaxOperations(n: number): void {
  if (!Number.isInteger(n) || n < 1) {
    throw new OpenApiModelError(`--max-operations must be a positive integer, got ${n}`);
  }
}

function toolNameCap(serviceId: string): number {
  const cap = 64 - serviceId.length - 2;
  if (cap < MIN_TOOL_NAME_CAP) {
    throw new OpenApiModelError(
      `the service id ${serviceId} leaves ${cap} characters for tool names; choose a shorter extension name`,
    );
  }
  return cap;
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

export function buildOperationModel(
  doc: Record<string, unknown>,
  opts: { serviceId: string; maxOperations: number },
): OperationModel {
  assertMaxOperations(opts.maxOperations);
  const cap = toolNameCap(opts.serviceId);
  const ctx: Context = {
    doc,
    warnings: [],
    seenWarnings: new Set(),
    budget: { used: 0, limit: MAX_DOCUMENT_NODES },
    sawUsableServer: false,
    cuts: 0,
  };
  const skipped: Skipped[] = [];

  const schemes = buildSchemeTable(ctx);
  const docServer = firstUsableServer(own(doc, "servers"), ctx);
  const candidates = collectCandidates(ctx, skipped);
  assertOperationCount(candidates.length, opts.maxOperations);
  const drafts = draftAll(candidates, docServer, schemes, ctx, skipped);
  assertSomethingGenerated(drafts, candidates.length, ctx);
  summariseCuts(ctx);
  const used = new Set(drafts.flatMap((d) => (d.scheme === null ? [] : [d.scheme])));
  const assigned = assignCredentials(schemes, used);

  const names = uniqueNames(
    drafts.map((d) => d.baseName),
    cap,
  );
  return {
    hosts: [...new Set(drafts.map((d) => d.host))].sort(compareCodeUnits),
    operations: drafts.map((d, i) => ({
      tool: names.names[i] as string,
      ...d.def,
      credential: d.scheme === null ? null : (assigned.uses.get(d.scheme) ?? null),
    })),
    credentials: assigned.credentials,
    skipped,
    unsupportedSchemes: schemes.unsupported,
    warnings: ctx.warnings,
    cutNames: names.cut,
  };
}
