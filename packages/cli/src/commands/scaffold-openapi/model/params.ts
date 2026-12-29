/** An operation's parameters: which the tool exposes, and under what argument names. */

import { isRecord } from "../../../lib/json-object.ts";
import { emptyObject, type Obj, own } from "../refs.ts";
import type { Candidate } from "./candidates.ts";
import { type Context, resolveIn, SkipOperation, warn } from "./context.ts";
import { headerDropReason } from "./headers.ts";
import type { SupportedScheme } from "./security.ts";
import type { ParamDef } from "./types.ts";

const PARAM_LOCATIONS: ReadonlySet<string> = new Set(["path", "query", "header", "cookie"]);

// ---------------------------------------------------------------------------------------------
// Parameters, body, input schema
// ---------------------------------------------------------------------------------------------

export interface RawParam {
  readonly name: string;
  readonly in: "path" | "query" | "header";
  readonly required: boolean;
  readonly schema: Obj;
}

function paramSchema(param: Obj): Obj {
  const schema = own(param, "schema");
  const base = isRecord(schema) ? schema : emptyObject();
  const description = own(param, "description");
  if (typeof description !== "string" || Object.hasOwn(base, "description")) return base;
  return Object.assign(emptyObject(), base, { description });
}

function toRawParam(param: unknown, label: string, ctx: Context): RawParam | undefined {
  const name = own(param, "name");
  const where = own(param, "in");
  if (typeof name !== "string" || name === "" || typeof where !== "string") {
    throw new SkipOperation("a parameter has no valid name or location");
  }
  if (!PARAM_LOCATIONS.has(where)) {
    throw new SkipOperation(`parameter ${name} has the unsupported location ${where}`);
  }
  if (name === "__proto__") {
    warn(ctx, `${label}: ${where} parameter __proto__ dropped (a bundled build cannot carry it)`);
    return undefined;
  }
  const required = where === "path" || own(param, "required") === true;
  if (where === "cookie") {
    if (required) throw new SkipOperation(`required cookie parameter ${name} is not supported`);
    warn(ctx, `${label}: cookie parameter ${name} ignored`);
    return undefined;
  }
  return {
    name,
    in: where as RawParam["in"],
    required,
    schema: paramSchema(param as Obj),
  };
}

/** Path-level parameters, then the operation's (an operation parameter replaces the same name+location). */
export function collectParams(pathItem: Obj, op: Obj, label: string, ctx: Context): RawParam[] {
  const byKey = new Map<string, RawParam>();
  for (const list of [own(pathItem, "parameters"), own(op, "parameters")]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const param = toRawParam(resolveIn(ctx, entry, label), label, ctx);
      if (param !== undefined) byKey.set(`${param.in}:${param.name}`, param);
    }
  }
  return [...byKey.values()];
}

function templateNames(path: string): Set<string> {
  return new Set([...path.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1] as string));
}

export function assertPathParamsDeclared(path: string, params: readonly RawParam[]): void {
  const declared = new Set(params.filter((p) => p.in === "path").map((p) => p.name));
  for (const name of templateNames(path)) {
    if (!declared.has(name)) {
      throw new SkipOperation(`path parameter {${name}} is not declared`);
    }
  }
}

function carriesCredential(p: RawParam, scheme: SupportedScheme | undefined): boolean {
  if (scheme === undefined || (scheme.kind !== "header" && scheme.kind !== "query")) return false;
  if (p.in !== scheme.kind) return false;
  return p.in === "header"
    ? p.name.toLowerCase() === scheme.name.toLowerCase()
    : p.name === scheme.name;
}

/** Why the generated tool drops this parameter, or `undefined` to keep it. */
function dropReason(
  p: RawParam,
  template: ReadonlySet<string>,
  scheme: SupportedScheme | undefined,
): string | undefined {
  if (p.in === "path" && !template.has(p.name)) return "is not in the path template";
  if (p.in === "header") {
    const why = headerDropReason(p.name);
    if (why !== undefined) return why;
  }
  if (carriesCredential(p, scheme)) return "carries the credential";
  return undefined;
}

/** The parameters the tool exposes; each dropped one is warned about. */
export function keepParams(
  raw: readonly RawParam[],
  c: Candidate,
  scheme: SupportedScheme | undefined,
  ctx: Context,
): RawParam[] {
  const template = templateNames(c.path);
  return raw.filter((p) => {
    const why = dropReason(p, template, scheme);
    if (why !== undefined) warn(ctx, `${c.label}: ${p.in} parameter ${p.name} ${why}; dropped`);
    return why === undefined;
  });
}

export function assignArgs(params: readonly RawParam[], hasJsonBody: boolean): ParamDef[] {
  const locations = new Map<string, Set<string>>();
  for (const p of params) {
    const set = locations.get(p.name) ?? new Set<string>();
    set.add(p.in);
    locations.set(p.name, set);
  }
  const args = new Set<string>();
  return params.map((p) => {
    const clashes = (locations.get(p.name)?.size ?? 0) > 1 || (hasJsonBody && p.name === "body");
    const arg = clashes ? `${p.in}_${p.name}` : p.name;
    if (args.has(arg) || (hasJsonBody && arg === "body")) {
      throw new SkipOperation(`parameter names collide on ${arg}`);
    }
    args.add(arg);
    return { name: p.name, in: p.in, arg, required: p.required };
  });
}
