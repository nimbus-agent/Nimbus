import { describe, expect, test } from "bun:test";

import { emailOf, PEOPLE } from "./org.ts";

describe("emailOf", () => {
  test("gives a corpus person's address", () => {
    for (const p of PEOPLE) expect(emailOf(p.key)).toBe(p.email);
  });

  test("a key nobody has is an error, never an empty address", () => {
    expect(() => emailOf("nobody")).toThrow("acme corpus: unknown person nobody");
  });
});
