// The shape every Wave 4 cost row has, on AWS, Azure, GCP and Vantage alike (owner rulings
// 2026-12-21 and 2026-12-22): a preview, a reader when the target already exists, and a typed
// confirm.
import {
  type BeforeStateReader,
  type ConnectorWritePreviewTemplate,
  type ConnectorWriteRow,
  row,
  withBefore,
  withConfirm,
  withPreview,
} from "./types.ts";

export function confirmedCostRow(
  toolId: string,
  actionType: string,
  preview: ConnectorWritePreviewTemplate,
  confirm: string,
  before?: BeforeStateReader,
): ConnectorWriteRow {
  const previewed = withPreview(row(toolId, actionType, "mesh", 4), preview);
  return withConfirm(before === undefined ? previewed : withBefore(previewed, before), {
    template: confirm,
  });
}
