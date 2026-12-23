/**
 * An IAM policy document in one form, so the text in a Terraform file and the document AWS holds can
 * be compared, and a change between two syncs is seen. Two documents that differ only in key order,
 * in the case of an action name, or in writing one value alone or as a list of one, are the same.
 * The order of statements and of the entries in a list is kept.
 */
import { createHash } from "node:crypto";
import { isPlainObject } from "../connectors/connector-writes/plain-object.ts";

const ACTION_KEYS = new Set(["Action", "NotAction"]);
const LIST_KEYS = new Set([...ACTION_KEYS, "Resource", "NotResource"]);

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const lower = (v: unknown): unknown => (typeof v === "string" ? v.toLowerCase() : v);

/** `value` as nested lists, the keys of every object sorted; the first element tells the two apart. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return ["list", ...value.map(sorted)];
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : 1));
  return ["object", ...keys.map((k) => [k, sorted(value[k])])];
}

function canonicalCondition(condition: unknown): unknown {
  if (!isPlainObject(condition)) return condition;
  return mapValues(condition, (test) =>
    isPlainObject(test) ? mapValues(test, (wanted) => asList(wanted)) : test,
  );
}

function mapValues(
  from: Readonly<Record<string, unknown>>,
  change: (value: unknown, key: string) => unknown,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(from).map(([k, v]) => [k, change(v, k)]));
}

function canonicalStatement(statement: unknown): unknown {
  if (!isPlainObject(statement)) return statement;
  return mapValues(statement, (value, key) => {
    if (key === "Condition") return canonicalCondition(value);
    if (!LIST_KEYS.has(key)) return value;
    return ACTION_KEYS.has(key) ? asList(value).map(lower) : asList(value);
  });
}

/** The statements of a policy document, or undefined when it is not one. */
export function policyStatements(
  document: unknown,
): readonly Readonly<Record<string, unknown>>[] | undefined {
  if (!isPlainObject(document) || document["Statement"] === undefined) return undefined;
  const statements = asList(document["Statement"]);
  return statements.every(isPlainObject) ? statements : undefined;
}

/** SHA-256 of the whole document in its one form, or undefined when it is not a policy document. */
export function policyDocumentHash(document: unknown): string | undefined {
  const statements = policyStatements(document);
  if (statements === undefined || !isPlainObject(document)) return undefined;
  const canonical = sorted({ ...document, Statement: statements.map(canonicalStatement) });
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
