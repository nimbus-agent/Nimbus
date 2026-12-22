/** The rows the read-site extraction produces. */

import type { TableName } from "../alias-binding.ts";

/**
 * One production READ site: a SQL predicate that filters on `<table>.type` (equality or `IN`) or
 * on a `json_extract(metadata, '$.<key>')` key, resolved to the specific tracked table it reads
 * from. This is the shape the census compares against what connectors actually WRITE — a triple
 * that never shows up on the write side is a dead lane.
 */
export type ReadTriple = {
  readonly table: TableName;
  readonly kind: "type" | "metadata-key";
  readonly value: string;
  readonly file: string;
  readonly line: number;
};

/**
 * A JS-side `meta["k"]` / `metadata["k"]` read whose receiver was decided NOT to hold an `item`
 * row's metadata (R5: a vendor/config object — Slack's `response_metadata`, a Kubernetes object's
 * `metadata`, a SCIM resource's `meta`). Reported beside the census for visibility, never gated.
 */
export type NonItemRead = { readonly file: string; readonly line: number; readonly value: string };
