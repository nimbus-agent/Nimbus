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

  test("asks the booted store about its issuer, with no grace unless the boot set one", () => {
    const asked: string[] = [];
    const expiredJustNow = Date.now() - 1_000;
    const ref = (graceSeconds?: number): Ref =>
      ({
        issuer: "https://issuer.example",
        store: {
          getSession: (issuer: string) => {
            asked.push(issuer);
            return { status: "active", expiresAt: expiredJustNow };
          },
        },
        ...(graceSeconds === undefined ? {} : { graceSeconds }),
      }) as unknown as Ref;
    expect(isBootedOperatorValid(ref(60))).toBe(true);
    expect(isBootedOperatorValid(ref())).toBe(false);
    expect(asked).toEqual(["https://issuer.example", "https://issuer.example"]);
  });
});
