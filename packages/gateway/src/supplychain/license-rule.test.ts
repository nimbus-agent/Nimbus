import { describe, expect, test } from "bun:test";
import { judgeLicenses, type LicenseResult, statedLicenses } from "./license-rule.ts";

const deny = (...ids: string[]) => ({ kind: "deny" as const, ids });
const allow = (...ids: string[]) => ({ kind: "allow" as const, ids });

type Case = [string, LicenseResult];

describe("under license_deny", () => {
  const rule = deny("AGPL-3.0-*", "SSPL-1.0", "GPL-2.0");
  test.each<Case>([
    ["MIT", "pass"],
    ["agpl-3.0-only", "violates"],
    ["AGPL-3.0-or-later", "violates"],
    ["AGPL-3.0+", "violates"],
    ["AGPL-3.0", "pass"],
    ["MIT OR SSPL-1.0", "pass"],
    ["MIT AND SSPL-1.0", "violates"],
    ["(MIT OR SSPL-1.0) AND SSPL-1.0", "violates"],
    ["SSPL-1.0 OR MIT AND Apache-2.0", "pass"],
    ["SSPL-1.0 OR NOASSERTION", "unknown"],
    ["SSPL-1.0 AND NOASSERTION", "violates"],
    ["MIT AND LicenseRef-acme", "unknown"],
    ["MIT OR LicenseRef-acme", "pass"],
    ["GPL-2.0+", "violates"],
    ["GPL-2.0-or-later", "violates"],
    ["GPL-2.0 WITH Classpath-exception-2.0", "violates"],
    ["Apache-2.0 WITH LLVM-exception", "pass"],
    ["Apache-2.0 WITH no-such-exception", "unknown"],
    ["SSPL-1.0 OR UnknownLicense", "unknown"],
    ["UnknownLicense", "unknown"],
    ["LGPL-2.1+", "pass"],
    ["DocumentRef-x:LicenseRef-y", "unknown"],
    ["MIT AND", "unknown"],
    ["MIT Apache-2.0", "unknown"],
    ["(MIT", "unknown"],
    ["MIT)", "unknown"],
    ["AND", "unknown"],
    ["MIT WITH", "unknown"],
    ["MIT / X11", "unknown"],
    ["(".repeat(5000), "unknown"],
  ])("%s: %s", (text, expected) => {
    expect(judgeLicenses([text], rule)).toBe(expected);
  });
});

describe("under license_allow", () => {
  const rule = allow("MIT", "Apache-2.0*", "GPL-2.0 WITH Classpath-exception-2.0", "BSD-*");
  test.each<Case>([
    ["mit", "pass"],
    ["BSD-3-Clause", "pass"],
    ["ISC", "violates"],
    ["UnknownLicense", "unknown"],
    ["ISC OR MIT", "pass"],
    ["ISC AND MIT", "violates"],
    ["LicenseRef-acme OR ISC", "unknown"],
    ["LicenseRef-acme AND ISC", "violates"],
    ["Apache-2.0", "pass"],
    ["Apache-2.0 WITH LLVM-exception", "violates"],
    ["GPL-2.0 WITH Classpath-exception-2.0", "pass"],
    ["GPL-2.0", "violates"],
    ["Apache-2.0+", "pass"],
    ["NONE", "unknown"],
  ])("%s: %s", (text, expected) => {
    expect(judgeLicenses([text], rule)).toBe(expected);
  });
});

test("a rule can name a reference literally", () => {
  expect(judgeLicenses(["LicenseRef-Acme"], allow("LicenseRef-acme"))).toBe("pass");
  expect(judgeLicenses(["LicenseRef-Acme"], deny("LicenseRef-acme"))).toBe("violates");
});

test("a rule for a licence or later names the licence too", () => {
  expect(judgeLicenses(["GPL-3.0"], deny("GPL-3.0+"))).toBe("violates");
  expect(judgeLicenses(["GPL-3.0-or-later"], deny("GPL-3.0+"))).toBe("violates");
});

test("two fields: one that says nothing leaves the other; two that differ give the worse", () => {
  expect(statedLicenses("NOASSERTION", " MIT ")).toEqual(["MIT"]);
  expect(statedLicenses(null, "", "none")).toEqual([]);
  expect(statedLicenses("MIT", "MIT")).toEqual(["MIT"]);
  expect(judgeLicenses(["MIT", "SSPL-1.0"], deny("SSPL-1.0"))).toBe("violates");
  expect(judgeLicenses(["MIT", "LicenseRef-x"], deny("SSPL-1.0"))).toBe("unknown");
  expect(judgeLicenses([], deny("SSPL-1.0"))).toBe("unknown");
});
