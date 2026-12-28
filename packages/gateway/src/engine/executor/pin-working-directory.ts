import { isPlainObject } from "../../connectors/connector-writes/preview.ts";
import type { PlannedAction } from "../types.ts";

/** Writes `directory` as the working directory of the action's tool input (nested or flat). */
export function pinWorkingDirectory(action: PlannedAction, directory: string): void {
  const payload: Record<string, unknown> = { ...action.payload };
  const nested = payload["input"];
  action.payload =
    Object.hasOwn(payload, "input") && isPlainObject(nested)
      ? { ...payload, input: { ...nested, workingDirectory: directory } }
      : { ...payload, workingDirectory: directory };
}
