import { expect, test } from "bun:test";

import { formatStatus } from "./clip.ts";

// P2-11: `nimbus clip status` used to print bare rows with no header.
test("paired browsers are introduced by a label line naming the columns", () => {
  const text = formatStatus([{ label: "chrome", fingerprint: "abcd1234", scopes: ["clip"] }]);
  expect(text.split("\n")[0]).toBe("Paired browsers (label, fingerprint, scopes):");
  expect(text).toContain("  chrome\tabcd1234\tclip");
});
