// The monday.com comment for the remote-content door fixtures (`remote-content-fixtures.ts`, whose
// size is locked by `audit:file-size`): the body is HTML, so what would load is refused, and
// Markdown is plain text there.
import type { RemoteContentDoorCase } from "./remote-content-fixtures.ts";

const comment = ([label, body]: readonly [string, string]): RemoteContentDoorCase => ({
  label: `monday comment: ${label}`,
  toolId: "monday_comment_add",
  input: { itemId: "555", body },
});

export const MONDAY_REFUSED_CASES: readonly RemoteContentDoorCase[] = (
  [
    ["an external image", `<img src="https://h/p.gif">`],
    ["a protocol-relative image", "<img src=//h>"],
    ["a cid image", `<img src="cid:x">`],
    ["a style that loads", `<div style="background:url(https://h/p)">x</div>`],
  ] as const
).map(comment);

export const MONDAY_ALLOWED_CASES: readonly RemoteContentDoorCase[] = (
  [
    ["a plain link", `<p>see <a href="https://h">the doc</a></p>`],
    ["a Markdown image, plain text here", "![](https://h/p.gif)"],
  ] as const
).map(comment);
