// Declaring a row and its typed preview, and the keys a preview template names.

import type {
  ConnectorWritePreviewTemplate,
  ConnectorWriteRow,
  ConnectorWriteTransport,
  ConnectorWriteWave,
  PreviewFieldTemplate,
} from "./row-types.ts";

/** A `{key}` placeholder in a preview template's target or summary (global: use with matchAll/replace). */
export const TEMPLATE_PLACEHOLDER = /\{(\w+)\}/g;

/**
 * Every input key a template names: each `fields[].key` (including fields that carry `whenUnset`)
 * and each `{key}` placeholder in `target` and `summary`. The connector-write door's drift check
 * and the before-reader check read the same set.
 */
export function previewTemplateKeys(t: ConnectorWritePreviewTemplate): Set<string> {
  const named = new Set<string>(t.fields.map((f) => f.key));
  for (const text of [t.target, t.summary]) {
    for (const m of text.matchAll(TEMPLATE_PLACEHOLDER)) {
      if (m[1] !== undefined) named.add(m[1]);
    }
  }
  return named;
}

/** A plain text preview field; the label defaults to the key. */
export function textField(key: string, label?: string, whenUnset?: string): PreviewFieldTemplate {
  return {
    key,
    label: label ?? key,
    kind: "text",
    ...(whenUnset === undefined ? {} : { whenUnset }),
  };
}

/** A frozen copy of `r` carrying `preview`. */
export function withPreview(
  r: ConnectorWriteRow,
  preview: ConnectorWritePreviewTemplate,
): ConnectorWriteRow {
  if (preview.fields.filter((f) => f.kind === "diff").length > 1) {
    throw new Error(`connector write preview: at most one diff field (row ${r.toolId})`);
  }
  const secrets = new Set(preview.fields.filter((f) => f.kind === "secret").map((f) => f.key));
  for (const text of [preview.target, preview.summary]) {
    for (const m of text.matchAll(TEMPLATE_PLACEHOLDER)) {
      if (m[1] !== undefined && secrets.has(m[1])) {
        throw new Error(
          `connector write preview: placeholder {${m[1]}} names a secret field (row ${r.toolId})`,
        );
      }
    }
  }
  return Object.freeze({ ...r, preview });
}

/** One-line builder. Argument order: tool id FIRST, then action type. */
export function row(
  toolId: string,
  actionType: string,
  transport: ConnectorWriteTransport,
  wave: ConnectorWriteWave,
  registeredAs?: "read",
): ConnectorWriteRow {
  return Object.freeze(
    registeredAs === undefined
      ? { toolId, actionType, transport, wave }
      : { toolId, actionType, transport, wave, registeredAs },
  );
}

/**
 * A `write`-transport row with no input fields beyond what its target and summary already show.
 * The wave is stated by every caller (spec § 15, OR-W34-3 moved eight of these to wave 3).
 */
export function fieldlessWrite(
  toolId: string,
  actionType: string,
  wave: ConnectorWriteWave,
  target: string,
  summary: string,
): ConnectorWriteRow {
  return withPreview(row(toolId, actionType, "write", wave), { target, summary, fields: [] });
}
