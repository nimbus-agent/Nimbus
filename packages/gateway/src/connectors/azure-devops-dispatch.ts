// Azure DevOps's part of the write dispatch: a change is reported as done only when the answer
// shows it. A comment's answer has no such mark: it holds the comment's number instead.
import type { ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { type ConfirmedWrite, dispatchConfirmed } from "./confirmed-write.ts";

const AZURE_DEVOPS: ConfirmedWrite = {
  label: "Azure DevOps",
  confirms: new Set([
    "azure_devops.ticket.create",
    "azure_devops.ticket.update",
    "azure_devops.ticket.state",
    "azure_devops.ticket.assign",
  ]),
  mayHaveApplied:
    "the change may have been applied, look at it in Azure DevOps before calling again",
};

export function isAzureDevopsAction(actionType: string): boolean {
  return actionType.startsWith("azure_devops.");
}

export function dispatchAzureDevops(
  inner: ConnectorDispatcher,
  action: PlannedAction,
): Promise<unknown> {
  return dispatchConfirmed(inner, AZURE_DEVOPS, action);
}
