import { describe, expect, test } from "bun:test";

import { isBootedOperatorValid } from "./operator-validity.ts";

type Ref = Parameters<typeof isBootedOperatorValid>[0];

describe("isBootedOperatorValid", () => {
  test("is false until identity has booted a store and an issuer", () => {
    expect(isBootedOperatorValid(undefined)).toBe(false);
    expect(isBootedOperatorValid({ issuer: "https://issuer.example" } as unknown as Ref)).toBe(
      false,
    );
    expect(isBootedOperatorValid({ store: {} } as unknown as Ref)).toBe(false);
  });
});
