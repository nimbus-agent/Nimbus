import { expect, test } from "bun:test";
import { canVerifySignatures } from "./can-verify.ts";

// Bun before 1.4 could not verify these signatures; the gateway needs 1.4.
test("this build verifies a real attestation", () => {
  expect(canVerifySignatures()).toBe(true);
});
