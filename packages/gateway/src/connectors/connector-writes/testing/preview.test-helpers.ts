import type { PlannedAction } from "../../../engine/types.ts";
import { CONNECTOR_WRITE_ROWS } from "../index.ts";
import { buildConnectorWritePreviewFrom, type ConnectorWritePreview } from "../preview.ts";
import { type ConnectorWritePreviewTemplate, withPreview } from "../types.ts";

const FOUND = CONNECTOR_WRITE_ROWS.find((r) => r.actionType === "argocd.app.sync");
if (FOUND === undefined) throw new Error("argocd.app.sync row missing");
export const BASE = FOUND;

export function rowsWith(t: ConnectorWritePreviewTemplate) {
  return [withPreview(BASE, t)];
}

export const TEMPLATE: ConnectorWritePreviewTemplate = {
  target: "{name}",
  summary: "Sync Argo CD application {name}",
  fields: [{ key: "revision", label: "Revision", kind: "text" }],
};

function act(input: Record<string, unknown>, extra: Record<string, unknown> = {}): PlannedAction {
  return { type: "argocd.app.sync", payload: { input, ...extra } };
}

export function build(
  input: Record<string, unknown>,
  t: ConnectorWritePreviewTemplate = TEMPLATE,
  extra: Record<string, unknown> = {},
): ConnectorWritePreview {
  const p = buildConnectorWritePreviewFrom(act(input, extra), rowsWith(t));
  if (p === undefined) throw new Error("no preview");
  return p;
}
