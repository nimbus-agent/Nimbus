import { expect } from "bun:test";
import { RegistryError } from "../errors.ts";

export function suiteWith(
  caseOver: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) {
  return {
    format: 1,
    name: "s",
    cases: [
      { name: "c1", tool: "t", input: {}, expect: { rubric: "exact", value: "ok" }, ...caseOver },
    ],
    ...top,
  };
}

export function expectRefused(fn: () => unknown, fragment: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(RegistryError);
  const err = caught as RegistryError;
  expect(err.code).toBe("ERR_REGISTRY_EVAL_SUITE_INVALID");
  expect(err.message).toContain(fragment);
}
