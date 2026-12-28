import { expect, test } from "bun:test";
import { render } from "ink-testing-library";

import { ApprovalBox } from "./ApprovalBox.tsx";
import type { HitlChoice } from "./state.ts";

function box(selected: HitlChoice, tooSoon: boolean): string {
  const ink = render(
    <ApprovalBox
      label="github.pr.merge"
      pending={2}
      selected={selected}
      tooSoon={tooSoon}
      cols={80}
    />,
  );
  try {
    return ink.lastFrame() ?? "";
  } finally {
    ink.unmount();
  }
}

test("the mark stands at the chosen answer, and only there", () => {
  expect(box("approve", false)).toMatch(/❯ Approve \(a\)[^❯]*Reject {2}\(r\)/u);
  expect(box("reject", false)).toMatch(/^[^❯]*Approve \(a\)[^❯]*❯ Reject {2}\(r\)/u);
});

test("the line under it gives the keys, or says why an approving key did nothing", () => {
  expect(box("approve", false)).toContain("Esc rejects");
  const early = box("approve", true);
  expect(early).toContain("Read the action first");
  expect(early).not.toContain("Esc rejects");
  expect(early).toContain("1 of 2");
});
