import { CaptureError } from "../capture-types.ts";

export function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof CaptureError) return e.code;
    throw e;
  }
  throw new Error("expected a CaptureError");
}
