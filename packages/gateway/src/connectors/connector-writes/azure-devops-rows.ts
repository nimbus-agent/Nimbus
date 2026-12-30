// The five Azure DevOps ticket writes. All are Wave 2, as Jira's, Linear's and monday.com's are.
import {
  AZURE_ASSIGN_READER,
  AZURE_COMMENT_READER,
  AZURE_STATE_READER,
  AZURE_TYPE_READER,
  AZURE_UPDATE_READER,
} from "./azure-devops-readers.ts";
import { type ConnectorWriteRow, row, textField, withBefore, withPreview } from "./types.ts";

const FORMAT = textField("format", "Read as", "(not set: Markdown)");

export const AZURE_DEVOPS_ROWS: readonly ConnectorWriteRow[] = [
  withBefore(
    withPreview(row("azure_devops_ticket_create", "azure_devops.ticket.create", "mesh", 2), {
      target: "{project}",
      summary: "Create an Azure DevOps ticket of type {type} in project {project}",
      fields: [
        textField("title", "Title"),
        textField("description", "Description", "(not set)"),
        FORMAT,
      ],
    }),
    AZURE_TYPE_READER,
  ),
  withBefore(
    withPreview(row("azure_devops_ticket_comment_add", "azure_devops.ticket.comment", "mesh", 2), {
      target: "{ticketId}",
      summary: "Comment on Azure DevOps ticket {ticketId}",
      fields: [textField("body", "Comment"), FORMAT],
    }),
    AZURE_COMMENT_READER,
  ),
  withBefore(
    withPreview(row("azure_devops_ticket_update", "azure_devops.ticket.update", "mesh", 2), {
      target: "{ticketId}",
      summary: "Change the text of Azure DevOps ticket {ticketId}",
      fields: [
        textField("title", "New title", "(not set: stays as it is)"),
        textField(
          "description",
          "New description (replaces all of the old one)",
          "(not set: stays as it is)",
        ),
        FORMAT,
      ],
    }),
    AZURE_UPDATE_READER,
  ),
  withBefore(
    withPreview(row("azure_devops_ticket_state_set", "azure_devops.ticket.state", "mesh", 2), {
      target: "{ticketId}",
      summary: "Set the state of Azure DevOps ticket {ticketId}",
      fields: [textField("state", "New state")],
    }),
    AZURE_STATE_READER,
  ),
  withBefore(
    withPreview(row("azure_devops_ticket_assign", "azure_devops.ticket.assign", "mesh", 2), {
      target: "{ticketId}",
      summary: "Assign Azure DevOps ticket {ticketId}",
      fields: [textField("assignee", 'Assigned to afterwards (an address; "" is nobody)')],
    }),
    AZURE_ASSIGN_READER,
  ),
];
