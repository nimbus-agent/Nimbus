// The Azure DevOps texts for the remote-content door fixtures (`remote-content-fixtures.ts`, whose
// size is locked by `audit:file-size`): Markdown unless `format` says HTML, which is read as both.
import type { RemoteContentDoorCase } from "./remote-content-fixtures.ts";

const TARGETS = {
  comment_add: { key: "body", input: { ticketId: 7 } },
  create: { key: "description", input: { project: "Web", type: "Task", title: "x" } },
  update: { key: "description", input: { ticketId: 7 } },
} as const;

type Text = readonly [label: string, text: string, format?: string];

const cases = (texts: readonly Text[]): readonly RemoteContentDoorCase[] =>
  Object.entries(TARGETS).flatMap(([name, { key, input }]) =>
    texts.map(([label, text, format]) => ({
      label: `azure devops ${name}: ${label}`,
      toolId: `azure_devops_ticket_${name}`,
      input: { ...input, [key]: text, ...(format === undefined ? {} : { format }) },
    })),
  );

export const AZURE_DEVOPS_REFUSED_CASES = cases([
  ["a Markdown image", "![x](https://h/p.gif)"],
  ["a Markdown image, format given", "![x](https://h/p.gif)", "markdown"],
  ["an HTML image in Markdown", `<img src="https://h/p.gif">`],
  ["an HTML image", `<img src="https://h/p.gif">`, "html"],
  ["a style that loads", `<div style="background:url(https://h/p)">x</div>`, "html"],
  ["an unknown format", `<div style="background:url(https://h/p)">x</div>`, "HTML"],
]);

export const AZURE_DEVOPS_ALLOWED_CASES = cases([
  ["a Markdown link", "see [the doc](https://h)"],
  ["an HTML link", `<p>see <a href="https://h">the doc</a></p>`, "html"],
]);
