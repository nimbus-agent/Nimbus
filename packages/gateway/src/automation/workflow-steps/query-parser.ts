/** The closed form of a declared query, and the query row that carries one. */

import { isRecord } from "../../util/json-object.ts";
import { onlyKeys, parseLabel, refuse } from "../workflow-step-base.ts";
import type { DeclaredPredicate, DeclaredQuery, QueryWorkflowStep } from "./types.ts";

/** A query limit is required and at most this many. */
export const QUERY_LIMIT_MAX = 500;
const MAX_PREDICATES = 8;
const MAX_DAYS = 36_500;

/** A metadata key in a declared query: a bound JSON path component, never SQL. */
export const METADATA_KEY_PATTERN = /^[A-Za-z]\w{0,63}$/;
const SERVICE_TYPE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** An `olderThanDays` / `newerThanDays` predicate: the only key, an integer day count. */
function parseAgePredicate(raw: Record<string, unknown>, where: string): DeclaredPredicate {
  const key = typeof raw["olderThanDays"] === "number" ? "olderThanDays" : "newerThanDays";
  onlyKeys(raw, [key], where);
  const days = raw[key];
  if (typeof days !== "number" || !Number.isInteger(days) || days < 0 || days > MAX_DAYS) {
    refuse(`${where}: ${key} must be an integer from 0 to ${String(MAX_DAYS)}`);
  }
  return key === "olderThanDays" ? { olderThanDays: days } : { newerThanDays: days };
}

function parsePredicate(raw: unknown, where: string): DeclaredPredicate {
  if (!isRecord(raw)) refuse(`${where}: a predicate must be an object`);
  const keys = Object.keys(raw);
  if (typeof raw["olderThanDays"] === "number" || typeof raw["newerThanDays"] === "number") {
    return parseAgePredicate(raw, where);
  }
  const opKeys = keys.filter((k) => k === "contains" || k === "notContains" || k === "equals");
  if (opKeys.length !== 1) {
    refuse(`${where}: a metadata predicate needs exactly one of contains, notContains or equals`);
  }
  const op = opKeys[0] as "contains" | "notContains" | "equals";
  onlyKeys(raw, ["metadata", op], where);
  const key = raw["metadata"];
  if (typeof key !== "string" || !METADATA_KEY_PATTERN.test(key)) {
    refuse(`${where}: metadata must be a plain key (letters, digits, underscore)`);
  }
  const value = raw[op];
  if (op === "equals") {
    const scalar = typeof value;
    if (
      scalar !== "string" &&
      scalar !== "boolean" &&
      !(scalar === "number" && Number.isFinite(value))
    ) {
      refuse(`${where}: equals must be a string, number or boolean constant`);
    }
    return { metadata: key, equals: value as string | number | boolean };
  }
  if (typeof value !== "string" || value === "" || value.length > 256) {
    refuse(`${where}: ${op} must be a non-empty string constant`);
  }
  return op === "contains"
    ? { metadata: key, contains: value }
    : { metadata: key, notContains: value };
}

/** `id`, `external_id` or `metadata.<key>`; anything else (free text columns included) is refused. */
export function isSelectableColumn(select: string): boolean {
  if (select === "id" || select === "external_id") return true;
  return (
    select.startsWith("metadata.") && METADATA_KEY_PATTERN.test(select.slice("metadata.".length))
  );
}

export function parseDeclaredQuery(raw: unknown, where: string): DeclaredQuery {
  if (!isRecord(raw)) refuse(`${where}: query must be an object`);
  onlyKeys(raw, ["service", "type", "where", "select", "distinct", "limit"], where);
  const service = raw["service"];
  const type = raw["type"];
  if (typeof service !== "string" || !SERVICE_TYPE_PATTERN.test(service)) {
    refuse(`${where}: service must be a plain service id`);
  }
  if (typeof type !== "string" || !SERVICE_TYPE_PATTERN.test(type)) {
    refuse(`${where}: type must be a plain item type`);
  }
  const preds = raw["where"] === undefined ? [] : raw["where"];
  if (!Array.isArray(preds) || preds.length > MAX_PREDICATES) {
    refuse(`${where}: where must be a list of at most ${String(MAX_PREDICATES)} predicates`);
  }
  const select = raw["select"];
  if (typeof select !== "string" || !isSelectableColumn(select)) {
    refuse(`${where}: select must be id, external_id or metadata.<key>`);
  }
  const distinct = raw["distinct"];
  if (distinct !== undefined && typeof distinct !== "boolean") {
    refuse(`${where}: distinct must be true or false`);
  }
  const limit = raw["limit"];
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > QUERY_LIMIT_MAX
  ) {
    refuse(
      `${where}: limit is required and must be an integer from 1 to ${String(QUERY_LIMIT_MAX)}`,
    );
  }
  return {
    service,
    type,
    where: (preds as unknown[]).map((p, i) => parsePredicate(p, `${where} where[${String(i)}]`)),
    select,
    distinct: distinct === true,
    limit,
  };
}

export function parseQueryRow(rec: Record<string, unknown>, index: number): QueryWorkflowStep {
  const where = `step ${String(index + 1)} (query)`;
  if (Object.hasOwn(rec, "when")) refuse(`${where}: a query step always runs and takes no when`);
  onlyKeys(rec, ["kind", "label", "query"], where);
  const label = parseLabel(rec, where, true) as string;
  return { kind: "query", label, query: parseDeclaredQuery(rec["query"], where) };
}
