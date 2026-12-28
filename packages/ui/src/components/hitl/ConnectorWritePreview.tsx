import type { ReactNode } from "react";
import { BeforeState } from "./ConnectorWritePreview/BeforeState.tsx";
import { DiffView } from "./ConnectorWritePreview/DiffView.tsx";
import { headerRows, readFields, readOtherFields } from "./ConnectorWritePreview/fields.ts";
import { PlanView } from "./ConnectorWritePreview/PlanView.tsx";
import { ProposedBy } from "./ConnectorWritePreview/ProposedBy.tsx";
import { isPlanBoundAction } from "./ConnectorWritePreview/plan.ts";
import { RequestedByModel } from "./ConnectorWritePreview/RequestedByModel.tsx";
import { Rows } from "./ConnectorWritePreview/rows.tsx";
import { asString, asText } from "./payload-read.ts";

export { isDiffMalformed } from "./ConnectorWritePreview/diff.ts";
export { isPlanBoundAction, isPlanMalformed } from "./ConnectorWritePreview/plan.ts";
export { RequestedByModel } from "./ConnectorWritePreview/RequestedByModel.tsx";

/** Whether `details` is a typed connector-write preview for this action (the gateway built it for it). */
export function isConnectorWriteDetails(
  details: Record<string, unknown> | undefined,
  action: string | undefined,
): details is Record<string, unknown> {
  return (
    details !== undefined &&
    action !== undefined &&
    details["kind"] === "connector-write" &&
    details["actionType"] === action
  );
}

/**
 * The gateway's typed preview of a connector write: what will be sent, in the owner's terms. Every
 * string is already sanitised by the gateway and is rendered as a plain text node; the details are
 * read defensively from `unknown`, and nothing is cut.
 */
export function ConnectorWritePreview({
  details,
}: {
  readonly details: Record<string, unknown>;
}): ReactNode {
  const summary = asText(details["summary"]);
  const header = headerRows(details);
  const fields = readFields(details["fields"]);
  const others = readOtherFields(details["otherFields"]);
  return (
    <div data-testid="connector-write-preview" className="flex flex-col gap-3">
      <RequestedByModel details={details} />
      {summary !== undefined && (
        <p className="text-sm whitespace-pre-wrap break-words">{summary}</p>
      )}
      {header.length > 0 && <Rows rows={header} />}
      {fields.length > 0 && (
        <Rows rows={fields} full={isPlanBoundAction(asString(details["actionType"]))} />
      )}
      {others.length > 0 && (
        <section data-testid="connector-write-other-fields" className="flex flex-col gap-1">
          <h3 className="text-sm font-semibold">Other fields</h3>
          <Rows rows={others} />
        </section>
      )}
      <BeforeState raw={details["before"]} title="Before" testId="connector-write-before" />
      <BeforeState raw={details["prepared"]} title="Prepared" testId="connector-write-prepared" />
      <DiffView raw={details["diff"]} />
      <PlanView raw={details["plan"]} />
      <ProposedBy details={details} />
    </div>
  );
}
