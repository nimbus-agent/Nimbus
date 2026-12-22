import type { ReactNode } from "react";
import {
  ConnectorWritePreview,
  isConnectorWriteDetails,
  RequestedByModel,
} from "./ConnectorWritePreview";
import { AutoUpdatePreview } from "./StructuredPreview/AutoUpdatePreview";
import { readAutoUpdatePayload } from "./StructuredPreview/auto-update-payload";
import { InstallPreview } from "./StructuredPreview/InstallPreview";
import { MigratePreview } from "./StructuredPreview/MigratePreview";
import { PreviewRows } from "./StructuredPreview/preview-rows";

export { readPublisherBadge } from "./StructuredPreview/publisher";

interface Props {
  readonly details?: Record<string, unknown> | undefined;
  readonly action?: string;
}

export function StructuredPreview({ details, action }: Props): ReactNode {
  if (!details) return null;
  // Built by the gateway for exactly this action; a payload that merely claims the kind is not enough.
  if (isConnectorWriteDetails(details, action)) return <ConnectorWritePreview details={details} />;
  if (action === "extension.migrate") return <MigratePreview details={details} />;
  if (action === "extension.install") return <InstallPreview details={details} />;
  if (action === "extension.autoUpdate") {
    return <AutoUpdatePreview payload={readAutoUpdatePayload(details)} direction="upgrade" />;
  }
  if (action === "extension.downgrade") {
    return <AutoUpdatePreview payload={readAutoUpdatePayload(details)} direction="downgrade" />;
  }
  return <GenericPreview details={details} />;
}

/**
 * Every field as a row. `requestedBy: "model"` is drawn as the origin line instead of a raw row;
 * any other value of that key is an ordinary field and stays a row, so nothing is hidden.
 */
function GenericPreview({ details }: { readonly details: Record<string, unknown> }): ReactNode {
  if (details["requestedBy"] !== "model") return <PreviewRows record={details} depth={0} />;
  const { requestedBy: _origin, ...rest } = details;
  return (
    <div className="flex flex-col gap-3">
      <RequestedByModel details={details} />
      <PreviewRows record={rest} depth={0} />
    </div>
  );
}
