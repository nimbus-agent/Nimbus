/** Every operation the document declares, before any of them is accepted or skipped. */

import { isRecord } from "../../../lib/json-object.ts";
import { type Obj, own } from "../refs.ts";
import type { Context } from "./context.ts";

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

// ---------------------------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------------------------

export interface Candidate {
  readonly method: (typeof METHODS)[number];
  readonly path: string;
  readonly pathItem: Obj;
  readonly op: Obj;
  readonly label: string;
}

export type Skipped = { operation: string; reason: string };

export function collectCandidates(ctx: Context, skipped: Skipped[]): Candidate[] {
  const paths = own(ctx.doc, "paths");
  if (!isRecord(paths)) return [];
  const out: Candidate[] = [];
  for (const path of Object.keys(paths)) {
    const pathItem = paths[path];
    if (!isRecord(pathItem)) continue;
    if (typeof own(pathItem, "$ref") === "string") {
      skipped.push({ operation: path, reason: "a path item $ref is not supported" });
      continue;
    }
    for (const method of METHODS) {
      const op = own(pathItem, method);
      if (isRecord(op))
        out.push({ method, path, pathItem, op, label: `${method.toUpperCase()} ${path}` });
    }
  }
  return out;
}
