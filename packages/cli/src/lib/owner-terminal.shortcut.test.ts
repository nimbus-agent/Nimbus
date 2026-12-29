import { expect, test } from "bun:test";
import { isConsentShortcut } from "./owner-terminal.ts";

test("every way to answer for the owner is recognized", () => {
  for (const a of ["--yes", "-y", "--script-consent-source", "--script-consent-source=x"]) {
    expect(isConsentShortcut(a)).toBe(true);
  }
  for (const a of ["yes", "--y", "--yes=1", "x--yes"]) expect(isConsentShortcut(a)).toBe(false);
});
