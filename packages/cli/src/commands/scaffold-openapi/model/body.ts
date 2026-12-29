/** An operation's request body, input schema and description. */

import { isRecord } from "../../../lib/json-object.ts";
import { emptyObject, type Obj, own } from "../refs.ts";
import { type Context, resolveIn } from "./context.ts";
import type { RawParam } from "./params.ts";
import type { OperationDef, ParamDef } from "./types.ts";

export const MAX_DESCRIPTION_CHARS = 512;

function mediaEssence(mediaType: string): string {
  return (mediaType.split(";")[0] as string).trim().toLowerCase();
}

/** `application/json`, else the first `+json` media type. */
function pickJsonMediaType(mediaTypes: readonly string[]): string | undefined {
  return (
    mediaTypes.find((m) => mediaEssence(m) === "application/json") ??
    mediaTypes.find((m) => mediaEssence(m).endsWith("+json"))
  );
}

interface BodyShape {
  readonly body: OperationDef["body"];
  readonly schema: Obj | undefined;
  readonly required: boolean;
}

export function bodyShape(op: Obj, label: string, ctx: Context): BodyShape {
  const requestBody = resolveIn(ctx, own(op, "requestBody"), label);
  const content = own(requestBody, "content");
  if (!isRecord(content) || Object.keys(content).length === 0) {
    return { body: null, schema: undefined, required: false };
  }
  const required = own(requestBody, "required") === true;
  const json = pickJsonMediaType(Object.keys(content));
  if (json === undefined) return { body: "unsupported", schema: undefined, required };
  const schema = own(content[json], "schema");
  return { body: "json", schema: isRecord(schema) ? schema : emptyObject(), required };
}

export function buildInputSchema(
  params: readonly ParamDef[],
  raw: readonly RawParam[],
  body: BodyShape,
): Obj {
  const properties = emptyObject();
  const required: string[] = [];
  params.forEach((p, i) => {
    properties[p.arg] = (raw[i] as RawParam).schema;
    if (p.required) required.push(p.arg);
  });
  if (body.schema !== undefined) {
    properties["body"] = body.schema;
    if (body.required) required.push("body");
  }
  const schema = emptyObject();
  schema["type"] = "object";
  schema["properties"] = properties;
  if (required.length > 0) schema["required"] = required;
  return schema;
}

function cutDescription(text: string): string {
  if (text.length <= MAX_DESCRIPTION_CHARS) return text;
  const cut = text.slice(0, MAX_DESCRIPTION_CHARS);
  const last = cut.codePointAt(cut.length - 1) ?? Number.NaN;
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export function describeOperation(op: Obj, label: string): string {
  for (const key of ["summary", "description"]) {
    const value = own(op, key);
    if (typeof value === "string" && value.trim() !== "") return cutDescription(value);
  }
  return label;
}
