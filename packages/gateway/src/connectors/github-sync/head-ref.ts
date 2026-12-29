import { stringFieldOf } from "../unknown-record.ts";

/** The branch a pull request comes from. */
export function headRefOf(pr: Record<string, unknown>): string | undefined {
  return stringFieldOf(pr["head"], "ref");
}
